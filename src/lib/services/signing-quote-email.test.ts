import assert from "node:assert/strict";
import { test } from "node:test";
import { HOSTED_BRANDING } from "../branding.ts";
import { quoteVersionAmounts } from "../dual-contracts/quote-version-display.ts";
import { buildReminderEmail } from "../reminders.ts";
import { buildSigningInvitationEmail } from "./signing-invitation-email.ts";

test("a revised quote invitation and reminder identify the selected version and both prices", () => {
  const quoteVersion = {
    quoteId: "QS-1048",
    label: "Revision 2",
    total: "A$1,850",
    previousTotal: "A$1,250",
    businessRef: "SDT-EXAMPLE00001",
  };
  const input = {
    branding: {
      ...HOSTED_BRANDING,
      contactUrl: null,
      privacyUrl: null,
      termsUrl: null,
    },
    envelopeId: "fixture",
    envelopeTitle: "Work & supplies",
    senderName: "Sample Studio",
    signerEmail: "guest@example.test",
    signerName: "Guest",
    signingUrl: "https://sign.example.test/sign/fictional",
    quoteVersion,
  };
  const messages = [
    buildSigningInvitationEmail(input),
    buildReminderEmail({ ...input, kind: "automatic" }),
    buildReminderEmail({ ...input, kind: "manual" }),
  ];
  for (const message of messages) {
    assert.match(message.subject, /^QS-1048 · Revision 2 · A\$1,850/);
    assert.ok(message.textBody.includes("Earlier total A$1,250 → Revised total A$1,850"));
    assert.ok(message.textBody.includes(quoteVersion.businessRef));
    assert.ok(message.textBody.includes(input.signingUrl));
    const html = message.htmlBody ?? "";
    for (const value of ["QS-1048 · Revision 2", "Earlier total", "A$1,250", "Revised total", "A$1,850", quoteVersion.businessRef]) {
      assert.ok(html.includes(`>${value}<`), value);
    }
    assert.ok(html.includes(`href="${input.signingUrl}"`));
    assert.match(html, /Review and sign quote/);
  }
  assert.match(
    buildSigningInvitationEmail({ ...input, quoteVersion: null }).subject,
    /Work & supplies/,
  );
  assert.equal(quoteVersionAmounts({ ...quoteVersion, total: null }), null);
  assert.equal(
    quoteVersionAmounts({ ...quoteVersion, label: "Revision 3" }, "Earlier"),
    "Earlier total A$1,250 → Revised total A$1,850",
  );
});
