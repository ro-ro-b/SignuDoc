import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { PDFDocument } from "pdf-lib";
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
import { joinWithInvitation } from "../dual-workspace/members.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { inviteTeammate } from "../dual-workspace/team.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { runAgreementAction } from "./actions.ts";
import { checkNamedApproval, decideNamedApproval } from "./approval.ts";
import { approverPresence, readApprovalRoster } from "./approvers.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";
import { createBulkSendBatch } from "./bulk-send.ts";
import { callTenantDual } from "./client.ts";
import { tenantContextFrom } from "./context.ts";
import { parsePublicObject } from "./contract.ts";
import { createTenantDraft } from "./draft.ts";
import { recordAgreement } from "./record.ts";
import { sendAgreement } from "./send.ts";
import { documentBytes, sha256Hex } from "./snapshot.ts";
import { isTenantApprovalClear, readTenantAgreement } from "./store.ts";
import {
  createTenantDraftFromTemplate,
  listTenantTemplates,
  saveTenantTemplate,
} from "./templates.ts";
import { tenantAgreementView } from "./view.ts";

// Real disposable Postgres, fictional PDFs and accounts, the local Dual
// stand-in and a captured outbox. No hosted calls, mail or customer data.
let database: pg.Pool, storage: StorageService, fixtureDir: string;
const fixtureWorkspaces = new Set<string>();
const SECRET = "approval-fixture-key-0123456789012345678901234567";
const outbox: TransactionalEmailMessage[] = [];
const email = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);
    return {
      accepted: [message.to],
      rejected: [],
      messageId: `fixture-${outbox.length}`,
    };
  },
  sendBatch: async () => [],
} as unknown as EmailService;

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  fixtureDir = await mkdtemp(path.join(tmpdir(), "signudoc-approval-db-"));
  Object.assign(process.env, {
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_SECRET: SECRET,
    EMAIL_DRIVER: "capture",
    EMAIL_CAPTURE_DIR: path.join(fixtureDir, "outbox"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(fixtureDir, "storage"),
  });
  storage = createStorageService();
});

after(async () => {
  if (!database) return;
  const values = [[...fixtureWorkspaces]];
  try {
    await database.query(
      "DELETE FROM dual_tenant_agreement_templates WHERE workspace_id = ANY($1::text[])",
      values,
    );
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
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
  }
});

function harness() {
  const now = Date.now(),
    standIn = new DualStandIn({ now: () => now }),
    key = deriveWorkspaceKey(`dedicated:${SECRET}`);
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
    now: () => now,
    sleep: async () => {},
    transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: async () => {} },
  };
  const context = tenantContextFrom(workspace.config, {
    workspace,
    database,
    now: () => now,
    sleep: async () => {},
    settleDelaysMs: [0, 0, 0],
    storage: () => storage,
    email: () => email,
    transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: async () => {} },
  });
  return { standIn, workspace, context };
}

type Harness = ReturnType<typeof harness>;
const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    name: `Fictional Guest ${i + 1}`,
    email: `guest-${i + 1}-${randomUUID()}@example.test`,
  }));

/** A funded owner, and templates saved from a two-guest version 1 draft. */
async function setup(h: Harness) {
  const address = `approval-${randomUUID()}@example.test`;
  const signup = await startSignup(h.workspace, null, {
    consent: true,
    email: address,
    organizationName: "Fictional Approval Studio",
  });
  const token = signup.session!.token;
  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(address, "confirm"),
  });
  const active = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: "Fictional Approval Studio",
  });
  assert.ok(active.view.step === "active");
  await claimFaucet(h.workspace, token, {
    confirm: true,
    organizationId: active.view.organization.id,
    amount: FAUCET_GRANT_BASE_UNITS,
  });
  const presence = await senderPresence(h.context, token);
  fixtureWorkspaces.add(presence.workspace.id);
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText("Fictional approval fixture. No legal effect.");
  const source = await createTenantDraft(h.context, presence, {
    filename: "fictional.pdf",
    title: "Template source",
    recordVersion: 1,
    pdf: await pdf.save(),
    guests: people(2),
  });
  const approval = await saveTenantTemplate(h.context, presence, source.envelopeId, {
    name: "Fictional supply, approved",
    roleNames: ["Supplier", "Buyer"],
    approvalRequired: true,
  });
  const plain = await saveTenantTemplate(h.context, presence, source.envelopeId, {
    name: "Fictional supply",
    roleNames: ["Supplier", "Buyer"],
  });
  return { presence, approval, plain, source, token };
}

