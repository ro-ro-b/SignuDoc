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
import {
  approvalRouteSha256,
  type TenantApprovalRouteStep,
} from "./agreement.ts";
import { checkNamedApproval, decideNamedApproval } from "./approval.ts";
import { approverPresence } from "./approvers.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";
import { createBulkSendBatch } from "./bulk-send.ts";
import { callTenantDual } from "./client.ts";
import { tenantContextFrom } from "./context.ts";
import { parsePublicObject } from "./contract.ts";
import { createTenantDraft } from "./draft.ts";
import { recordAgreement } from "./record.ts";
import { sendAgreement } from "./send.ts";
import { sha256Hex } from "./snapshot.ts";
import {
  approvalAssignmentSha256Sql,
  approvalRouteSha256Sql,
  isTenantApprovalClear,
  latestWrite,
  readTenantAgreement,
  readTenantWrites,
} from "./store.ts";
import {
  createTenantDraftFromTemplate,
  listTenantTemplates,
  saveTenantTemplate,
} from "./templates.ts";
import { tenantAgreementView } from "./view.ts";

// Ordered approval routes, end to end: real disposable Postgres, fictional
// PDFs and accounts, the local Dual stand-in and a captured outbox. No hosted
// calls, mail or customer data.
let database: pg.Pool, storage: StorageService, fixtureDir: string;
const fixtureWorkspaces = new Set<string>();
const SECRET = "approval-route-fixture-key-0123456789012345678901";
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
  fixtureDir = await mkdtemp(path.join(tmpdir(), "signudoc-approval-route-db-"));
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
type Member = { email: string; token: string; walletId: string };
const people = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    name: `Fictional Guest ${i + 1}`,
    email: `guest-${i + 1}-${randomUUID()}@example.test`,
  }));

/** A funded owner, and a two-guest draft to keep templates from. */
async function setup(h: Harness, recordVersion: 1 | 2 = 1) {
  const address = `route-owner-${randomUUID()}@example.test`;
  const signup = await startSignup(h.workspace, null, {
    consent: true,
    email: address,
    organizationName: "Fictional Review Studio",
  });
  const token = signup.session!.token;
  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(address, "confirm"),
  });
  const active = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: "Fictional Review Studio",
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
  pdf.addPage([612, 792]).drawText("Fictional review route fixture. No legal effect.");
  const source = await createTenantDraft(h.context, presence, {
    filename: "fictional.pdf",
    title: "Template source",
    recordVersion,
    pdf: await pdf.save(),
    guests: people(2),
  });
  return { presence, source, token };
}

