import { Wallet, id as ethereumId } from "ethers";
import { prepareWalletConsentForToken } from "../src/lib/signing.ts";
import { owner as paymentOwner, checkout as paymentCheckout } from "../src/lib/payments/flow.ts";
import { SMART_DEMO_POLICY } from "../src/lib/services/smart-id-demo.ts";
import { runAgreementAction } from "../src/lib/dual-tenant/actions.ts";
import { decideNamedApproval } from "../src/lib/dual-tenant/approval.ts";
import { approverPresence } from "../src/lib/dual-tenant/approvers.ts";
import { authorizedAgreementContext } from "../src/lib/dual-tenant/mainnet-authority.ts";
import { saveTenantTemplate, createTenantDraftFromTemplate } from "../src/lib/dual-tenant/templates.ts";
import { tenantAgreementView } from "../src/lib/dual-tenant/view.ts";
import { closureView } from "../src/lib/dual-tenant/termination.ts";
import { withdrawAgreement } from "../src/lib/dual-tenant/withdrawal.ts";
import { joinWithInvitation } from "../src/lib/dual-workspace/members.ts";
import { inviteTeammate } from "../src/lib/dual-workspace/team.ts";
import { declineSigningForToken } from "../src/lib/signing.ts";
import type { TenantRouting } from "../src/lib/dual-tenant/protocol.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import {
  checkAgainstDual,
  checkTenantFileSeal,
} from "../public/verify/tenant/record-check.js";
import { openTestDatabase } from "../src/lib/db/test-database.ts";
import { getWorkspaceEnvelopeDownload } from "../src/lib/downloads.ts";
import { senderPresence } from "../src/lib/dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  tenantContextFrom,
} from "../src/lib/dual-tenant/context.ts";
import { createTenantDraft } from "../src/lib/dual-tenant/draft.ts";
import { readMainnetAgreementReview } from "../src/lib/dual-tenant/mainnet-review.ts";
import {
  tenantHolderReceiptDocument,
} from "../src/lib/dual-tenant/publish.ts";
import { recordAgreement } from "../src/lib/dual-tenant/record.ts";
import {
  readTenantAgreement,
} from "../src/lib/dual-tenant/store.ts";
import { advanceTenantAgreement } from "../src/lib/dual-tenant/worker.ts";
import { readWorkspaceMode } from "../src/lib/dual-workspace/config.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../src/lib/dual-workspace/flow.ts";
import { chooseWorkspaceRetention } from "../src/lib/dual-workspace/retention.ts";
import { DUAL_MAINNET_ORIGIN } from "../src/lib/dual-workspace/protocol.ts";
import { DualStandIn } from "../src/lib/dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../src/lib/electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../src/lib/services/email.ts";
import { createStorageService } from "../src/lib/services/storage.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../src/lib/signing.ts";