/** A fictional teammate who accepted Dual's invitation and signed in. */
async function teammate(h: Harness, ownerToken: string, join = true) {
  const address = `teammate-${randomUUID()}@example.test`;
  await inviteTeammate(h.workspace, ownerToken, { consent: true, email: address });
  if (!join) return { email: address, token: "", walletId: "" };
  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(address, "invite"),
  });
  return {
    email: address,
    token: joined.session!.token,
    walletId: h.standIn.account(address)!.id,
  };
}

const memberDecides = async (
  h: Harness,
  member: { token: string },
  id: string,
  decision: "approved" | "rejected",
) =>
  decideNamedApproval(h.context, await approverPresence(h.context, member.token), id, {
    confirm: true,
    decision,
  });

async function recordedDraft(h: Harness, presence: SenderPresence, templateId: string) {
  const made = await createTenantDraftFromTemplate(h.context, presence, templateId, {
    guests: people(2),
    title: "Fictional supply agreement",
  });
  await recordAgreement(h.context, presence, made.envelopeId);
  return made.envelopeId;
}

const executes = (h: Harness) => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
const view = (h: Harness, presence: SenderPresence, id: string) =>
  tenantAgreementView(database, presence.workspace.id, id, h.context.now());
const decide = (
  h: Harness,
  presence: SenderPresence,
  id: string,
  action: "approve" | "reject",
) =>
  runAgreementAction(h.context, presence, id, { action, confirm: true }, {
    ipAddress: null,
    userAgent: null,
  });
const send = (h: Harness, presence: SenderPresence, id: string) =>
  sendAgreement(h.context, presence, id, { confirm: true, expiresInDays: 7 });
