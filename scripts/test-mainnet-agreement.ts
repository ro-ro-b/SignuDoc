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
import { agreementEmailService } from "../src/lib/dual-tenant/agreement-email.ts";
import { senderPresence } from "../src/lib/dual-tenant/authority.ts";
import { completionMailView, COMPLETION_MAIL_CHECK_DELAY_MS } from "../src/lib/dual-tenant/completion-mail.ts";
import {
  replaceTenantSeamsForTests,
  tenantContextFrom,
} from "../src/lib/dual-tenant/context.ts";
import { createTenantDraft } from "../src/lib/dual-tenant/draft.ts";
import { runKickoffWorker } from "../src/lib/dual-tenant/kickoff.ts";
import { recordedMainnetApproval } from "../src/lib/dual-tenant/mainnet-authority.ts";
import { readMainnetAgreementReview } from "../src/lib/dual-tenant/mainnet-review.ts";
import {
  tenantHolderReceiptDocument,
  tenantRecordDocument,
} from "../src/lib/dual-tenant/publish.ts";
import { recordAgreement } from "../src/lib/dual-tenant/record.ts";
import { sendAgreement } from "../src/lib/dual-tenant/send.ts";
import {
  latestWrite,
  readTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
} from "../src/lib/dual-tenant/store.ts";
import { advanceTenantAgreement } from "../src/lib/dual-tenant/worker.ts";
import { readWorkspaceMode } from "../src/lib/dual-workspace/config.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../src/lib/dual-workspace/flow.ts";
import { DUAL_MAINNET_ORIGIN } from "../src/lib/dual-workspace/protocol.ts";
import { DualStandIn } from "../src/lib/dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../src/lib/electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../src/lib/services/email.ts";
import { AGENTMAIL_ORIGIN } from "../src/lib/services/email-agentmail.ts";
import { createStorageService } from "../src/lib/services/storage.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../src/lib/signing.ts";