/** A fictional teammate who accepted Dual's invitation and signed in. */
async function teammate(h: Harness, ownerToken: string): Promise<Member> {
  const address = `reviewer-${randomUUID()}@example.test`;
  await inviteTeammate(h.workspace, ownerToken, { consent: true, email: address });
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

const ownerStep = { kind: "owner" } as const;
const memberStep = (member: Member) => ({ kind: "member", walletId: member.walletId }) as const;

async function routeTemplate(
  h: Harness,
  presence: SenderPresence,
  sourceId: string,
  approvalRoute: ReadonlyArray<{ kind: "owner" } | { kind: "member"; walletId: string }>,
) {
  return saveTenantTemplate(h.context, presence, sourceId, {
    name: "Fictional supply, reviewed in order",
    roleNames: ["Supplier", "Buyer"],
    approvalRequired: true,
    approvalRoute,
  });
}

async function recordedDraft(h: Harness, presence: SenderPresence, templateId: string) {
  const made = await createTenantDraftFromTemplate(h.context, presence, templateId, {
    guests: people(2),
    title: "Fictional supply agreement",
  });
  await recordAgreement(h.context, presence, made.envelopeId);
  return made.envelopeId;
}

const executes = (h: Harness) => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
const ownerDecides = (h: Harness, presence: SenderPresence, id: string, action: "approve" | "reject") =>
  runAgreementAction(h.context, presence, id, { action, confirm: true }, {
    ipAddress: null,
    userAgent: null,
  });
const memberDecides = async (
  h: Harness,
  member: Member,
  id: string,
  decision: "approved" | "rejected",
) =>
  decideNamedApproval(h.context, await approverPresence(h.context, member.token), id, {
    confirm: true,
    decision,
  });
const send = (h: Harness, presence: SenderPresence, id: string) =>
  sendAgreement(h.context, presence, id, { confirm: true, expiresInDays: 7 });
const viewAs = (
  h: Harness,
  presence: SenderPresence,
  id: string,
  role: "member" | "owner",
  walletId: string,
) =>
  tenantAgreementView(database, presence.workspace.id, id, h.context.now(), {
    role,
    walletId,
  });
const tokens = async (id: string) =>
  (
    await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM signers
       WHERE envelope_id = $1 AND signing_token_hash IS NOT NULL`,
      [id],
    )
  ).rows[0]!.count;
const invitations = async (id: string) =>
  (await database.query("SELECT 1 FROM dual_tenant_invitations WHERE envelope_id = $1", [id]))
    .rowCount;

type StepRow = {
  step: number;
  kind: string;
  decision: string | null;
  intent: unknown;
  receipt: {
    actionId: string;
    objectId: string;
    stateHash: string;
    snapshot: Record<string, unknown>;
  } | null;
  approver_address: string | null;
  native_template_id: string | null;
  action_id: string | null;
};
const steps = async (id: string) =>
  (
    await database.query<StepRow>(
      `SELECT step::int AS step, kind, decision, intent, receipt, approver_address,
              native_template_id, action_id
       FROM dual_tenant_approval_steps WHERE envelope_id = $1 ORDER BY step`,
      [id],
    )
  ).rows;

async function publicObject(h: Harness, objectId: string) {
  const read = await callTenantDual(
    "publicObject",
    { credential: { kind: "none" }, params: { objectId } },
    h.context.transport,
  );
  assert.equal(read.kind, "ok");
  return parsePublicObject(read.kind === "ok" ? read.json : null);
}

/** The route the manifest froze: identities only. */
async function frozenRoute(id: string): Promise<TenantApprovalRouteStep[]> {
  const recorded = (await readTenantAgreement(database, id))!;
  const approval = JSON.parse(recorded.manifest.toString("utf8")).approval as {
    route: Array<{ kind: string; approver_wallet_id?: string; approver_member_id?: string }>;
  };
  return approval.route.map((step) =>
    step.kind === "owner"
      ? { kind: "owner" }
      : {
          kind: "member",
          memberId: step.approver_member_id!,
          walletId: step.approver_wallet_id!,
        },
  );
}

test("two reviewers approve in sequence, each with their own account, and nothing is released mid-route", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [
    memberStep(alice),
    memberStep(bob),
  ]);
  assert.deepEqual(template.approvalRoute, [
    { kind: "member", label: alice.email, walletId: alice.walletId },
    { kind: "member", label: bob.email, walletId: bob.walletId },
  ]);
  const listed = (await listTenantTemplates(database, presence.workspace.id)).find(
    (t) => t.id === template.id,
  )!;
  assert.equal(listed.approvalRequired, true);
  assert.equal(listed.approvalApprover, null);
  assert.equal(listed.approvalUnavailable, undefined);
  assert.equal(listed.approvalRoute?.length, 2);
  // The template row says its approval is named, so no reader takes it as the owner's.
  const row = await database.query(
    "SELECT approval_required, named_approval_required FROM dual_tenant_agreement_templates WHERE id = $1",
    [template.id],
  );
  assert.deepEqual(row.rows[0], { approval_required: true, named_approval_required: true });

  const id = await recordedDraft(h, presence, template.id);
  const recorded = (await readTenantAgreement(database, id))!;
  const route = await frozenRoute(id);
  assert.deepEqual(
    route.map((step) => (step.kind === "member" ? step.walletId : "owner")),
    [alice.walletId, bob.walletId],
  );
  // The frozen route names identities only, never an email.
  assert.equal(
    JSON.stringify(JSON.parse(recorded.manifest.toString("utf8")).approval).includes("@"),
    false,
  );

  const owners = (await viewAs(h, presence, id, "owner", presence.workspace.walletId)).approval!;
  assert.equal(owners.state, "awaiting-decision");
  assert.equal(owners.canDecide, false);
  assert.equal(owners.route?.current, 1);
  assert.deepEqual(
    owners.route?.steps.map((step) => step.state),
    ["awaiting-decision", "waiting"],
  );
  assert.equal((await viewAs(h, presence, id, "member", alice.walletId)).approval?.canDecide, true);
  assert.equal((await viewAs(h, presence, id, "member", bob.walletId)).approval?.canDecide, false);

  // Nobody but the reviewer at step 1: not the owner (not on this route), not bob.
  const mail = outbox.length,
    before = executes(h);
  await assert.rejects(ownerDecides(h, presence, id, "approve"), /not on this agreement's approval route/);
  await assert.rejects(memberDecides(h, bob, id, "approved"), /not your turn yet/);
  assert.equal((await steps(id))[1]!.approver_address, null, "nothing kept out of turn");
  await assert.rejects(send(h, presence, id), /approver at step 1/);
  assert.equal(await isTenantApprovalClear(database, id), false);
  assert.equal(executes(h), before);

  // Step 1: alice, once, as herself, bound to the issued record.
  await memberDecides(h, alice, id, "approved");
  assert.equal(executes(h), before + 1, "one decision mint");
  const [first] = await steps(id);
  assert.equal(first!.decision, "approved");
  assert.ok(first!.receipt);
  const aliceAddress = h.standIn.account(alice.email)!.address.toLowerCase();
  const issuer = recorded.ownerAddress.toLowerCase();
  const issued = latestWrite(await readTenantWrites(database, id), "issued")!;
  const aliceObject = await publicObject(h, first!.receipt!.objectId);
  assert.equal(aliceObject.owner.toLowerCase(), aliceAddress);
  assert.deepEqual(
    {
      schema: aliceObject.custom?.schema,
      step: aliceObject.custom?.step,
      step_count: aliceObject.custom?.step_count,
      step_kind: aliceObject.custom?.step_kind,
      approver_address: aliceObject.custom?.approver_address,
      issuer_address: aliceObject.custom?.issuer_address,
      route_sha256: aliceObject.custom?.route_sha256,
      prior_kind: aliceObject.custom?.prior_kind,
      prior_action_id: aliceObject.custom?.prior_action_id,
      prior_object_id: aliceObject.custom?.prior_object_id,
      prior_hash: aliceObject.custom?.prior_hash,
      manifest_sha256: aliceObject.custom?.manifest_sha256,
      source_sha256: aliceObject.custom?.source_sha256,
      decision: aliceObject.custom?.decision,
    },
    {
      schema: "signudoc-route-approval-v1",
      step: 1,
      step_count: 2,
      step_kind: "member",
      approver_address: aliceAddress,
      issuer_address: issuer,
      route_sha256: approvalRouteSha256(recorded.businessRef, route),
      prior_kind: "issued",
      prior_action_id: issued.resultId,
      prior_object_id: recorded.objectId,
      prior_hash: issued.dataHash,
      manifest_sha256: recorded.manifestSha256,
      source_sha256: recorded.sourceSha256,
      decision: "approved",
    },
  );
  const firstMember = route[0]!.kind === "member" ? route[0]!.memberId : "";
  assert.equal(
    aliceObject.custom?.approver_assignment_sha256,
    sha256Hex(Buffer.from(`${recorded.businessRef}:${alice.walletId}:${firstMember}`)),
  );
  const published = JSON.stringify(aliceObject);
  for (const secret of ["@example.test", alice.walletId, bob.walletId, firstMember]) {
    assert.equal(published.includes(secret), false, "no raw identity or email on Dual");
  }

  // Mid-route: nothing released, invited, keyed or mailed.
  assert.equal(await isTenantApprovalClear(database, id), false);
  await assert.rejects(send(h, presence, id), /approver at step 2/);
  assert.equal((await readTenantAgreement(database, id))!.authorityKeyId, null);
  assert.equal(await tokens(id), 0);
  assert.equal(await invitations(id), 0);
  assert.equal(outbox.length, mail);
  const middle = (await viewAs(h, presence, id, "member", bob.walletId)).approval!;
  assert.equal(middle.route?.current, 2);
  assert.equal(middle.canDecide, true);
  assert.deepEqual(middle.route?.steps.map((step) => step.state), ["approved", "awaiting-decision"]);

  // Replayed or checked: only read back; the other choice is refused.
  await memberDecides(h, alice, id, "approved");
  await checkNamedApproval(h.context, await approverPresence(h.context, alice.token), id);
  await assert.rejects(memberDecides(h, alice, id, "rejected"), /already approved/);
  assert.equal(executes(h), before + 1);

  // Step 2: bob, bound to alice's kept approval by its action.
  await memberDecides(h, bob, id, "approved");
  assert.equal(executes(h), before + 2);
  const [kept, second] = await steps(id);
  const bobObject = await publicObject(h, second!.receipt!.objectId);
  const bobAddress = h.standIn.account(bob.email)!.address.toLowerCase();
  assert.equal(bobObject.owner.toLowerCase(), bobAddress);
  assert.equal(bobObject.custom?.step, 2);
  assert.equal(bobObject.custom?.prior_kind, "approval");
  assert.equal(bobObject.custom?.prior_action_id, kept!.receipt!.actionId);
  assert.equal(bobObject.custom?.prior_object_id, kept!.receipt!.objectId);
  assert.equal(bobObject.custom?.prior_hash, kept!.receipt!.stateHash);
  assert.equal(bobObject.custom?.route_sha256, aliceObject.custom?.route_sha256);
  assert.equal(h.standIn.actionLogs.find((a) => a.id === second!.receipt!.actionId)!.account.toLowerCase(), bobAddress);

  const done = (await viewAs(h, presence, id, "owner", presence.workspace.walletId)).approval!;
  assert.equal(done.state, "approved");
  assert.equal(done.route?.current, null);
  assert.equal(await isTenantApprovalClear(database, id), true);
  assert.equal((await send(h, presence, id)).delivery, "sent");
  assert.equal(outbox.length, mail + 1);
});

test("the owner can be one step, first or later, decides only on that turn, and never stands in for a member", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token);
  const ownerFirst = await routeTemplate(h, presence, source.envelopeId, [ownerStep, memberStep(alice)]);
  const ownerLast = await routeTemplate(h, presence, source.envelopeId, [memberStep(alice), ownerStep]);

  // Owner first: alice waits; the owner decides step 1 with the owner's own account.
  const first = await recordedDraft(h, presence, ownerFirst.id);
  const before = executes(h);
  await assert.rejects(memberDecides(h, alice, first, "approved"), /not your turn yet/);
  assert.equal((await viewAs(h, presence, first, "owner", presence.workspace.walletId)).approval?.canDecide, true);
  await ownerDecides(h, presence, first, "approve");
  assert.equal(executes(h), before + 1);
  const recorded = (await readTenantAgreement(database, first))!;
  const [mine] = await steps(first);
  const ownerObject = await publicObject(h, mine!.receipt!.objectId);
  assert.equal(ownerObject.owner.toLowerCase(), recorded.ownerAddress.toLowerCase());
  assert.equal(ownerObject.custom?.step_kind, "owner");
  assert.equal(ownerObject.custom?.approver_address, recorded.ownerAddress.toLowerCase());
  assert.equal(
    ownerObject.custom?.approver_assignment_sha256,
    sha256Hex(Buffer.from(`${recorded.businessRef}:owner:${recorded.walletId}`)),
  );
  assert.equal(mine!.approver_address, null);

  // Pressed again, the owner's decision is only read back: it never decides
  // alice's step, and Send still waits for her.
  await ownerDecides(h, presence, first, "approve");
  await assert.rejects(ownerDecides(h, presence, first, "reject"), /already approved/);
  assert.equal(executes(h), before + 1);
  assert.equal((await steps(first))[1]!.decision, null);
  assert.equal(await isTenantApprovalClear(database, first), false);
  await assert.rejects(send(h, presence, first), /approver at step 2/);
  assert.equal((await viewAs(h, presence, first, "owner", presence.workspace.walletId)).approval?.canDecide, false);

  await memberDecides(h, alice, first, "approved");
  assert.equal(await isTenantApprovalClear(database, first), true);
  assert.equal((await send(h, presence, first)).delivery, "sent");

  // Owner last: the owner waits for alice.
  const last = await recordedDraft(h, presence, ownerLast.id);
  await assert.rejects(ownerDecides(h, presence, last, "approve"), /not your turn yet/);
  await assert.rejects(send(h, presence, last), /approver at step 1/);
  await memberDecides(h, alice, last, "approved");
  await assert.rejects(send(h, presence, last), /needs your approval at step 2/);
  await ownerDecides(h, presence, last, "approve");
  const [, ownerStepRow] = await steps(last);
  assert.equal((await publicObject(h, ownerStepRow!.receipt!.objectId)).custom?.prior_kind, "approval");
  assert.equal(await isTenantApprovalClear(database, last), true);
  assert.equal((await send(h, presence, last)).delivery, "sent");
});

test("an early rejection ends the route for good: no later step, invitation, key or mail", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [
    memberStep(alice),
    memberStep(bob),
    ownerStep,
  ]);
  const id = await recordedDraft(h, presence, template.id);
  const mail = outbox.length;

  await memberDecides(h, alice, id, "rejected");
  const ended = (await viewAs(h, presence, id, "owner", presence.workspace.walletId)).approval!;
  assert.equal(ended.state, "rejected");
  assert.deepEqual(ended.route?.steps.map((step) => step.state), ["rejected", "closed", "closed"]);
  const before = executes(h);
  await assert.rejects(memberDecides(h, bob, id, "approved"), /rejected at step 1/);
  await assert.rejects(ownerDecides(h, presence, id, "approve"), /rejected at step 1/);
  await assert.rejects(memberDecides(h, alice, id, "approved"), /already rejected/);
  await assert.rejects(send(h, presence, id), /rejected, so it can never be sent/);
  assert.equal(executes(h), before);
  assert.equal(await isTenantApprovalClear(database, id), false);
  assert.equal((await readTenantAgreement(database, id))!.authorityKeyId, null);
  assert.equal(await tokens(id), 0);
  assert.equal(await invitations(id), 0);
  assert.equal(outbox.length, mail);
});

test("a reviewer removed mid-route cannot decide, the route stays held, and its template makes no drafts", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [memberStep(alice), memberStep(bob)]);
  const id = await recordedDraft(h, presence, template.id);
  await memberDecides(h, alice, id, "approved");

  h.standIn.removeMember(presence.workspace.organizationId, bob.email);
  const before = executes(h);
  await assert.rejects(memberDecides(h, bob, id, "approved"), /no longer shows you as a member/);
  await assert.rejects(ownerDecides(h, presence, id, "approve"), /not on this agreement's approval route/);
  await assert.rejects(send(h, presence, id), /approver at step 2/);
  assert.equal(await isTenantApprovalClear(database, id), false);
  await assert.rejects(
    createTenantDraftFromTemplate(h.context, presence, template.id, {
      guests: people(2),
      title: "Fictional supply agreement",
    }),
    /no longer an accepted member/,
  );
  assert.equal(executes(h), before);
  assert.equal(await tokens(id), 0);
});

test("invalid routes are refused before anything is kept", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const count = async () =>
    (
      await database.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM dual_tenant_agreement_templates WHERE workspace_id = $1",
        [presence.workspace.id],
      )
    ).rows[0]!.count;
  const before = await count();
  const save = (input: Record<string, unknown>) =>
    saveTenantTemplate(h.context, presence, source.envelopeId, {
      name: "Fictional supply, invalid route",
      roleNames: ["Supplier", "Buyer"],
      ...input,
    });
  const five = Array.from({ length: 5 }, () => memberStep(alice));

  await assert.rejects(save({ approvalRoute: [ownerStep, memberStep(alice)] }), /only for a template whose agreements need approval/);
  await assert.rejects(
    save({ approvalRequired: true, approverWalletId: alice.walletId, approvalRoute: [ownerStep, memberStep(bob)] }),
    /either one approver or an approval route/,
  );
  for (const approvalRoute of [
    [memberStep(alice)],
    [ownerStep, ...five],
    [ownerStep, ownerStep],
    [memberStep(alice), memberStep(alice)],
    [ownerStep, { ...memberStep(alice), label: "x@example.test" }],
    [ownerStep, { kind: "member", walletId: "not a wallet" }],
    [ownerStep, { kind: "admin", walletId: alice.walletId }],
    "owner, alice",
  ]) {
    await assert.rejects(save({ approvalRequired: true, approvalRoute }), /2 to 5 approvers/);
  }
  await assert.rejects(
    save({ approvalRequired: true, approvalRoute: [ownerStep, { kind: "member", walletId: presence.workspace.walletId }] }),
    /not an accepted member/,
  );
  await assert.rejects(
    save({ approvalRequired: true, approvalRoute: [memberStep(alice), { kind: "member", walletId: `fictional${randomUUID().slice(0, 8)}` }] }),
    /not an accepted member/,
  );
  assert.equal(await count(), before);
});

test("an ambiguous step decision is only read back, holds every later step, and is never minted twice", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [memberStep(alice), memberStep(bob)]);

  // Lost before Dual processed it: pending for good, never executed again.
  const lost = await recordedDraft(h, presence, template.id);
  h.standIn.inject({ plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ }, "network");
  const before = executes(h);
  await memberDecides(h, alice, lost, "approved");
  assert.equal(executes(h), before + 1);
  const pending = (await viewAs(h, presence, lost, "member", alice.walletId)).approval!;
  assert.equal(pending.state, "pending");
  assert.equal(pending.canCheck, true);
  assert.equal((await viewAs(h, presence, lost, "member", bob.walletId)).approval?.canCheck, false);
  await memberDecides(h, alice, lost, "approved");
  await checkNamedApproval(h.context, await approverPresence(h.context, alice.token), lost);
  await runAgreementAction(h.context, presence, lost, { action: "check" }, { ipAddress: null, userAgent: null });
  await assert.rejects(memberDecides(h, bob, lost, "approved"), /still being confirmed on Dual/);
  // Bob reads back only his own (undecided) step: alice's stays as it was.
  await checkNamedApproval(h.context, await approverPresence(h.context, bob.token), lost);
  assert.equal((await steps(lost))[0]!.receipt, null);
  await assert.rejects(send(h, presence, lost), /still being confirmed/);
  assert.equal(executes(h), before + 1, "no execute is repeated");
  assert.equal(await tokens(lost), 0);

  // Processed, answer lost: reconciled by its nonce, exactly one mint, and bob goes on.
  const processed = await recordedDraft(h, presence, template.id);
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
    { afterProcessing: true },
  );
  await memberDecides(h, alice, processed, "approved");
  const [settled] = await steps(processed);
  assert.ok(settled!.receipt);
  const mints = h.standIn.requests.filter(
    (r) =>
      r.plane === "sandbox" &&
      r.method === "POST" &&
      r.path === "/ebus/execute" &&
      (r.body as { action?: { mint?: { template_id?: string } } })?.action?.mint
        ?.template_id === settled!.native_template_id,
  );
  assert.equal(mints.length, 1);
  await memberDecides(h, bob, processed, "approved");
  assert.equal((await send(h, presence, processed)).delivery, "sent");
});

test("copied, edited or out-of-order receipts open nothing, and Postgres computes the app's own commitments", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [memberStep(alice), memberStep(bob)]);
  const id = await recordedDraft(h, presence, template.id),
    other = await recordedDraft(h, presence, template.id),
    third = await recordedDraft(h, presence, template.id);
  await memberDecides(h, alice, id, "approved");
  await memberDecides(h, bob, id, "approved");
  assert.equal(await isTenantApprovalClear(database, id), true);

  // The same commitments computed by Postgres, from the frozen manifest.
  const recorded = (await readTenantAgreement(database, id))!;
  const route = await frozenRoute(id);
  const [aliceStep, bobStep] = await steps(id);
  const memberOf = (step: TenantApprovalRouteStep) => (step.kind === "member" ? step.memberId : "");
  const computed = (
    await database.query<{ route: string; member: string; owner: string }>(
      `SELECT ${approvalRouteSha256Sql("$1::text", "($2::jsonb -> 'approval' -> 'route')")} AS route,
              ${approvalAssignmentSha256Sql("$1::text || ':' || $3::text || ':' || $4::text")} AS member,
              ${approvalAssignmentSha256Sql("$1::text || ':owner:' || $5::text")} AS owner`,
      [
        recorded.businessRef,
        recorded.manifest.toString("utf8"),
        alice.walletId,
        memberOf(route[0]!),
        recorded.walletId,
      ],
    )
  ).rows[0]!;
  assert.equal(computed.route, approvalRouteSha256(recorded.businessRef, route));
  assert.equal(computed.route, aliceStep!.receipt!.snapshot.route_sha256);
  assert.equal(computed.member, aliceStep!.receipt!.snapshot.approver_assignment_sha256);
  assert.equal(
    computed.owner,
    sha256Hex(Buffer.from(`${recorded.businessRef}:owner:${recorded.walletId}`)),
  );

  // Copied onto another agreement, step for step: neither its gate nor Send opens.
  for (const step of [aliceStep!, bobStep!]) {
    await database.query(
      `UPDATE dual_tenant_approval_steps SET native_template_id = $3, decision = $4,
         intent = $5, receipt = $6, approver_address = $7
       WHERE envelope_id = $1 AND step = $2`,
      [other, step.step, step.native_template_id, step.decision, step.intent, step.receipt, step.approver_address],
    );
  }
  assert.equal(await isTenantApprovalClear(database, other), false);
  const mail = outbox.length;
  await assert.rejects(send(h, presence, other), /does not show step 1's approval/);
  assert.equal(await tokens(other), 0);
  assert.equal(outbox.length, mail);

  // Out of order: the database refuses step 2 deciding before step 1.
  await assert.rejects(
    database.query(
      `UPDATE dual_tenant_approval_steps SET decision = 'approved', intent = $2
       WHERE envelope_id = $1 AND step = 2`,
      [third, bobStep!.intent],
    ),
    /decides only after every earlier step/,
  );
  // A step beyond the route, a changed route, or a changed decision.
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_approval_steps (envelope_id, step, kind, native_template_name, created_at, updated_at)
       VALUES ($1, 3, 'owner', $2, 1, 1)`,
      [third, `signudoc-approval-${third}-step-3`],
    ),
    /only as its draft's route names it/,
  );
  await assert.rejects(
    database.query(
      "UPDATE dual_tenant_approvals SET approval_route = approval_route -> 0 WHERE envelope_id = $1",
      [third],
    ),
    /never change/,
  );
  await assert.rejects(
    database.query(
      "UPDATE dual_tenant_approval_steps SET decision = 'rejected' WHERE envelope_id = $1 AND step = 1",
      [id],
    ),
    /never change/,
  );
  await assert.rejects(
    database.query("DELETE FROM dual_tenant_approval_steps WHERE envelope_id = $1", [third]),
    /removed only with its draft/,
  );

  // Edited behind the guard (receipts swapped between steps): held at once.
  const client = await database.connect();
  try {
    await client.query("ALTER TABLE dual_tenant_approval_steps DISABLE TRIGGER dual_tenant_approval_steps_guard");
    await client.query(
      "UPDATE dual_tenant_approval_steps SET receipt = $2 WHERE envelope_id = $1 AND step = 1",
      [id, bobStep!.receipt],
    );
    assert.equal(await isTenantApprovalClear(database, id), false);
    await assert.rejects(send(h, presence, id), /step 1/);
    await client.query(
      "UPDATE dual_tenant_approval_steps SET receipt = $2 WHERE envelope_id = $1 AND step = 1",
      [id, aliceStep!.receipt],
    );
  } finally {
    await client.query("ALTER TABLE dual_tenant_approval_steps ENABLE TRIGGER dual_tenant_approval_steps_guard");
    client.release();
  }
  assert.equal(await isTenantApprovalClear(database, id), true);
  assert.equal((await send(h, presence, id)).delivery, "sent");
});