const tokens = async (id: string) =>
  (
    await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM signers
       WHERE envelope_id = $1 AND signing_token_hash IS NOT NULL`,
      [id],
    )
  ).rows[0]!.count;

test("an approval template's version 2 draft is held until the owner's exact native approval, then sends normally", async () => {
  const h = harness(),
    { presence, approval, plain } = await setup(h);
  const listed = await listTenantTemplates(database, presence.workspace.id);
  assert.deepEqual(
    [approval.id, plain.id].map((id) => listed.find((t) => t.id === id)?.approvalRequired),
    [true, false],
  );
  await assert.rejects(
    saveTenantTemplate(h.context, presence, randomUUID(), { name: "x", approvalRequired: "yes" }),
    /true or false/,
  );

  const made = await createTenantDraftFromTemplate(h.context, presence, approval.id, {
    guests: people(2),
    title: "Fictional supply agreement",
  });
  const id = made.envelopeId;
  const envelope = await database.query(
    "SELECT tenant_record_version AS version FROM envelopes WHERE id = $1",
    [id],
  );
  // Upgraded to version 2 although saved from a two-guest version 1 draft.
  assert.equal(Number(envelope.rows[0].version), 2);
  assert.equal((await view(h, presence, id)).approval?.state, "awaiting-issuance");
  // The draft's setting never changes once made.
  await assert.rejects(
    database.query(
      "UPDATE dual_tenant_approvals SET template_sha256 = repeat('0', 64) WHERE envelope_id = $1",
      [id],
    ),
    /never change/,
  );

  await recordAgreement(h.context, presence, id);
  const recorded = (await readTenantAgreement(database, id))!;
  const manifest = JSON.parse(recorded.manifest.toString("utf8")) as {
    approval?: { policy: string; template_sha256: string };
  };
  const setting = await database.query(
    "SELECT template_sha256 FROM dual_tenant_approvals WHERE envelope_id = $1",
    [id],
  );
  assert.equal(recorded.policy, "owner-update-v2");
  assert.deepEqual(manifest.approval, {
    policy: "owner-v1",
    template_sha256: setting.rows[0].template_sha256,
  });
  assert.equal((await view(h, presence, id)).approval?.state, "awaiting-decision");

  // Send before any decision: refused before any key, link or mail.
  const mail = outbox.length,
    before = executes(h);
  await assert.rejects(send(h, presence, id), /needs your approval/);
  assert.equal(await isTenantApprovalClear(database, id), false);
  const held = (await readTenantAgreement(database, id))!;
  assert.equal(held.authorityKeyId, null);
  assert.equal(outbox.length, mail);
  assert.equal(executes(h), before);
  assert.equal(await tokens(id), 0);

  // Approved once, with the owner's session, read back exactly.
  await decide(h, presence, id, "approve");
  assert.equal(executes(h), before + 1, "one decision mint");
  const approved = (await view(h, presence, id)).approval!;
  assert.equal(approved.state, "approved");
  assert.equal(await isTenantApprovalClear(database, id), true);
  assert.ok(approved.objectId && approved.actionId);
  const read = await callTenantDual(
    "publicObject",
    { credential: { kind: "none" }, params: { objectId: approved.objectId } },
    h.context.transport,
  );
  assert.equal(read.kind, "ok");
  const object = parsePublicObject(read.kind === "ok" ? read.json : null);
  assert.equal(object.custom?.decision, "approved");
  assert.equal(object.custom?.agreement_object_id, recorded.objectId);
  assert.equal(object.custom?.manifest_sha256, recorded.manifestSha256);
  assert.equal(object.owner.toLowerCase(), recorded.ownerAddress.toLowerCase());
  assert.equal(JSON.stringify(object).includes("@example.test"), false);

  // Replayed: nothing minted again; the other choice is refused.
  await decide(h, presence, id, "approve");
  assert.equal(executes(h), before + 1);
  await assert.rejects(decide(h, presence, id, "reject"), /already approved/);
  assert.equal(executes(h), before + 1);

  const sent = await send(h, presence, id);
  assert.equal(sent.delivery, "sent");
  assert.equal(outbox.length, mail + 1);
});

test("a native rejection is final and never issues signing invitations", async () => {
  const h = harness(),
    { presence, approval } = await setup(h);
  const id = await recordedDraft(h, presence, approval.id);
  const mail = outbox.length;
  await decide(h, presence, id, "reject");
  const rejected = (await view(h, presence, id)).approval!;
  assert.equal(rejected.state, "rejected");
  assert.ok(rejected.objectId);
  await assert.rejects(send(h, presence, id), /rejected, so it can never be sent/);
  await assert.rejects(decide(h, presence, id, "approve"), /already rejected/);
  assert.equal((await readTenantAgreement(database, id))!.authorityKeyId, null);
  assert.equal(outbox.length, mail);
  assert.equal(await tokens(id), 0);
  const invitations = await database.query(
    "SELECT 1 FROM dual_tenant_invitations WHERE envelope_id = $1",
    [id],
  );
  assert.equal(invitations.rowCount, 0);
});

test("an ambiguous decision is only read back: never minted twice, Send stays held until proven", async () => {
  const h = harness(),
    { presence, approval } = await setup(h);

  // Lost before Dual processed it: pending for good, never executed again.
  const lost = await recordedDraft(h, presence, approval.id);
  h.standIn.inject({ plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ }, "network");
  const beforeLost = executes(h);
  await decide(h, presence, lost, "approve");
  const afterLost = executes(h);
  assert.equal(afterLost, beforeLost + 1);
  assert.equal((await view(h, presence, lost)).approval?.state, "pending");
  await decide(h, presence, lost, "approve");
  await runAgreementAction(h.context, presence, lost, { action: "check" }, {
    ipAddress: null,
    userAgent: null,
  });
  assert.equal(executes(h), afterLost, "no execute is repeated");
  await assert.rejects(decide(h, presence, lost, "reject"), /already approved, and Dual is still confirming it/);
  const mail = outbox.length;
  await assert.rejects(send(h, presence, lost), /still being confirmed/);
  assert.equal(outbox.length, mail);
  assert.equal(await tokens(lost), 0);

  // Processed, answer lost: reconciled by its nonce, exactly one mint.
  const processed = await recordedDraft(h, presence, approval.id);
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
    { afterProcessing: true },
  );
  await decide(h, presence, processed, "approve");
  const settled = (await view(h, presence, processed)).approval!;
  assert.equal(settled.state, "approved");
  const row = await database.query<{ native_template_id: string }>(
    "SELECT native_template_id FROM dual_tenant_approvals WHERE envelope_id = $1",
    [processed],
  );
  const mints = h.standIn.requests.filter(
    (r) =>
      r.plane === "sandbox" &&
      r.method === "POST" &&
      r.path === "/ebus/execute" &&
      (r.body as { action?: { mint?: { template_id?: string } } })?.action?.mint
        ?.template_id === row.rows[0]!.native_template_id,
  );
  assert.equal(mints.length, 1);
  assert.equal((await send(h, presence, processed)).delivery, "sent");
});

test("replacing the frozen manifest and losing its local row cannot open the signing gate", async () => {
  const h = harness(),
    { presence, approval } = await setup(h);
  const id = await recordedDraft(h, presence, approval.id);
  const recorded = (await readTenantAgreement(database, id))!;
  const manifest = JSON.parse(recorded.manifest.toString("utf8"));
  delete manifest.approval;
  await database.query(
    "UPDATE dual_tenant_agreements SET manifest = $2 WHERE envelope_id = $1",
    [id, documentBytes(manifest)],
  );
  await database.query("DELETE FROM dual_tenant_approvals WHERE envelope_id = $1", [id]);

  const mail = outbox.length,
    before = executes(h);
  assert.equal(await isTenantApprovalClear(database, id), false);
  await assert.rejects(send(h, presence, id), /not the one recorded on Dual/);
  assert.equal(await tokens(id), 0);
  assert.equal(outbox.length, mail);
  assert.equal(executes(h), before);
});

test("templates without approval are unaffected, and batches refuse approval templates before allocating", async () => {
  const h = harness(),
    { presence, approval, plain } = await setup(h);
  const id = await recordedDraft(h, presence, plain.id);
  assert.equal((await view(h, presence, id)).approval, null);
  const recorded = (await readTenantAgreement(database, id))!;
  assert.equal(
    Object.hasOwn(JSON.parse(recorded.manifest.toString("utf8")), "approval"),
    false,
  );
  const rows = await database.query(
    "SELECT 1 FROM dual_tenant_approvals WHERE envelope_id = $1",
    [id],
  );
  assert.equal(rows.rowCount, 0);
  const mail = outbox.length;
  assert.equal((await send(h, presence, id)).notifiedGuest, "Fictional Guest 1");
  assert.equal(outbox.length, mail + 1);

  const before = executes(h);
  await assert.rejects(
    createBulkSendBatch(h.context, presence, {
      confirm: true,
      idempotencyKey: randomUUID(),
      templateId: approval.id,
      expiresInDays: 7,
      rows: [1, 2].map((i) => ({ title: `Fictional row ${i}`, guests: people(2) })),
    }),
    /needs your approval for each agreement/,
  );
  const batches = await database.query(
    "SELECT 1 FROM dual_bulk_batches WHERE workspace_id = $1",
    [presence.workspace.id],
  );
  assert.equal(batches.rowCount, 0);
  assert.equal(executes(h), before);
  assert.equal(outbox.length, mail + 1);
});

test("only the named member approves, with their own account; the owner and other members cannot, and a copied receipt opens nothing", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token),
    pending = await teammate(h, token, false);

  // The roster: accepted members only, labelled by their email at Dual.
  const roster = await readApprovalRoster(h.context, presence);
  assert.deepEqual(
    roster.map((choice) => choice.walletId).sort(),
    [alice.walletId, bob.walletId].sort(),
  );
  assert.equal(roster.find((c) => c.walletId === alice.walletId)?.label, alice.email);
  assert.equal(roster.some((c) => c.label === pending.email), false);

  const save = (input: Record<string, unknown>) =>
    saveTenantTemplate(h.context, presence, source.envelopeId, {
      name: "Fictional supply, Alice approves",
      roleNames: ["Supplier", "Buyer"],
      ...input,
    });
  await assert.rejects(save({ approverWalletId: alice.walletId }), /only for a template/);
  await assert.rejects(
    save({ approvalRequired: true, approverWalletId: presence.workspace.walletId }),
    /not an accepted member/,
  );
  const named = await save({ approvalRequired: true, approverWalletId: alice.walletId });
  assert.deepEqual(named.approvalApprover, { label: alice.email, walletId: alice.walletId });
  const listed = (await listTenantTemplates(database, presence.workspace.id)).find(
    (t) => t.id === named.id,
  );
  assert.deepEqual(listed?.approvalApprover, { label: alice.email, walletId: alice.walletId });

  // The previous release's insert cannot swap the chosen member for the owner.
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_approvals
        (envelope_id, workspace_id, policy, template_id, template_sha256,
         native_template_name, created_at, updated_at)
       VALUES ($1, $2, 'owner-v1', $3, repeat('a', 64), $4, $5, $5)`,
      [source.envelopeId, presence.workspace.id, named.id, randomUUID(), h.context.now()],
    ),
    /this template requires its assigned member/,
  );

  const id = await recordedDraft(h, presence, named.id);
  const recorded = (await readTenantAgreement(database, id))!;
  const frozen = JSON.parse(recorded.manifest.toString("utf8")).approval;
  assert.equal(frozen.policy, "member-v1");
  assert.equal(frozen.approver_wallet_id, alice.walletId);
  assert.equal(JSON.stringify(frozen).includes("@"), false);

  const as = (role: "member" | "owner", walletId: string) =>
    tenantAgreementView(database, presence.workspace.id, id, h.context.now(), {
      role,
      walletId,
    });
  const owners = (await as("owner", presence.workspace.walletId)).approval!;
  assert.equal(owners.state, "awaiting-decision");
  assert.deepEqual(owners.approver, { label: alice.email });
  assert.equal(owners.canDecide, false);
  assert.equal((await as("member", alice.walletId)).approval?.canDecide, true);
  assert.equal((await as("member", bob.walletId)).approval?.canDecide, false);

  // Nobody else decides: not the owner, another member, or the owner's session here.
  const mail = outbox.length,
    before = executes(h);
  await assert.rejects(decide(h, presence, id, "approve"), /names another approver/);
  await assert.rejects(memberDecides(h, bob, id, "approved"), /Only the member this agreement names/);
  await assert.rejects(approverPresence(h.context, token), /Only the member named/);
  await assert.rejects(send(h, presence, id), /needs its named approver's approval/);
  assert.equal(await isTenantApprovalClear(database, id), false);
  assert.equal(executes(h), before);
  assert.equal(outbox.length, mail);
  assert.equal(await tokens(id), 0);

  // Alice approves, once, as herself.
  await memberDecides(h, alice, id, "approved");
  assert.equal(executes(h), before + 1, "one decision mint");
  const approved = (await as("member", alice.walletId)).approval!;
  assert.equal(approved.state, "approved");
  assert.equal(approved.canDecide, false);
  assert.equal(await isTenantApprovalClear(database, id), true);
  const aliceAddress = h.standIn.account(alice.email)!.address.toLowerCase();
  const issuer = recorded.ownerAddress.toLowerCase();
  assert.notEqual(aliceAddress, issuer);
  const read = await callTenantDual(
    "publicObject",
    { credential: { kind: "none" }, params: { objectId: approved.objectId! } },
    h.context.transport,
  );
  const object = parsePublicObject(read.kind === "ok" ? read.json : null);
  assert.equal(object.owner.toLowerCase(), aliceAddress);
  assert.equal(object.custom?.schema, "signudoc-member-approval-v1");
  assert.equal(object.custom?.approver_address, aliceAddress);
  assert.equal(object.custom?.issuer_address, issuer);
  assert.equal(object.custom?.approver_assignment_sha256, sha256Hex(
    Buffer.from(`${recorded.businessRef}:${alice.walletId}:${frozen.approver_member_id}`),
  ));
  assert.equal(Object.hasOwn(object.custom!, "approver_wallet_id"), false);
  assert.equal(Object.hasOwn(object.custom!, "approver_member_id"), false);
  assert.equal(object.custom?.manifest_sha256, recorded.manifestSha256);
  assert.equal(JSON.stringify(object).includes("@example.test"), false);
  const mint = h.standIn.actionLogs.find((a) => a.id === approved.actionId)!;
  assert.equal(mint.account.toLowerCase(), aliceAddress);
  assert.equal(h.standIn.richTemplates.get(object.templateId)!.owner.toLowerCase(), aliceAddress);

  // Replayed or checked: only read back. The other choice is refused.
  await memberDecides(h, alice, id, "approved");
  await checkNamedApproval(h.context, await approverPresence(h.context, alice.token), id);
  await runAgreementAction(h.context, presence, id, { action: "check" }, {
    ipAddress: null,
    userAgent: null,
  });
  await assert.rejects(memberDecides(h, alice, id, "rejected"), /already approved/);
  assert.equal(executes(h), before + 1);

  // Alice's receipt copied onto another draft opens neither its gate nor Send.
  const other = await recordedDraft(h, presence, named.id);
  const kept = await database.query(
    `SELECT native_template_id, decision, intent, receipt, approver_address
     FROM dual_tenant_approvals WHERE envelope_id = $1`,
    [id],
  );
  const copy = kept.rows[0];
  await database.query(
    `UPDATE dual_tenant_approvals SET native_template_id = $2, decision = $3,
       intent = $4, receipt = $5, approver_address = $6 WHERE envelope_id = $1`,
    [other, copy.native_template_id, copy.decision, copy.intent, copy.receipt, copy.approver_address],
  );
  assert.equal(await isTenantApprovalClear(database, other), false);
  const sentBefore = outbox.length;
  await assert.rejects(send(h, presence, other), /does not show the named approver's approval/);
  assert.equal(await tokens(other), 0);
  assert.equal(outbox.length, sentBefore);

  assert.equal((await send(h, presence, id)).delivery, "sent");

  // A lost template assignment cannot turn future drafts into owner review.
  await database.query(
    "DELETE FROM dual_tenant_template_approvers WHERE template_id = $1",
    [named.id],
  );
  const unavailable = (await listTenantTemplates(database, presence.workspace.id))
    .find((template) => template.id === named.id);
  assert.equal(unavailable?.approvalUnavailable, true);
  await assert.rejects(
    createTenantDraftFromTemplate(h.context, presence, named.id, {
      guests: people(2),
      title: "Fictional supply agreement",
    }),
    /can no longer be used/,
  );
  assert.equal(await isTenantApprovalClear(database, id), true);
});

