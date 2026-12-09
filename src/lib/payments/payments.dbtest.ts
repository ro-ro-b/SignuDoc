import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";

import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";

import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { createMlDsaSealIdentity } from "../services/ml-dsa-certificate.ts";

import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import { senderPresence } from "../dual-tenant/authority.ts";

import {
  tenantContextFrom,
  type TenantContext,
} from "../dual-tenant/context.ts";

import { createTenantDraft } from "../dual-tenant/draft.ts";

import { recordAgreement } from "../dual-tenant/record.ts";
import { sendAgreement } from "../dual-tenant/send.ts";
import { readTenantAgreement } from "../dual-tenant/store.ts";
import { advanceTenantAgreement } from "../dual-tenant/worker.ts";
import {
  checkout,
  disclosure,
  draftReview,
  paymentAuthHash,
  paymentStatus,
  recordPayment,
  setTerms,
} from "./flow.ts";
import { payerChallenge } from "./guest.ts";
import { paymentForEnvelope, readPayment } from "./terms.ts";
import { stripeFixture } from "./stripe.fixture.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  verificationCookieName,
  buildVerificationCookieValue,
} from "../signer-checks.ts";
const SECRET = "payments-fixture-test-secret-0123456789abcdef";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const fixtureWorkspaces = new Set<string>();
const envBefore = new Map<string, string | undefined>();
const outbox: TransactionalEmailMessage[] = [];
const emailService = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);

    return {
      accepted: [message.to],
      messageId: `m-${String(outbox.length)}`,
      rejected: [],
    };
  },
  sendBatch: async () => [],
} as unknown as EmailService;

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (!envBefore.has(name)) envBefore.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-payments-"));
  // The shared test database can contain a seal encrypted by another fixture.
  const seal = createMlDsaSealIdentity("Fictional payments fixture");
  setEnv({
    APP_URL: "http://localhost:3100",
    BETTER_AUTH_SECRET: "payment-guest-check-fixture-fixed-0123456789",
    DUAL_HOSTED: undefined,
    DUAL_HUMAN_REF: undefined,
    DUAL_WORKSPACE_SECRET: SECRET,
    DUAL_WORKSPACE_STAND_IN_URL: undefined,
    DUAL_WORKSPACES: undefined,
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    HOSTED_MODE: undefined,
    SEAL_MIGRATE_FROM_SHA256: undefined,
    SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64: Buffer.from(
      seal.certificatePem,
    ).toString("base64"),
    SEAL_ML_DSA_PRIVATE_KEY_BASE64: Buffer.from(seal.privateKeyPem).toString(
      "base64",
    ),
    SEAL_P12_BASE64: undefined,
    SEAL_P12_PASSWORD: undefined,
    SEAL_REQUIRE_ML_DSA_65: "true",
    SEAL_TIMESTAMP_URL: undefined,
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
    VERCEL: undefined,
  });
  storageService = createStorageService();
});

after(async () => {
  if (database) {
    const values = [[...fixtureWorkspaces]];

    try {
      await database.query(
        "DELETE FROM envelopes WHERE workspace_id = ANY($1::text[])",
        values,
      );
      await database.query(
        "DELETE FROM dual_workspaces WHERE id = ANY($1::text[])",
        values,
      );
    } finally {
      await database.end();
    }
  }

  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  if (workDir) await rm(workDir, { force: true, recursive: true });
});

function harness() {
  let clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
  let dropNextExecute = false;
  // Dual takes the request and runs it; the answer never arrives.
  const lossy = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await standIn.fetch(input as string, init);
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (dropNextExecute && new URL(href).pathname.endsWith("/ebus/execute")) {
      dropNextExecute = false;
      throw new TypeError(
        "The connection dropped after Dual took the request.",
      );
    }

    return response;
  };
  const transport = {
    bases: standIn.bases,
    fetch: lossy as typeof fetch,
    sleep: noWait,
  };
  const workspace: WorkspaceContext = {
    config: {
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key: key.key,
      keyId: key.keyId,
      secureCookies: true,
      standIn: true,
    },
    database,
    now: () => clock,
    sleep: noWait,
    transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: noWait },
  };
  const tenant = (): TenantContext =>
    tenantContextFrom(workspace.config, {
      database,
      email: () => emailService,
      now: () => clock,
      settleDelaysMs: [0, 0, 0],
      sleep: noWait,
      storage: () => storageService,
      transport,
      workspace,
    });

  return {
    dropNextExecute: () => {
      dropNextExecute = true;
    },
    tick: (n = 1000) => {
      clock += n;
    },
    executes: () => standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    standIn,
    templates: () => standIn.count("sandbox", "POST", /^\/templates$/),
    tenant,
    workspace,
  };
}