// Run with 'node --test scripts/test-mainnet-agreement.ts'. The standard Postgres test
// suite uses a Sandbox database. This suite uses its own database on the same local server.
test("Mainnet agreement parity uses exact owner consent, private records and zero replay writes", async (t) => {
  const endpoint = new URL(
    process.env.E2E_DATABASE_URL ??
      "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e",
  );
  assert.match(endpoint.protocol, /^postgres(?:ql)?:$/);
  assert.ok(
    ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) &&
      !endpoint.search,
    "Use a local disposable Postgres server",
  );
  endpoint.pathname = "/signudoc_mainnet_parity_agreements_e2e";
  Object.assign(process.env, {
    E2E_DATABASE_URL: endpoint.href,
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_NETWORK: "mainnet",
    DUAL_WORKSPACE_SECRET: "disposable-mainnet-agreement-stand-in-only",
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:3100",
    DUAL_WORKSPACES: "on",
    EMAIL_DRIVER: "agentmail",
    AGENTMAIL_API_KEY: "fictional-in-memory-outbox",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: join(
      tmpdir(),
      `signudoc-mainnet-parity-agreements-e2e-${endpoint.port || "5432"}`,
    ),
    SIGNUDOC_MAINNET_DELIVERY: "on",
  });
  for (const name of [
    "AGENTMAIL_INBOX_ID",
    "DUAL_HOSTED",
    "DUAL_HUMAN_REF",
    "HOSTED_MODE",
    "SEAL_TIMESTAMP_URL",
    "SIGNUDOC_MAINNET_PILOT_ORG_ID",
    "VERCEL",
  ])
    delete process.env[name];

  const mode = readWorkspaceMode();
  assert.ok(mode.state === "on");
  // Use the real Mainnet origin in the signed receipt, intercepted entirely in memory.
  const provider = new DualStandIn({
    network: "mainnet",
    bases: { ...mode.config.bases, mainnet: DUAL_MAINNET_ORIGIN },
  });
  const unexpectedHosts: string[] = [];
  const fixtureFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (
      url.origin !== DUAL_MAINNET_ORIGIN &&
      url.origin !== "http://127.0.0.1:3100"
    ) {
      unexpectedHosts.push(url.origin);
      throw new Error("Unexpected request outside the fixture");
    }
    return provider.fetch(input, init);
  };
  t.mock.method(globalThis, "fetch", fixtureFetch);
  const database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  t.after(() => database.end());
  const outbox: TransactionalEmailMessage[] = [];
  const mail: EmailService = {
    async send(message, options) {
      options?.beforeSubmit?.();
      outbox.push(message);
      return {
        accepted: [message.to],
        rejected: [],
        messageId: `local-${outbox.length}`,
      };
    },
    async sendBatch(messages, options) {
      return Promise.all(
        messages.map((message) => this.send(message, options)),
      );
    },
  };
  const storage = createStorageService();
  replaceTenantSeamsForTests({
    email: () => mail,
    storage: () => storage,
    fetch: fixtureFetch,
    sleep: async () => {},
    settleDelaysMs: [0, 0, 0],
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const ctx = tenantContextFrom(
    { ...mode.config, bases: provider.bases },
    { database },
  );
  const email = `owner-${randomUUID()}@example.test`;
  const organizationName = "Fictional Onboarding QA";
  const started = await startSignup(ctx.workspace, null, {
    consent: true,
    email,
    organizationName,
  });
  assert.ok(started.session);
  const token = started.session.token;
  await confirmEmail(ctx.workspace, token, {
    code: provider.latestCode(email, "confirm"),
  });
  const created = await createOrganization(ctx.workspace, token, {
    confirm: true,
    organizationName,
  });
  assert.ok(created.view.step === "active");
  const organizationId = created.view.organization.id;
  const organization = provider.organization(organizationId);
  assert.ok(organization);
  organization.balances.mainnet = BigInt("100000000000000000000");
  const owner = await senderPresence(ctx, token);
  process.env.AGENTMAIL_INBOX_ID = "fixture-sender@example.test";
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText("Fictional Mainnet parity QA. No legal effect.");
  const source = await pdf.save();
  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const meta = { ipAddress: null, userAgent: null };
  const paid = () => provider.count("mainnet", "POST", /^\/ebus\/execute$/);
  const guests = (count: number) => Array.from({ length: count }, (_, i) => ({ name: ["Ada Alder", "Ben Birch", "Cy Cedar"][i]!, email: `guest-${i}-${randomUUID()}@example.test` }));
  const make = async (routing: TenantRouting = "ordered", count = 2) => {
    const parties = guests(count);
    const { envelopeId } = await createTenantDraft(ctx, owner, {
      filename: "fictional.pdf", pdf: source, title: `Fictional ${routing} agreement`, guests: parties, recordVersion: 2, routing,
    }, { agreementType: "service_quote" });
    return { id: envelopeId, parties };
  };
  const record = async (id: string) => {
    const review = await readMainnetAgreementReview(ctx, owner, id);
    assert.deepEqual(review.problems, []);
    const before = paid();
    await assert.rejects(recordAgreement(ctx, owner, id), /approve.*fees/);
    assert.equal(paid(), before);
    await runAgreementAction(ctx, owner, id, { action: "record", mainnetReviewSha256: review.digest }, meta);
    const a = await readTenantAgreement(database, id);
    assert.ok(a?.objectId);
    return review;
  };
  const act = (id: string, body: Record<string, unknown>) => runAgreementAction(ctx, owner, id, body, meta);
  const fee = async (id: string, body: Record<string, unknown>) => {
    const before = paid();
    await assert.rejects(act(id, body), /additional Mainnet fees/);
    const preview = await act(id, { action: "review_fees", request: body });
    assert.ok(preview.feeReview);
    assert.equal(paid(), before, "review and unapproved attempt have zero paid writes");
    return preview.feeReview;
  };
  const invitation = (email: string) => {
    const message = outbox.findLast((m) => m.to === email && m.template === "signing_invitation");
    const raw = /\/sign\/([^\s"<]+)/.exec(message?.textBody ?? "")?.[1];
    assert.ok(raw, `Missing invitation for ${email}`);
    return decodeURIComponent(raw);
  };
  const verifyGuest = async (email: string) => {
    const guestToken = invitation(email);
    await sendSignerEmailCode(guestToken, { database, emailService: mail });
    const code = /^\d{6}$/m.exec(outbox.findLast((m) => m.to === email && m.template === "signing_code")!.textBody)?.[0];
    assert.ok(code);
    await verifySignerCheck(guestToken, { code, method: "email_code" }, { database });
    await recordSignerConsent(guestToken, { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION }, { database, verifiedMethods: ["email_code"] });
    return guestToken;
  };
  const sign = async (id: string, guest: { email: string; name: string }) => {
    const guestToken = await verifyGuest(guest.email);
    const fields = await database.query<{ id: string }>("select f.id from fields f join signers s on s.id=f.signer_id where f.envelope_id=$1 and s.email=$2", [id, guest.email]);
    await submitSigningForToken(guestToken, { clientTimezoneOffsetMinutes: 0, fields: fields.rows.map(({ id }) => ({ fieldId: id, inputMethod: "typed", type: "signature", value: guest.name })) }, { database, verifiedMethods: ["email_code"], emailService: mail, storageService: storage, tenant: ctx });
    await advanceTenantAgreement(ctx, id);
  };
  const verify = async (id: string, count: number) => {
    for (let i = 0; i < 4 && !(await readTenantAgreement(database, id))?.completionReleasedAt; i++) await advanceTenantAgreement(ctx, id);
    const a = await readTenantAgreement(database, id);
    assert.ok(a?.completionReleasedAt);
    const native = provider.smartObjects.get(a.objectId!);
    assert.ok(native);
    assert.deepEqual(Object.keys(native.custom), ["fingerprint"]);
    assert.equal(native.history.length, count + 2);
    const before = paid();
    await advanceTenantAgreement(ctx, id);
    await act(id, { action: "check" });
    assert.equal(paid(), before, "completed replay must not spend again");
    const holder = await tenantHolderReceiptDocument(database, owner.workspace.id, id);
    assert.ok(holder);
    const receipt = JSON.parse(holder);
    assert.equal(receipt.network, "dual-mainnet");
    assert.equal(receipt.dual_origin, DUAL_MAINNET_ORIGIN);
    const download = await getWorkspaceEnvelopeDownload(owner.workspace.id, id, "signed", { database });
    const bytes = (await storage.getObject(download.key)).body;
    const seal = await checkTenantFileSeal(receipt, bytes, "fixture private holder receipt");
    assert.equal(seal?.verdict, "SEAL_VALID_PINNED");
    const result = await checkAgainstDual({ record: receipt, fileSha256: sha256(bytes), getJson: async (url: string) => {
      assert.equal(new URL(url).origin, DUAL_MAINNET_ORIGIN);
      const response = await fixtureFetch(url); return { status: response.status, json: await response.json() };
    }});
    assert.equal(result.outcome, "pass", JSON.stringify(result.checks));
    return receipt;
  };

  for (const [routing, count, order] of [["ordered", 2, [0, 1]], ["parallel", 2, [1, 0]], ["mixed:1,1,2", 3, [1, 0, 2]]] as const) {
    await t.test(`${routing}: guests finish, worker reconciles, sealed PDF verifies`, async () => {
      const draft = await make(routing, count), before = paid();
      await record(draft.id);
      await act(draft.id, { action: "send", confirm: true, expiresInDays: 7 });
      if (routing.startsWith("mixed:")) assert.ok(!outbox.some((m) => m.to === draft.parties[2]!.email && m.template === "signing_invitation"));
      for (const i of order) await sign(draft.id, draft.parties[i]!);
      const receipt = await verify(draft.id, count);
      assert.equal(receipt.agreement_type, "service_quote");
      assert.equal(paid() - before, count + 2);
    });
  }

  await t.test("wallet consent is Mainnet-bound; Sandbox signatures cannot authorize the same answers", async () => {
    const wallet = Wallet.createRandom(), guest = guests(1)[0]!;
    const { envelopeId } = await createTenantDraft(ctx, owner, { filename: "wallet.pdf", pdf: source, title: "Fictional wallet agreement", recordVersion: 2, guests: [{ ...guest, signingWalletAddress: wallet.address }] });
    const review = await record(envelopeId);
    assert.equal(review.recipients[0]?.walletAddress, wallet.address.toLowerCase());
    await act(envelopeId, { action: "send", confirm: true, expiresInDays: 7 });
    const guestToken = await verifyGuest(guest.email);
    const fields = await database.query<{ id: string }>("SELECT id FROM fields WHERE envelope_id=$1", [envelopeId]);
    const submission = { clientTimezoneOffsetMinutes: 0, fields: fields.rows.map(({ id }) => ({ fieldId: id, inputMethod: "typed", type: "signature", value: guest.name })) };
    const { typedData } = await prepareWalletConsentForToken(guestToken, submission, { database, verifiedMethods: ["email_code"] });
    assert.equal(typedData.domain.salt, ethereumId(DUAL_MAINNET_ORIGIN));
    assert.match(typedData.message.purpose, /Dual Mainnet/);
    const types = { AgreementConsent: typedData.types.AgreementConsent };
    const wrong = await wallet.signTypedData({ ...typedData.domain, salt: ethereumId("https://api-sandbox.dual.network") }, types, typedData.message);
    const before = paid();
    const options = { database, verifiedMethods: ["email_code"] as const, emailService: mail, storageService: storage, tenant: ctx };
    await assert.rejects(submitSigningForToken(guestToken, { ...submission, walletConsentSignature: wrong }, options), /wallet signature/);
    assert.equal(paid(), before);
    const signature = await wallet.signTypedData(typedData.domain, types, typedData.message);
    await submitSigningForToken(guestToken, { ...submission, walletConsentSignature: signature }, options);
    await verify(envelopeId, 1);
    assert.equal(paid(), before + 2);
  });

  await t.test("fictional identity demos and Stripe test settlement cannot enter Mainnet", async () => {
    const before = paid();
    await assert.rejects(createTenantDraft(ctx, owner, { filename: "demo.pdf", pdf: source, title: "Fictional demo", recordVersion: 2, signerAssurance: SMART_DEMO_POLICY, guests: guests(1) }), /only in Sandbox/);
    const fake = {} as Parameters<typeof paymentOwner>[2];
    await assert.rejects(paymentOwner(ctx, owner, fake), /cannot authorize Mainnet settlement/);
    await assert.rejects(paymentCheckout(ctx, "fictional", null, fake), /cannot authorize Mainnet settlement/);
    assert.equal(paid(), before);
  });

  await t.test("templates retain routing and owner approval; one decision opens Send", async () => {
    const seed = await make("parallel");
    const before = paid();
    const saved = await saveTenantTemplate(ctx, owner, seed.id, { name: "Fictional reviewed parallel", roleNames: ["Supplier", "Buyer"], approvalRequired: true, routing: "parallel" });
    const parties = guests(2);
    const draft = await createTenantDraftFromTemplate(ctx, owner, saved.id, { title: "Fictional approved agreement", guests: parties });
    assert.equal(paid(), before, "template save and use stay local");
    const review = await record(draft.envelopeId);
    assert.equal(review.routing, "parallel");
    assert.equal(review.plannedActions.approvals, 1);
    await assert.rejects(act(draft.envelopeId, { action: "send", confirm: true }), /approv/);
    await act(draft.envelopeId, { action: "approve", confirm: true });
    const afterDecision = paid();
    await act(draft.envelopeId, { action: "approve", confirm: true });
    assert.equal(paid(), afterDecision);
    await act(draft.envelopeId, { action: "send", confirm: true, expiresInDays: 7 });
    for (const guest of parties) await sign(draft.envelopeId, guest);
    await verify(draft.envelopeId, 2);
    assert.equal(paid() - before, 5);
  });

  await t.test("named member and owner approve in their own exact route order", async () => {
    const email = `member-${randomUUID()}@example.test`;
    await inviteTeammate(ctx.workspace, token, { consent: true, email });
    const joined = await joinWithInvitation(ctx.workspace, null, { confirm: true, link: provider.latestCode(email, "invite") });
    assert.ok(joined.session);
    const member = await approverPresence(ctx, joined.session.token);
    const seed = await make();
    const saved = await saveTenantTemplate(ctx, owner, seed.id, { name: "Fictional member then owner", roleNames: ["Supplier", "Buyer"], approvalRequired: true, approvalRoute: [{ kind: "member", walletId: provider.account(email)!.id }, { kind: "owner" }] });
    const parties = guests(2);
    const draft = await createTenantDraftFromTemplate(ctx, owner, saved.id, { title: "Fictional route", guests: parties });
    const before = paid();
    const review = await record(draft.envelopeId);
    assert.equal(review.plannedActions.approvals, 2);
    await assert.rejects(act(draft.envelopeId, { action: "approve", confirm: true }), /turn/);
    await decideNamedApproval(ctx, member, draft.envelopeId, { confirm: true, decision: "approved" });
    await act(draft.envelopeId, { action: "approve", confirm: true });
    await act(draft.envelopeId, { action: "send", confirm: true, expiresInDays: 7 });
    for (const guest of parties) await sign(draft.envelopeId, guest);
    await verify(draft.envelopeId, 2);
    assert.equal(paid() - before, 6);
  });

  await t.test("withdrawal needs separate bound owner consent; inherited agreement authority cannot authorize it", async () => {
    const draft = await make(); await record(draft.id);
    await act(draft.id, { action: "send", confirm: true, expiresInDays: 7 });
    const a = (await readTenantAgreement(database, draft.id))!;
    const inherited = await authorizedAgreementContext(ctx, a);
    const before = paid();
    await assert.rejects(withdrawAgreement(inherited, owner, draft.id, { confirm: true }), /additional Mainnet fees/);
    const request = { action: "withdraw", confirm: true };
    const review = await fee(draft.id, request);
    const other = await make(); await record(other.id);
    await assert.rejects(act(other.id, { ...request, mainnetReviewSha256: review.digest }), /operation changed/);
    const beforeWithdraw = paid();
    await act(draft.id, { ...request, mainnetReviewSha256: review.digest });
    assert.equal(paid(), beforeWithdraw + 1);
    await act(draft.id, request);
    assert.equal(paid(), beforeWithdraw + 1);
    assert.equal((await tenantAgreementView(database, owner.workspace.id, draft.id, ctx.now())).envelope.status, "voided");
    assert.equal(paid() - before, 2, "one other record and one withdrawal");
  });

  await t.test("correction authorizes only original withdrawal; replacement needs its own exact record review", async () => {
    const draft = await make(); await record(draft.id);
    await act(draft.id, { action: "send", confirm: true, expiresInDays: 7 });
    const replacement = { ...draft.parties[0]!, email: `corrected-${randomUUID()}@example.test` };
    const request = { action: "correct", position: 1, email: replacement.email, confirm: true };
    const review = await fee(draft.id, request);
    await assert.rejects(act(draft.id, { ...request, email: "changed@example.test", mainnetReviewSha256: review.digest }), /operation changed/);
    const before = paid();
    await act(draft.id, { ...request, mainnetReviewSha256: review.digest });
    const view = await tenantAgreementView(database, owner.workspace.id, draft.id, ctx.now());
    const child = view.correction?.replacement?.envelopeId;
    assert.ok(child);
    assert.equal(paid(), before + 1);
    const childReview = await record(child);
    assert.ok(childReview.correction);
    await act(child, { action: "send", confirm: true, expiresInDays: 7 });
    await sign(child, replacement); await sign(child, draft.parties[1]!);
    const receipt = await verify(child, 2);
    assert.equal(receipt.agreement_type, "corrected_agreement");
    assert.equal(receipt.correction_opening.snapshot.agreement_type, "service_quote");
    assert.equal(paid(), before + 5);
  });

  await t.test("closure policy and captured decline each need distinct consent; background does not attest", async () => {
    const draft = await make("ordered", 1); await record(draft.id);
    const deadline = Math.floor(ctx.now() / 1000) + 7 * 86400;
    const request = { action: "send", confirm: true, expiresInDays: 7, closureDeadline: deadline };
    const review = await fee(draft.id, request);
    await assert.rejects(act(draft.id, { ...request, closureDeadline: deadline + 1, mainnetReviewSha256: review.digest }), /operation changed/);
    const before = paid();
    await act(draft.id, { ...request, mainnetReviewSha256: review.digest });
    assert.equal(paid(), before + 1);
    const guestToken = await verifyGuest(draft.parties[0]!.email);
    await declineSigningForToken(guestToken, { reason: "Fictional terms declined" }, { database, verifiedMethods: ["email_code"], emailService: mail, storageService: storage, tenant: ctx });
    await advanceTenantAgreement(ctx, draft.id);
    assert.equal(paid(), before + 1, "guest and background cannot spend closure fee");
    const closure = await closureView(database, draft.id, true);
    assert.equal(closure?.state, "awaiting_owner");
    const attestation = { action: "attest_closure", confirm: true, review: closure!.review };
    const reviewClose = await fee(draft.id, attestation);
    assert.notEqual(reviewClose.digest, review.digest);
    await assert.rejects(act(draft.id, { ...attestation, mainnetReviewSha256: review.digest }), /operation changed/);
    await act(draft.id, { ...attestation, mainnetReviewSha256: reviewClose.digest });
    assert.equal((await closureView(database, draft.id))?.state, "confirmed");
    await advanceTenantAgreement(ctx, draft.id);
    assert.equal(paid(), before + 2);
  });

  await t.test("retention review binds the period and current revision before publishing", async () => {
    const request = { periodDays: 365, confirm: true, version: 0 };
    const before = paid();
    const review = await chooseWorkspaceRetention(ctx.workspace, token, request);
    assert.ok(review.mainnetReview);
    assert.equal(review.retention.periodDays, null);
    assert.equal(paid(), before);
    const confirmation = { mainnetReviewSha256: review.mainnetReview.digest };
    await assert.rejects(chooseWorkspaceRetention(ctx.workspace, token, { ...request, ...confirmation, periodDays: 90 }), /operation changed/);
    assert.equal(paid(), before);
    const saved = await chooseWorkspaceRetention(ctx.workspace, token, { ...request, ...confirmation });
    assert.equal(saved.retention.reference?.revision, 1);
    assert.equal(saved.retention.periodDays, 365);
    assert.equal(paid(), before + 1);
    await assert.rejects(chooseWorkspaceRetention(ctx.workspace, token, { ...request, ...confirmation }), /changed in another window/);
    assert.equal(paid(), before + 1);
  });

  assert.equal(provider.requests.filter((r) => r.plane === "sandbox").length, 0);
  assert.deepEqual(unexpectedHosts, []);
  t.diagnostic(`All native requests intercepted in memory: ${paid()} Mainnet fixture actions, zero Sandbox actions, zero real network fees or messages.`);
});