test("a named rejection is final; a removed member cannot decide and their template makes no drafts; owner approval is unchanged", async () => {
  const h = harness(),
    { presence, approval, source, token } = await setup(h);
  const alice = await teammate(h, token);
  const named = await saveTenantTemplate(h.context, presence, source.envelopeId, {
    name: "Fictional supply, Alice approves",
    roleNames: ["Supplier", "Buyer"],
    approvalRequired: true,
    approverWalletId: alice.walletId,
  });
  const rejected = await recordedDraft(h, presence, named.id),
    held = await recordedDraft(h, presence, named.id);
  const mail = outbox.length;

  await memberDecides(h, alice, rejected, "rejected");
  assert.equal((await view(h, presence, rejected)).approval?.state, "rejected");
  await assert.rejects(send(h, presence, rejected), /rejected, so it can never be sent/);
  await assert.rejects(memberDecides(h, alice, rejected, "approved"), /already rejected/);
  assert.equal(await isTenantApprovalClear(database, rejected), false);
  const invitations = await database.query(
    "SELECT 1 FROM dual_tenant_invitations WHERE envelope_id = $1",
    [rejected],
  );
  assert.equal(invitations.rowCount, 0);

  // Removed at Dual: her session ends, the draft stays held, nothing falls back.
  h.standIn.removeMember(presence.workspace.organizationId, alice.email);
  const before = executes(h);
  await assert.rejects(memberDecides(h, alice, held, "approved"), /no longer shows you as a member/);
  await assert.rejects(send(h, presence, held), /needs its named approver's approval/);
  await assert.rejects(decide(h, presence, held, "approve"), /names another approver/);
  await assert.rejects(
    createTenantDraftFromTemplate(h.context, presence, named.id, {
      guests: people(2),
      title: "Fictional supply agreement",
    }),
    /no longer an accepted member/,
  );
  assert.equal(executes(h), before);
  assert.equal(outbox.length, mail);
  assert.equal(await tokens(rejected) + (await tokens(held)), 0);
  assert.equal(
    (await readApprovalRoster(h.context, presence)).some((c) => c.walletId === alice.walletId),
    false,
  );

  // Owner approval templates are as before: the owner decides, and only they.
  const owners = await recordedDraft(h, presence, approval.id);
  const policy = await database.query(
    "SELECT policy, approver_wallet_id FROM dual_tenant_approvals WHERE envelope_id = $1",
    [owners],
  );
  assert.deepEqual(policy.rows[0], { policy: "owner-v1", approver_wallet_id: null });
  assert.equal(
    (await tenantAgreementView(database, presence.workspace.id, owners, h.context.now(), {
      role: "owner",
      walletId: presence.workspace.walletId,
    })).approval?.canDecide,
    true,
  );
  await decide(h, presence, owners, "approve");
  assert.equal((await send(h, presence, owners)).delivery, "sent");
});