type Harness = ReturnType<typeof harness>;

async function signUp(h: Harness, label: string) {
  const email = `${label}+${randomUUID().slice(0, 8)}@example.test`;
  const started = await startSignup(h.workspace, null, {
    consent: true,
    email,
    organizationName: `${label} Studio`,
  });
  const token = started.session!.token;

  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  const created = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: `${label} Studio`,
  });

  assert.ok(created.view.step === "active");

  const presence = await senderPresence(h.tenant(), token);

  await claimFaucet(h.workspace, token, {
    confirm: true,
    organizationId: created.view.organization.id,
    amount: FAUCET_GRANT_BASE_UNITS,
  });
  fixtureWorkspaces.add(presence.workspace.id);

  return { organizationId: created.view.organization.id, presence, token };
}

async function samplePdf(text: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  pdf.addPage([612, 792]).drawText(text, { font, x: 72, y: 720 });

  return pdf.save();
}

async function sign(party: { email: string; fields: string[]; name: string }) {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast(
      (m) => m.to === party.email && m.template === "signing_invitation",
    )?.textBody ?? "",
  )?.[1];
  assert.ok(invited, "guest received their original invitation");
  const token = decodeURIComponent(invited);
  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast(
      (m) => m.to === party.email && m.template === "signing_code",
    )?.textBody ?? "",
  )?.[0];
  const passed = { database, verifiedMethods: ["email_code" as const] };

  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    passed,
  );

  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: party.fields.map((fieldId) => ({
        fieldId,
        inputMethod: "typed",
        type: "signature",
        value: party.name,
      })),
    },
    { ...passed, emailService, storageService },
  );
}