// Run with 'node --test scripts/test-mainnet-agreement.ts'. The standard Postgres test
// suite uses a Sandbox database. This suite uses its own database on the same local server.
test("an owner approves the exact Mainnet draft once and the guest's sealed PDF verifies against its three actions", async (t) => {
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
  endpoint.pathname = "/signudoc_mainnet_agreements_e2e";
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
      `signudoc-mainnet-agreements-e2e-${endpoint.port || "5432"}`,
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
    "SIGNUDOC_MAINNET_SINGLE_AGREEMENT",
    "SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY",
    "SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_INBOX_ID",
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
  const scopedInbox = "fictional-scoped-sender@example.test";
  const scopedKey = "fictional-scoped-agentmail-key";
  const scopedOutbox: { to: string[]; text: string; subject: string; labels?: string[] }[] = [];
  const scopedInboxPath = `/v0/inboxes/${encodeURIComponent(scopedInbox)}/messages`;
  const scopedMessageId = (index: number) => `isolated-scoped-${index + 1}`;
  const scopedReadbacks: string[] = [];
  const fixtureFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (url.origin === AGENTMAIL_ORIGIN) {
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${scopedKey}`);
      if (init?.method === "POST") {
        assert.equal(url.pathname, `${scopedInboxPath}/send`);
        scopedOutbox.push(JSON.parse(String(init.body)));
        if (scopedOutbox.length === 3) throw new TypeError("Fixture lost the first completion acknowledgement.");
        return Response.json({ message_id: scopedMessageId(scopedOutbox.length - 1) });
      }
      assert.equal(init?.method, "GET");
      scopedReadbacks.push(url.pathname);
      if (url.pathname === scopedInboxPath) {
        const index = scopedOutbox.findIndex(({ labels }) => labels?.includes(url.searchParams.get("labels") ?? ""));
        assert.equal(index, 2);
        return Response.json({ messages: [{ message_id: scopedMessageId(index) }] });
      }
      assert.equal(url.pathname, `${scopedInboxPath}/${scopedMessageId(2)}`);
      const { to, subject, labels } = scopedOutbox[2]!;
      return Response.json({ to, subject, labels: [...labels!, "sent"], from: scopedInbox, inbox_id: scopedInbox, message_id: scopedMessageId(2) });
    }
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
  const fundedBalance = organization.balances.mainnet;
  const owner = await senderPresence(ctx, token);
  const guest = { email: "ada@example.test", name: "Ada Alder" };
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText("Fictional QA agreement.");
  const source = await pdf.save();
  const sha256 = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  const { envelopeId } = await createTenantDraft(ctx, owner, {
    filename: "fictional.pdf",
    pdf: source,
    title: "Fictional QA agreement",
    guests: [guest],
    recordVersion: 2,
  });

  const writes = () =>
    provider.requests.filter(
      (r) => r.plane === "mainnet" && r.method !== "GET",
    );
  const before = await readMainnetAgreementReview(ctx, owner, envelopeId);
  assert.equal(before.signingNetwork, "mainnet");
  assert.equal(before.deliveryConfigured, false);
  assert.equal(before.document.sha256, sha256(source));
  assert.deepEqual(before.problems, []);
  await assert.rejects(() => senderPresence(ctx, null));
  await assert.rejects(
    () => recordAgreement(ctx, owner, envelopeId, before.digest),
    /invitation sender/,
  );
  process.env.AGENTMAIL_INBOX_ID = "fixture-sender@example.test";
  await assert.rejects(
    () => recordAgreement(ctx, owner, envelopeId),
    /approve.*fees/,
  );
  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = "another-organization";
  await assert.rejects(
    () => recordAgreement(ctx, owner, envelopeId, before.digest),
    /pilot organization/,
  );
  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = organizationId;
  await database.query(
    "update envelopes set title=$1 where id=$2 and workspace_id=$3",
    ["Revised fictional QA agreement", envelopeId, owner.workspace.id],
  );
  await assert.rejects(
    () => recordAgreement(ctx, owner, envelopeId, before.digest),
    /agreement has changed/,
  );
  assert.deepEqual(writes(), []);
  assert.equal(organization.balances.mainnet, fundedBalance);
  assert.equal(await readTenantAgreement(database, envelopeId), null);
  const approval = () =>
    database.query<{ digest: string }>(
      "select review_sha256 as digest from signudoc_mainnet_fee_reviews where envelope_id=$1 and workspace_id=$2 and organization_id=$3",
      [envelopeId, owner.workspace.id, organizationId],
    );
  assert.equal((await approval()).rowCount, 0);

  const review = await readMainnetAgreementReview(ctx, owner, envelopeId);
  assert.equal(review.deliveryConfigured, true);
  assert.equal(review.organizationId, organizationId);
  assert.notEqual(review.digest, before.digest);
  assert.deepEqual(
    review.recipients.map((r) => r.email),
    [guest.email],
  );
  const receipt = await recordAgreement(ctx, owner, envelopeId, review.digest);
  assert.equal(receipt.issued, "confirmed");
  assert.deepEqual((await approval()).rows, [{ digest: review.digest }]);
  const issuedWrites = writes().length;
  const paidCalls = () =>
    provider.count("mainnet", "POST", /^\/ebus\/execute$/);
  assert.equal(paidCalls(), 1);
  assert.equal(provider.smartObjects.size, 1);
  assert.deepEqual(
    await recordAgreement(ctx, owner, envelopeId, review.digest),
    receipt,
  );
  assert.equal(writes().length, issuedWrites);
  const sent = await sendAgreement(ctx, owner, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  assert.equal(sent.delivery, "sent");
  const messageFor = (template: TransactionalEmailMessage["template"]) =>
    outbox.filter((m) => m.to === guest.email && m.template === template);
  const invitations = messageFor("signing_invitation");
  assert.equal(invitations.length, 1);
  const link = /\/sign\/([^\s"<]+)/.exec(invitations[0]!.textBody)?.[1];
  assert.ok(link);
  const guestToken = decodeURIComponent(link);
  await sendSignerEmailCode(guestToken, { database, emailService: mail });
  const code = /^\d{6}$/m.exec(messageFor("signing_code")[0]!.textBody)?.[0];
  assert.ok(code);
  await verifySignerCheck(
    guestToken,
    { code, method: "email_code" },
    { database },
  );
  const verifiedMethods = ["email_code"] as const;
  await recordSignerConsent(
    guestToken,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database, verifiedMethods },
  );
  const fields = await database.query<{ id: string }>(
    "select f.id from fields f join signers s on s.id=f.signer_id where f.envelope_id=$1 and s.email=$2",
    [envelopeId, guest.email],
  );
  assert.equal(fields.rowCount, 1);
  await submitSigningForToken(
    guestToken,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: fields.rows.map(({ id }) => ({
        fieldId: id,
        inputMethod: "typed",
        type: "signature",
        value: guest.name,
      })),
    },
    {
      database,
      verifiedMethods,
      emailService: mail,
      storageService: storage,
      tenant: ctx,
    },
  );
  for (
    let i = 0;
    i < 4 &&
    !(await readTenantAgreement(database, envelopeId))?.completionReleasedAt;
    i++
  ) {
    await advanceTenantAgreement(ctx, envelopeId);
  }
  const agreement = await readTenantAgreement(database, envelopeId);
  assert.ok(agreement?.completionReleasedAt);
  assert.ok(agreement.completionEmailsSentAt);
  assert.equal(agreement.authoritySealed, null);
  const steps = ["issued", "signed_1", "completed"];
  const stages = (await readTenantWrites(database, envelopeId))
    .filter((write) => steps.includes(write.step))
    .sort((a, b) => Number(a.nonce) - Number(b.nonce));
  assert.deepEqual(
    stages.map((w) => w.step),
    steps,
  );
  assert.ok(stages.every((w) => w.settled === "confirmed"));
  const object = provider.smartObjects.get(agreement.objectId!);
  assert.ok(object);
  assert.deepEqual(
    object.history.map((h) => h.action_id),
    stages.map((w) => w.resultId),
  );
  assert.deepEqual(Object.keys(object.custom), ["fingerprint"]);
  assert.equal(paidCalls(), 3);
  assert.ok(organization.balances.mainnet < fundedBalance);
  await advanceTenantAgreement(ctx, envelopeId);
  assert.equal(paidCalls(), 3);
  assert.equal(await tenantRecordDocument(database, receipt.businessRef), null);
  const holder = await tenantHolderReceiptDocument(
    database,
    owner.workspace.id,
    envelopeId,
  );
  assert.ok(holder);
  const record = JSON.parse(holder);
  assert.equal(record.network, "dual-mainnet");
  assert.equal(record.dual_origin, DUAL_MAINNET_ORIGIN);
  const signed = await getWorkspaceEnvelopeDownload(
    owner.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const bytes = (await storage.getObject(signed.key)).body;
  assert.equal(record.final_sha256, sha256(bytes));
  const seal = await checkTenantFileSeal(
    record,
    bytes,
    "workspace holder receipt",
  );
  assert.equal(seal?.verdict, "SEAL_VALID_PINNED");
  const reads: string[] = [];
  const verified = await checkAgainstDual({
    record,
    fileSha256: sha256(bytes),
    getJson: async (url: string) => {
      assert.equal(new URL(url).origin, DUAL_MAINNET_ORIGIN);
      reads.push(url);
      const response = await fixtureFetch(url);
      return { status: response.status, json: await response.json() };
    },
  });
  assert.equal(verified.outcome, "pass", JSON.stringify(verified.checks));
  assert.ok(reads.length > 0);
  assert.equal(
    provider.requests.filter((r) => r.plane === "sandbox").length,
    0,
  );
  assert.deepEqual(unexpectedHosts, []);
  t.diagnostic(
    `Isolated Mainnet fixture ${receipt.businessRef}: zero unapproved writes; ${steps.join(", ")} confirmed. Sealed PDF ${sha256(bytes)}; ${reads.length} public fixture reads.`,
  );

  await t.test("one reviewed Mainnet kickoff leaves the global gate closed and the worker settles only its stored approval", async () => {
    process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = "another-organization";
    delete process.env.SIGNUDOC_MAINNET_DELIVERY;
    const makeDraft = (title: string, email: string) => createTenantDraft(ctx, owner, {
      filename: "fictional.pdf",
      pdf: source,
      title,
      guests: [{ name: "QA Signer", email }],
      recordVersion: 2,
    });
    const targetGuest = "scoped-signer@example.test";
    const target = await makeDraft("One invited draft", targetGuest);
    const other = await makeDraft("Another draft", "other-signer@example.test");
    const kickoff = { expiresInDays: 7 };
    const draftReview = (id: string) => readMainnetAgreementReview(ctx, owner, id);
    const blocked = await draftReview(target.envelopeId);
    assert.equal(blocked.pilotOrganizationAllowed, false);
    assert.equal(blocked.deliveryConfigured, false);
    const permission = `${organizationId}:${target.envelopeId}:${blocked.digest}`;
    process.env.SIGNUDOC_MAINNET_SINGLE_AGREEMENT = permission;

    const eligible = await draftReview(target.envelopeId);
    assert.equal(eligible.digest, blocked.digest);
    assert.equal(eligible.pilotOrganizationAllowed, true);
    assert.equal(eligible.deliveryConfigured, true);
    const bulk = await readMainnetAgreementReview(ctx, owner, target.envelopeId, "bulk-send");
    assert.equal(bulk.pilotOrganizationAllowed, false);
    assert.equal(bulk.deliveryConfigured, false);
    const unrelated = await draftReview(other.envelopeId);
    assert.equal(unrelated.pilotOrganizationAllowed, false);
    assert.equal(unrelated.deliveryConfigured, false);
    const priorWrites = writes().length;
    const priorPaid = paidCalls();
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, eligible.digest), /pilot organization/);
    await assert.rejects(recordAgreement(ctx, owner, other.envelopeId, unrelated.digest, kickoff), /pilot organization/);
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, undefined, kickoff), /approve.*fees/);

    await database.query("update envelopes set title=$2 where id=$1", [target.envelopeId, "Changed after review"]);
    const changed = await draftReview(target.envelopeId);
    assert.notEqual(changed.digest, eligible.digest);
    assert.equal(changed.pilotOrganizationAllowed, false);
    assert.equal(changed.deliveryConfigured, false);
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, changed.digest, kickoff), /pilot organization/);
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, eligible.digest, kickoff), /agreement has changed/);
    await database.query("update envelopes set title=$2 where id=$1", [target.envelopeId, eligible.title]);

    delete process.env.AGENTMAIL_INBOX_ID;
    assert.equal((await draftReview(target.envelopeId)).deliveryConfigured, false);
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, eligible.digest, kickoff), /invitation sender/);
    process.env.AGENTMAIL_INBOX_ID = "fixture-sender@example.test";
    process.env.SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_INBOX_ID = scopedInbox;
    assert.equal((await draftReview(target.envelopeId)).deliveryConfigured, false);
    await assert.rejects(recordAgreement(ctx, owner, target.envelopeId, eligible.digest, kickoff), /invitation sender/);
    process.env.SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY = scopedKey;
    delete process.env.AGENTMAIL_INBOX_ID;
    assert.equal((await draftReview(target.envelopeId)).deliveryConfigured, true);
    assert.equal(writes().length, priorWrites);
    assert.equal(await readTenantAgreement(database, target.envelopeId), null);
    assert.equal(await readTenantAgreement(database, other.envelopeId), null);

    provider.pendingReads = 80;
    const pending = await recordAgreement({ ...ctx, settleDelaysMs: [] }, owner, target.envelopeId, eligible.digest, kickoff);
    assert.equal(pending.issued, "pending");
    assert.equal(paidCalls(), priorPaid + 1);
    assert.equal(await recordedMainnetApproval(database, target.envelopeId, owner.workspace.id, organizationId), eligible.digest);
    await assert.rejects(
      sendAgreement(ctx, owner, target.envelopeId, { confirm: true }),
      /resume its kickoff/i,
    );
    provider.pendingReads = 0;
    for (const log of provider.actionLogs.values()) log.pendingReadsLeft = 0;

    process.env.SIGNUDOC_MAINNET_SINGLE_AGREEMENT = `${organizationId}:${target.envelopeId}:${changed.digest}`;
    const emailBinding = { database, envelopeId: target.envelopeId, workspaceId: owner.workspace.id, fallback: () => mail };
    assert.equal(await agreementEmailService({ ...emailBinding, network: "mainnet" }), mail);
    await runKickoffWorker(ctx);
    const issued = async () => latestWrite(await readTenantWrites(database, target.envelopeId), "issued");
    assert.equal((await issued())?.settled, null);
    assert.deepEqual(await readTenantInvitations(database, target.envelopeId), []);

    process.env.SIGNUDOC_MAINNET_SINGLE_AGREEMENT = permission;
    assert.equal(await agreementEmailService({ ...emailBinding, network: "sandbox" }), mail);
    assert.equal(await agreementEmailService({ ...emailBinding, network: "mainnet", workspaceId: "other-workspace" }), mail);
    assert.equal(await agreementEmailService({ ...emailBinding, network: "mainnet", envelopeId: other.envelopeId }), mail);
    await runKickoffWorker(ctx);
    assert.equal((await issued())?.settled, "confirmed");
    const [invitation] = await readTenantInvitations(database, target.envelopeId);
    assert.equal(invitation?.state, "sent");
    await runKickoffWorker(ctx);
    assert.equal(paidCalls(), priorPaid + 1);
    assert.equal(scopedOutbox.length, 1);
    assert.deepEqual(scopedOutbox[0]!.to, [targetGuest]);
    const scopedLink = /\/sign\/([^\s"<]+)/.exec(scopedOutbox[0]!.text)?.[1];
    assert.ok(scopedLink);
    const scopedToken = decodeURIComponent(scopedLink);
    delete process.env.SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY;
    await assert.rejects(sendSignerEmailCode(scopedToken, { database }), /partially configured/);
    assert.equal(scopedOutbox.length, 1);
    process.env.SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY = scopedKey;
    await sendSignerEmailCode(scopedToken, { database });
    assert.equal(scopedOutbox.length, 2);
    assert.deepEqual(scopedOutbox[1]!.to, [targetGuest]);
    const code = /^\d{6}$/m.exec(scopedOutbox[1]!.text)?.[0];
    assert.ok(code);
    await verifySignerCheck(scopedToken, { code, method: "email_code" }, { database });
    await recordSignerConsent(scopedToken, { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION }, { database, verifiedMethods });
    const scopedFields = await database.query<{ id: string }>("select id from fields where envelope_id=$1", [target.envelopeId]);
    await submitSigningForToken(scopedToken, {
      clientTimezoneOffsetMinutes: 0,
      fields: scopedFields.rows.map(({ id }) => ({ fieldId: id, inputMethod: "typed", type: "signature", value: "QA Signer" })),
    }, { database, verifiedMethods, storageService: storage, tenant: ctx });
    for (let i = 0; i < 4 && !(await readTenantAgreement(database, target.envelopeId))?.completionEmailsSentAt; i++) {
      await advanceTenantAgreement(ctx, target.envelopeId);
    }
    assert.ok((await readTenantAgreement(database, target.envelopeId))?.completionEmailsSentAt);
    await advanceTenantAgreement(ctx, target.envelopeId);
    assert.equal(scopedOutbox.length, 4);
    assert.deepEqual(scopedOutbox.slice(2).flatMap(({ to }) => to).sort(), [email, targetGuest].sort());
    assert.ok(scopedOutbox.slice(2).every(({ labels }) => labels?.[0]?.startsWith("signudoc-completion-")));
    const recovery = { ...ctx, now: () => ctx.now() + COMPLETION_MAIL_CHECK_DELAY_MS };
    assert.deepEqual((await completionMailView(database, target.envelopeId, recovery.now())).map(({ state }) => state).sort(), ["accepted", "unknown"]);
    assert.deepEqual(scopedReadbacks, []);
    await advanceTenantAgreement(recovery, target.envelopeId);
    assert.deepEqual(scopedReadbacks, [scopedInboxPath, `${scopedInboxPath}/${scopedMessageId(2)}`]);
    assert.deepEqual((await completionMailView(database, target.envelopeId, recovery.now())).map(({ state }) => state), ["accepted", "accepted"]);
    assert.equal(scopedOutbox.length, 4);
    assert.equal(paidCalls(), priorPaid + 3);
    assert.equal(outbox.filter((message) => message.to === targetGuest).length, 0);
    assert.equal(outbox.filter((message) => message.to === "other-signer@example.test").length, 0);
    assert.deepEqual(unexpectedHosts, []);
  });
});