test("an earlier release cannot draft a route template as owner or single-member review, and a lost route never falls back", async () => {
  const h = harness(),
    { presence, source, token } = await setup(h);
  const alice = await teammate(h, token),
    bob = await teammate(h, token);
  const template = await routeTemplate(h, presence, source.envelopeId, [memberStep(alice), memberStep(bob)]);
  const now = h.context.now();

  // 722cd4c's own inserts for a template that needs approval: refused.
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_approvals
        (envelope_id, workspace_id, policy, template_id, template_sha256,
         native_template_name, created_at, updated_at)
       VALUES ($1, $2, 'owner-v1', $3, repeat('a', 64), $4, $5, $5)`,
      [source.envelopeId, presence.workspace.id, template.id, randomUUID(), now],
    ),
    /this template requires its approval route/,
  );
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_approvals
        (envelope_id, workspace_id, policy, template_id, template_sha256,
         native_template_name, created_at, updated_at,
         approver_wallet_id, approver_member_id, approver_label)
       VALUES ($1, $2, 'member-v1', $3, repeat('a', 64), $4, $5, $5, $6, 'member1', $7)`,
      [source.envelopeId, presence.workspace.id, template.id, randomUUID(), now, alice.walletId, alice.email],
    ),
    /this template requires its approval route/,
  );
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_template_approvers (template_id, workspace_id, wallet_id, member_id, label, created_at)
       VALUES ($1, $2, $3, 'member1', $4, $5)`,
      [template.id, presence.workspace.id, alice.walletId, alice.email, now],
    ),
    /keeps an approval route/,
  );
  await assert.rejects(
    database.query("UPDATE dual_tenant_template_approval_routes SET route = route WHERE template_id = $1", [template.id]),
    /never changes/,
  );
  await assert.rejects(
    database.query("DELETE FROM dual_tenant_template_approval_routes WHERE template_id = $1", [template.id]),
    /removed only with the template/,
  );

  // Batches stay out of approval templates.
  await assert.rejects(
    createBulkSendBatch(h.context, presence, {
      confirm: true,
      idempotencyKey: randomUUID(),
      templateId: template.id,
      expiresInDays: 7,
      rows: [1, 2].map((i) => ({ title: `Fictional row ${i}`, guests: people(2) })),
    }),
    /needs your approval for each agreement/,
  );

  // A route lost behind the guard: listed as unavailable, never as the owner's.
  const client = await database.connect();
  try {
    await client.query(
      "ALTER TABLE dual_tenant_template_approval_routes DISABLE TRIGGER dual_tenant_template_approval_routes_guard",
    );
    await client.query("DELETE FROM dual_tenant_template_approval_routes WHERE template_id = $1", [template.id]);
  } finally {
    await client.query(
      "ALTER TABLE dual_tenant_template_approval_routes ENABLE TRIGGER dual_tenant_template_approval_routes_guard",
    );
    client.release();
  }
  const listed = (await listTenantTemplates(database, presence.workspace.id)).find((t) => t.id === template.id);
  assert.equal(listed?.approvalUnavailable, true);
  assert.equal(listed?.approvalRoute, undefined);
  await assert.rejects(
    createTenantDraftFromTemplate(h.context, presence, template.id, {
      guests: people(2),
      title: "Fictional supply agreement",
    }),
    /can no longer be used/,
  );
});

for (const alreadySigned of [false, true])
  test(`a correction with ${alreadySigned ? "one" : "zero"} original signatures retains the deleted template's approval route and needs fresh decisions`, async () => {
    const h = harness();
    const { presence, source, token } = await setup(h, alreadySigned ? 2 : 1);
    const alice = await teammate(h, token);
    const template = await routeTemplate(h, presence, source.envelopeId, [
      ownerStep,
      memberStep(alice),
    ]);
    const original = await recordedDraft(h, presence, template.id);
    await ownerDecides(h, presence, original, "approve");
    await memberDecides(h, alice, original, "approved");
    await send(h, presence, original);
    if (alreadySigned) {
      const {
        sendSignerEmailCode,
        verifySignerCheck,
        recordSignerConsent,
        submitSigningForToken,
      } = await import("../signing.ts");
      const { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } =
        await import("../electronic-records-disclosure.ts");
      const invite = outbox.findLast(
        (message) => message.template === "signing_invitation",
      )!;
      const guestToken = decodeURIComponent(
        /\/sign\/([^\s"<]+)/.exec(invite.textBody)![1]!,
      );
      const passed = { database, verifiedMethods: ["email_code" as const] };
      await sendSignerEmailCode(guestToken, { database, emailService: email });
      const code = /^\d{6}$/m.exec(
        outbox.findLast(
          (message) => message.to === invite.to && message.template === "signing_code",
        )!.textBody,
      )![0];
      await verifySignerCheck(guestToken, { code, method: "email_code" }, { database });
      await recordSignerConsent(
        guestToken,
        { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
        passed,
      );
      const fields = await database.query(
        "select f.id,s.name from fields f join signers s on s.id=f.signer_id where s.envelope_id=$1 and s.sign_order=1",
        [original],
      );
      await submitSigningForToken(
        guestToken,
        {
          clientTimezoneOffsetMinutes: 0,
          fields: fields.rows.map((f) => ({
            fieldId: f.id,
            inputMethod: "typed",
            type: "signature",
            value: f.name,
          })),
        },
        { ...passed, emailService: email, storageService: storage },
      );
      const { advanceTenantAgreement } = await import("./worker.ts");
      await advanceTenantAgreement(h.context, original);
    }
    const oldSteps = await steps(original);
    const { deleteTenantTemplate } = await import("./templates.ts");
    await deleteTenantTemplate(h.context, presence, template.id);
    const mail = outbox.length;
    await runAgreementAction(
      h.context,
      presence,
      original,
      {
        action: "correct",
        position: 2,
        email: "corrected@example.test",
        confirm: true,
      },
      { ipAddress: null, userAgent: null },
    );
    const relation = (
      await viewAs(h, presence, original, "owner", presence.workspace.walletId)
    ).correction;
    const child = relation!.replacement!.envelopeId;
    assert.deepEqual(
      (await steps(child)).map((s) => [s.kind, s.decision, s.receipt]),
      [
        ["owner", null, null],
        ["member", null, null],
      ],
    );
    assert.equal(await invitations(child), 0);
    await recordAgreement(h.context, presence, child);
    await assert.rejects(send(h, presence, child), /needs your approval at step 1/);
    await ownerDecides(h, presence, child, "approve");
    await assert.rejects(send(h, presence, child), /approver at step 2/);
    await memberDecides(h, alice, child, "approved");
    const newSteps = await steps(child);
    assert.notEqual(newSteps[0]!.receipt!.objectId, oldSteps[0]!.receipt!.objectId);
    assert.notEqual(newSteps[1]!.receipt!.actionId, oldSteps[1]!.receipt!.actionId);
    assert.equal(outbox.length, mail);
    assert.equal((await send(h, presence, child)).delivery, "sent");
  });