function invitation(email: string) {
  const item = outbox.findLast(
    (m) => m.to === email && m.template === "signing_invitation",
  );
  const token = /\/sign\/([^\s"<]+)/.exec(item?.textBody ?? "")?.[1];
  assert.ok(token);
  return decodeURIComponent(token);
}
function verifiedCookie(token: string, time: number) {
  const subject = hashOpaqueToken(token);
  return (
    verificationCookieName(subject) +
    "=" +
    buildVerificationCookieValue(
      subject,
      ["email_code"],
      Math.floor(time / 1000),
    ).value
  );
}
async function start(label: string, count = 1) {
  const h = harness(),
    { presence } = await signUp(h, label),
    c = h.tenant(),
    { state, provider } = stripeFixture(presence.workspace.id),
    guests = Array.from({ length: count }, (_, i) => ({
      name: "Guest " + (i + 1),
      email: label + i + "@example.test",
    }));
  const { envelopeId: id } = await createTenantDraft(c, presence, {
    filename: "agreement.pdf",
    title: "Fictional service",
    recordVersion: 2,
    guests,
    pdf: await samplePdf("Fictional contract for test payment"),
  });
  const initial = await draftReview(database, presence.workspace.id, id);
  assert.ok(initial);
  const approval = { digest: initial.digest, payerId: initial.payers[0]!.id };
  await setTerms(c, presence, id, 1350, "aud", 1, approval, provider);
  const p = await paymentForEnvelope(database, id);
  assert.ok(p);
  return { h, c, presence, id, p, provider, state, guests, approval };
}
async function guestSign(x: Awaited<ReturnType<typeof start>>, i: number) {
  const guest = x.guests[i]!,
    fields = await database.query<{ id: string }>(
      "select f.id from fields f join signers s on s.id=f.signer_id where s.envelope_id=$1 and s.email=$2",
      [x.id, guest.email],
    );
  await sign({ ...guest, fields: fields.rows.map((x) => x.id) });
  for (let i = 0; i < 2; i++) await advanceTenantAgreement(x.c, x.id);
}
async function issue(x: Awaited<ReturnType<typeof start>>) {
  await recordAgreement(x.c, x.presence, x.id);
  await sendAgreement(x.c, x.presence, x.id, {
    confirm: true,
    expiresInDays: 7,
  });
}
test("two-signer terms, verified payer checkout recovery, exact Stripe settlement and one native payment proof", async (t) => {
  const x = await start("stripe-main", 2),
    { c, p, id, presence, provider, state, h } = x;
  await issue(x);
  const tok = invitation(x.guests[0]!.email),
    cookie = verifiedCookie(tok, c.now()),
    notice = await disclosure(c, tok);
  assert.equal(notice?.payer, true);
  assert.equal(notice?.amount, 1350);
  assert.equal(notice?.currency, "aud");
  const a = (await readTenantAgreement(database, id))!;
  const manifest = JSON.parse(Buffer.from(a.manifest).toString("utf8"));
  assert.equal(manifest.payment.payment_id, p.id);
  assert.ok(manifest.payment.salt);
  assert.equal(manifest.payment.payer_id, p.payer_id);
  await assert.rejects(
    setTerms(c, presence, id, 2500, "usd", 2, x.approval, provider),
  );
  await guestSign(x, 0);
  await assert.rejects(
    checkout(c, p.id, cookie, provider),
    /after the signed PDF/,
  );
  const other = invitation(x.guests[1]!.email);
  assert.equal((await disclosure(c, other))?.payer, false);
  await guestSign(x, 1);
  await assert.rejects(
    checkout(c, p.id, verifiedCookie(other, c.now()), provider),
    /Verified payer/,
  );
  await assert.rejects(checkout(c, p.id, null, provider));
  assert.equal(state.creates, 0);
  const signedKey = (
    await database.query("select signed_pdf_key from envelopes where id=$1", [
      id,
    ])
  ).rows[0].signed_pdf_key;
  const pristine = await storageService.getObject(signedKey);
  await storageService.putObject({
    key: signedKey,
    body: Buffer.from("Different sealed file"),
    contentType: "application/pdf",
  });
  await assert.rejects(checkout(c, p.id, cookie, provider), /sealed PDF/);
  assert.equal(state.creates, 0);
  await storageService.putObject({
    key: signedKey,
    body: pristine.body,
    contentType: "application/pdf",
  });
  state.drop = true;
  await assert.rejects(checkout(c, p.id, cookie, provider));
  const url = await checkout(c, p.id, cookie, provider);
  assert.equal(await checkout(c, p.id, cookie, provider), url);
  assert.equal(state.creates, 2);
  assert.equal(state.logical, 1);
  assert.equal(
    state.params.get("success_url"),
    "https://signudoc.example.test/payments/" + p.id,
  );
  assert.ok(!state.params.toString().includes(tok));
  const fresh = (await readPayment(database, p.id))!;
  assert.equal(fresh.checkout_wire_version, 2);
  assert.equal(
    fresh.checkout_idempotency_key,
    "signudoc-test-payment-v1-" + p.id,
  );
  assert.equal(state.key, fresh.checkout_idempotency_key);
  assert.equal(state.legacyRequests, 0);
  assert.equal(state.listRequests, 0);
  assert.equal(
    (await paymentStatus(c, database, fresh, provider)).state,
    "unpaid",
  );
  await assert.rejects(recordPayment(c, presence, id, provider));
  state.paid = true;
  assert.equal(
    (await paymentStatus(c, database, fresh, provider)).state,
    "awaiting_receipt",
  );
  const before = h.executes();
  h.dropNextExecute();
  const verified = await recordPayment(c, presence, id, provider);
  assert.equal(verified.state, "paid");
  assert.ok(verified.receipt);
  assert.equal(h.executes(), before + 1);
  const replay = await recordPayment(c, presence, id, provider);
  assert.deepEqual(replay, verified);
  assert.equal(h.executes(), before + 1);
  assert.notEqual(verified.receipt.objectId, a.objectId);
  const journal = (
    await database.query(
      "select snapshot from dual_payment_actions where grant_id=$1",
      [p.id],
    )
  ).rows[0].snapshot;
  // A public SHA-256 digest can contain these digits by chance.
  assert.doesNotMatch(
    JSON.stringify(journal),
    /@example|cs_test_|pi_Synthetic|ch_Synthetic|\b1350\b/,
  );
  assert.equal(journal.agreement_object_id, a.objectId);
  assert.equal(journal.sealed_pdf_sha256, verified.sealedSha256);
  state.refund = true;
  await assert.rejects(paymentStatus(c, database, fresh, provider));
  state.refund = false;
  state.otherIntent = true;
  await assert.rejects(recordPayment(c, presence, id, provider));
  assert.equal(h.executes(), before + 1);
  t.diagnostic(
    JSON.stringify({
      envelope: id,
      payment: p.id,
      sessionCreations: state.logical,
      receipt: verified.receipt,
      providerReceiptSha256: verified.providerReceiptSha256,
      sealedPdf: verified.sealedSha256,
      agreement: a.objectId,
      completion: verified.completion,
    }),
  );
});
test("exact parties and bytes are frozen before issue; unknown creation outside Stripe idempotency retention never makes another Checkout", async () => {
  const x = await start("stripe-safe");
  await database.query(
    "update envelopes set title='Different terms' where id=$1",
    [x.id],
  );
  const before = x.h.executes();
  await assert.rejects(recordAgreement(x.c, x.presence, x.id), /differ from/);
  assert.equal(x.h.executes(), before);
  await assert.rejects(
    setTerms(x.c, x.presence, x.id, 1350, "aud", 1, x.approval, x.provider),
    /Refresh and review/,
  );
  const current = await draftReview(database, x.presence.workspace.id, x.id);
  assert.ok(current);
  await setTerms(
    x.c,
    x.presence,
    x.id,
    1350,
    "aud",
    1,
    { digest: current.digest, payerId: current.payers[0]!.id },
    x.provider,
  );
  await issue(x);
  const tok = invitation(x.guests[0]!.email);
  await guestSign(x, 0);
  x.state.drop = true;
  await assert.rejects(
    checkout(x.c, x.p.id, verifiedCookie(tok, x.c.now()), x.provider),
  );
  x.h.tick(24 * 3600000);
  await assert.rejects(
    checkout(x.c, x.p.id, verifiedCookie(tok, x.c.now()), x.provider),
    /window has closed/,
  );
  assert.equal(x.state.logical, 1);
  assert.equal(x.state.creates, 1);
});
test("expired signing proof requires a fresh purpose-only code from the original payer invitation", async () => {
  const x = await start("stripe-code", 2);
  await issue(x);
  const tok = invitation(x.guests[0]!.email),
    original = verifiedCookie(tok, x.c.now());
  await guestSign(x, 0);
  const other = invitation(x.guests[1]!.email);
  await guestSign(x, 1);
  x.h.tick(9 * 3600000);
  await assert.rejects(checkout(x.c, x.p.id, original, x.provider));
  await assert.rejects(payerChallenge(x.c, other, x.provider));
  await database.query(
    "update signers set email='wrong-recipient@example.test' where id=$1",
    [x.p.payer_id],
  );
  const sentBefore = outbox.length;
  await assert.rejects(payerChallenge(x.c, tok, x.provider));
  assert.equal(outbox.length, sentBefore);
  await database.query("update signers set email=$2 where id=$1", [
    x.p.payer_id,
    x.guests[0]!.email,
  ]);
  await payerChallenge(x.c, tok, x.provider);
  await assert.rejects(payerChallenge(x.c, tok, x.provider), /minute/);
  const paymentCode = outbox.findLast(
    (m) => m.template === "signing_code" && m.to === x.guests[0]!.email,
  );
  assert.ok(paymentCode);
  const code = /^\d{6}$/m.exec(paymentCode.textBody)![0];
  assert.match(paymentCode.htmlBody ?? "", /<!doctype html>/i);
  assert.match(paymentCode.htmlBody ?? "", /Verify your payment access/);
  assert.match(paymentCode.htmlBody ?? "", new RegExp(`>${code}<`));
  await assert.rejects(
    payerChallenge(
      x.c,
      tok,
      x.provider,
      "000000" === code ? "111111" : "000000",
    ),
  );
  const result = await payerChallenge(x.c, tok, x.provider, code);
  assert.ok(result.cookie);
  assert.equal(
    result.cookie.name,
    verificationCookieName(paymentAuthHash(x.p)),
  );
  assert.notEqual(
    result.cookie.name,
    verificationCookieName(hashOpaqueToken(tok)),
  );
  await assert.rejects(payerChallenge(x.c, tok, x.provider, code));
  const cookie = result.cookie.name + "=" + result.cookie.value;
  x.state.account = "acct_wrong";
  await assert.rejects(checkout(x.c, x.p.id, cookie, x.provider));
  assert.equal(x.state.creates, 0);
  x.state.account = x.provider.binding.account;
  assert.match(
    await checkout(x.c, x.p.id, cookie, x.provider),
    /^https:\/\/checkout\.stripe\.com/,
  );
  const p = (await readPayment(database, x.p.id))!;
  x.state.paid = true;
  x.state.live = true;
  await assert.rejects(paymentStatus(x.c, database, p, x.provider));
  x.state.live = false;
  x.state.wrongAmount = true;
  await assert.rejects(recordPayment(x.c, x.presence, x.id, x.provider));
});

test("a legacy attempt advances once, only after its rejection and a complete account search", async () => {
  const x = await start("stripe-recovered");
  await issue(x);
  const tok = invitation(x.guests[0]!.email);
  await guestSign(x, 0);
  const cookie = verifiedCookie(tok, x.c.now());
  const returnUrl = x.provider.binding.app + "/payments/" + x.p.id;
  const at = x.c.now() - 1000;
  await database.query(
    "update dual_agreement_payments set checkout_attempted_at=$2, return_url=$3 where id=$1",
    [x.p.id, at, returnUrl],
  );
  const pay = (provider = x.provider) =>
    checkout(x.c, x.p.id, cookie, provider);
  x.state.legacyErrorType = "idempotency_error";
  await assert.rejects(pay(), /original Stripe Checkout attempt/);
  assert.equal(x.state.listRequests, 0);
  assert.equal(x.state.creates, 0);
  assert.equal(
    (await readPayment(database, x.p.id))?.checkout_wire_version,
    null,
  );

  x.state.legacyErrorType = "invalid_request_error";
  x.state.checkoutPath = "/g/pay/";
  const atDispatch = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  x.state.drop = true;
  const pending = pay({
    ...x.provider,
    async create(target, key) {
      atDispatch.resolve();
      await resume.promise;
      return x.provider.create(target, key);
    },
  });
  try {
    await Promise.race([atDispatch.promise, pending]);
    const journal = await readPayment(database, x.p.id);
    assert.equal(journal?.checkout_attempted_at, at);
    assert.equal(journal.return_url, returnUrl);
    assert.equal(journal.checkout_wire_version, 2);
    assert.equal(
      journal.checkout_idempotency_key,
      "signudoc-test-payment-v2-" + x.p.id,
    );
    assert.equal(journal.session_id, null);
    await assert.rejects(pay(), /payment check is running/);
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, /exact test payment/);
  assert.equal(x.state.legacyRequests, 2);
  assert.equal(x.state.listRequests, 1);
  const url = await pay();
  assert.equal(await pay(), url);
  assert.equal(x.state.logical, 1);
  assert.equal(x.state.creates, 2);
  assert.equal(x.state.legacyRequests, 2);
  assert.equal(x.state.listRequests, 1);
  const resolved = await readPayment(database, x.p.id);
  assert.ok(resolved?.session_id);
  assert.equal(new URL(url).pathname, "/g/pay/" + resolved.session_id);
  assert.equal(resolved.checkout_attempted_at, at);
  assert.equal(resolved.checkout_idempotency_key, x.state.key);
});

test("a verified existing Session is saved and read without allocating a recovery key", async () => {
  const x = await start("stripe-reuse");
  await issue(x);
  const tok = invitation(x.guests[0]!.email);
  await guestSign(x, 0);
  const cookie = verifiedCookie(tok, x.c.now());
  const priorUrl = await checkout(x.c, x.p.id, cookie, {
    ...x.provider,
    async session(id, target) {
      const session = await x.provider.session(id, target);
      x.state.listedSessions.push(session);
      return session;
    },
  });
  const prior = (await readPayment(database, x.p.id))!;
  // Model a historical lost acknowledgement. Stripe already has this Session.
  await database.query(
    "update dual_agreement_payments set session_id=null, checkout_wire_version=null, checkout_idempotency_key=null where id=$1",
    [x.p.id],
  );
  assert.equal(await checkout(x.c, x.p.id, cookie, x.provider), priorUrl);
  const adopted = (await readPayment(database, x.p.id))!;
  assert.equal(adopted.session_id, prior.session_id);
  assert.equal(adopted.checkout_attempted_at, prior.checkout_attempted_at);
  assert.equal(adopted.checkout_idempotency_key, null);
  assert.equal(adopted.checkout_wire_version, null);
  assert.equal(await checkout(x.c, x.p.id, cookie, x.provider), priorUrl);
  assert.equal(x.state.logical, 1);
  assert.equal(x.state.creates, 1);
  assert.equal(x.state.legacyRequests, 1);
  assert.equal(x.state.listRequests, 1);
});
