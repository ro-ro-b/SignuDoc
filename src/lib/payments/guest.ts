import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { buildBranding } from "../branding.ts";
import { queryOne } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { emailCode } from "../services/email-layout.ts";
import { withUserEmailLegalFooter } from "../services/email-legal-footer.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { readStoredSettings, resolveSettings } from "../settings.ts";
import {
  buildVerificationCookieValue,
  verificationCookieName,
} from "../signer-checks.ts";
import {
  payerIdentity,
  paymentAuthHash,
  provePaymentCompletion,
  viaToken,
  withPaymentLock,
} from "./flow.ts";
import type { Stripe } from "./stripe.ts";
import { hold, type Payment } from "./terms.ts";
const unavailable = () =>
  new TenantError(
    "forbidden",
    "The original payer invitation and a current email check are required.",
    403,
  );
const codeHash = (c: TenantContext, p: Payment, nonce: string, code: string) =>
  createHmac("sha256", c.key.key)
    .update([paymentAuthHash(p), nonce, code].join("|"))
    .digest("hex");
export async function payerChallenge(
  c: TenantContext,
  token: string,
  provider: Stripe,
  code?: string,
) {
  const p = await viaToken(c, token);
  if (!p || p.viewer_id !== p.payer_id) throw unavailable();
  const brandingSettings =
    code === undefined
      ? await readStoredSettings(c.database).catch(() => null)
      : null;
  return withPaymentLock(c, p.id, async (db) => {
    const who = await payerIdentity(c, db, p);
    if (!who.signed || who.token_hash !== hashOpaqueToken(token))
      throw unavailable();
    await provePaymentCompletion(c, db, p, provider);
    if (code === undefined) {
      const value = String(randomInt(0, 1_000_000)).padStart(6, "0"),
        nonce = randomBytes(16).toString("hex"),
        at = c.now();
      const claimed = await db.query(
        "update dual_agreement_payments set otp_nonce=$2,otp_hash=$3,otp_expires_at=$4,otp_sent_at=$5,otp_attempts=0 where id=$1 and (otp_sent_at is null or otp_sent_at<=$6)",
        [
          p.id,
          nonce,
          codeHash(c, p, nonce, value),
          at + 600000,
          at,
          at - 60000,
        ],
      );
      if (claimed.rowCount !== 1)
        throw hold("Wait one minute before requesting another code.");
      const intro = "Your agreement payment access code is";
      const expiry = "It expires in ten minutes.";
      const content = withUserEmailLegalFooter(
        {
          htmlBody: [
            `<p>${intro}</p>`,
            emailCode(value),
            `<p>${expiry}</p>`,
          ].join(""),
          presentation: {
            heading: "Verify your payment access",
            preheader: "Your access code expires in ten minutes.",
          },
          textBody: [intro, value, expiry].join("\n\n"),
        },
        buildBranding(resolveSettings(brandingSettings)),
      );
      await c.email().send({
        ...content,
        to: who.email,
        template: "signing_code",
        subject: "Verify access to your agreement payment",
      });
      return { id: p.id };
    }
    const row = await queryOne<{ otp_nonce: string; otp_hash: string }>(
      db,
      "update dual_agreement_payments set otp_attempts=otp_attempts+1 where id=$1 and otp_hash is not null and otp_attempts<5 and otp_expires_at>$2 returning otp_nonce,otp_hash",
      [p.id, c.now()],
    );
    if (
      !row ||
      !/^\d{6}$/.test(code) ||
      !timingSafeEqual(
        Buffer.from(row.otp_hash, "hex"),
        Buffer.from(codeHash(c, p, row.otp_nonce, code), "hex"),
      )
    )
      throw unavailable();
    await db.query(
      "update dual_agreement_payments set otp_hash=null,otp_nonce=null,otp_expires_at=null where id=$1",
      [p.id],
    );
    const subject = paymentAuthHash(p);
    return {
      id: p.id,
      cookie: {
        name: verificationCookieName(subject),
        ...buildVerificationCookieValue(
          subject,
          ["email_code"],
          Math.floor(c.now() / 1000),
        ),
      },
    };
  });
}
