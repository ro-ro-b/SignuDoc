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
import { joinWithInvitation } from "../dual-workspace/members.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { inviteTeammate } from "../dual-workspace/team.ts";

import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";

import { tenantContextFrom, type TenantContext } from "./context.ts";

import { createTenantDraft } from "./draft.ts";

import type { TenantRouting } from "./protocol.ts";
import { recordAgreement } from "./record.ts";
import { sendAgreement } from "./send.ts";
import { readTenantAgreement } from "./store.ts";
import { readObjectHistory } from "./ledger.ts";
import { approverPresence } from "./approvers.ts";
import {
  checkReminderWithoutDelivery,
  delegationView,
  exerciseDelegation,
  manageDelegation,
} from "./delegation.ts";

const SECRET = "delegation-dbtest-secret-0123456789012345";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const envelopes: string[] = [];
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

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-delegation-"));
  Object.assign(process.env, {
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_SECRET: SECRET,
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query("delete from envelopes where id=any($1::text[])", [
    envelopes,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

type FetchWrap = (
  fetch: typeof globalThis.fetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

function harness(wrap?: FetchWrap, network: "sandbox" | "mainnet" = "sandbox") {
  const clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock, network });
  const fetch: typeof globalThis.fetch = wrap
    ? (input, init) => wrap(standIn.fetch, input, init)
    : standIn.fetch;
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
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
    transport: { bases: standIn.bases, fetch, sleep: noWait },
  };
  const tenant = (): TenantContext =>
    tenantContextFrom(workspace.config, {
      database,
      email: () => emailService,
      now: () => clock,
      settleDelaysMs: [0, 0, 0],
      sleep: noWait,
      storage: () => storageService,
      transport: { bases: standIn.bases, fetch, sleep: noWait },
      workspace,
    });
  return { standIn, tenant, workspace };
}
type Harness = ReturnType<typeof harness>;
type Party = { email: string; fields: string[]; name: string };

async function owner(h: Harness, label: string) {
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
  if (h.standIn.bases.network === "mainnet") {
    // In-memory fixture balance only; no faucet or external request.
    h.standIn.spend(
      created.view.organization.id,
      "-100000000000000000000",
      "mainnet",
    );
  } else
    await claimFaucet(h.workspace, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId: created.view.organization.id,
    });
  return { presence: await senderPresence(h.tenant(), token), token };
}

/** A recorded, sent record version 2 agreement of `count` fictional guests. */
async function sent(
  h: Harness,
  presence: SenderPresence,
  count: number,
  version: 1 | 2 = 2,
  routing: TenantRouting = "ordered",
) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf
    .addPage([612, 792])
    .drawText("A fictional, non-binding agreement.", { font, x: 72, y: 720 });
  const guests = ["Ada Alder", "Ben Birch", "Cy Cedar"]
    .slice(0, count)
    .map((name) => ({
      email: `${name.split(" ")[0]!.toLowerCase()}+${randomUUID().slice(0, 8)}@example.test`,
      name,
    }));
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "agreement.pdf",
    guests,
    pdf: await pdf.save(),
    recordVersion: version,
    routing,
    title: "Fictional supply agreement",
  });
  envelopes.push(envelopeId);
  const fields = await database.query<{ email: string; id: string }>(
    `select s.email, f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );
  if (h.standIn.bases.network === "mainnet") {
    const { readMainnetAgreementReview } = await import("./mainnet-review.ts");
    const names = [
      "SIGNUDOC_MAINNET_DELIVERY",
      "EMAIL_DRIVER",
      "RESEND_API_KEY",
      "RESEND_FROM_EMAIL",
    ];
    const before = names.map((name) => process.env[name]);
    Object.assign(process.env, {
      SIGNUDOC_MAINNET_DELIVERY: "on",
      EMAIL_DRIVER: "resend",
      RESEND_API_KEY: "fixture-not-a-live-key",
      RESEND_FROM_EMAIL: "sender@example.test",
    });
    try {
      const review = await readMainnetAgreementReview(
        h.tenant(),
        presence,
        envelopeId,
      );
      await recordAgreement(h.tenant(), presence, envelopeId, review.digest);
    } finally {
      names.forEach((name, index) => {
        if (before[index] === undefined) delete process.env[name];
        else process.env[name] = before[index];
      });
    }
  } else await recordAgreement(h.tenant(), presence, envelopeId);
  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  const parties = guests.map((g): Party => ({
    ...g,
    fields: fields.rows
      .filter((row) => row.email === g.email)
      .map((row) => row.id),
  }));
  return { envelopeId, parties };
}

async function teammate(h: Harness, token: string) {
  const email = "delegate+" + randomUUID() + "@example.test";
  await inviteTeammate(h.workspace, token, { consent: true, email });
  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(email, "invite"),
  });
  return approverPresence(h.tenant(), joined.session!.token);
}
const actions = (h: Harness) =>
  h.standIn.count(h.standIn.bases.network, "POST", /^\/ebus\/execute$/);

test("one named member reminds only one current guest; native revoke, replay and history", async () => {
  const h = harness(),
    { presence, token } = await owner(h, "scope");
  const member = await teammate(h, token),
    stranger = await teammate(h, token);
  const { envelopeId, parties } = await sent(h, presence, 2);
  const a = (await readTenantAgreement(database, envelopeId))!;
  const history = await readObjectHistory(h.tenant(), a.objectId!);
  const grantId = randomUUID(),
    input = {
      action: "grant",
      confirm: true,
      grantId,
      walletId: member.session.row.walletId,
      position: 1,
    };
  const remind = { action: "remind", confirm: true, grantId };
  const original = outbox.findLast(
    (m) => m.to === parties[0]!.email && m.template === "signing_invitation",
  )!;
  const before = actions(h);
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, remind),
    /no authority/,
  );
  await assert.rejects(
    manageDelegation(h.tenant(), presence, envelopeId, {
      ...input,
      position: 2,
    }),
    /no current delivered/,
  );
  await manageDelegation(h.tenant(), presence, envelopeId, input);
  await manageDelegation(h.tenant(), presence, envelopeId, input);
  assert.equal(actions(h), before + 1);
  const reminderState = async () => ({
    messages: outbox.length,
    nativeWrites: h.standIn.requests.filter(
      (r) => r.plane === "sandbox" && r.method !== "GET",
    ).length,
    journal: (
      await database.query(
        `select to_jsonb(g) as grant, s.last_nudged_at,
              (select jsonb_agg(to_jsonb(a) order by a.kind)
                 from dual_tenant_reminder_actions a where a.grant_id=g.id) as events
         from dual_tenant_reminder_grants g join signers s on s.id=g.signer_id
        where g.id=$1`,
        [grantId],
      )
    ).rows,
  });
  const activeState = await reminderState();
  await checkReminderWithoutDelivery(h.tenant(), member, envelopeId, remind);
  assert.deepEqual(await reminderState(), activeState);
  await assert.rejects(
    exerciseDelegation(h.tenant(), stranger, envelopeId, remind),
    /no authority/,
  );
  const another = await owner(h, "outsider");
  await assert.rejects(
    manageDelegation(h.tenant(), another.presence, envelopeId, input),
    /No such/,
  );
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, {
      ...remind,
      position: 2,
    }),
    /Confirm this one reminder/,
  );
  const outcomes = await Promise.allSettled(
    [1, 2].map(() =>
      exerciseDelegation(h.tenant(), member, envelopeId, remind),
    ),
  );
  assert.equal(
    outcomes.filter((x) => x.status === "fulfilled").length,
    1,
    JSON.stringify(
      outcomes.map((x) => (x.status === "rejected" ? String(x.reason) : "ok")),
    ),
  );
  const reminders = outbox.filter(
    (m) => m.template === "manual_nudge" && m.to === parties[0]!.email,
  );
  assert.equal(reminders.length, 1);
  assert.equal(
    reminders[0]?.textBody.match(/\/sign\/[^\s]+/)?.[0],
    original.textBody.match(/\/sign\/[^\s]+/)?.[0],
  );
  const view = (await delegationView(h.tenant(), member, envelopeId)).grant!;
  assert.equal(view.delivery, "sent");
  assert.ok(view.exercise?.actionId);
  assert.ok(view.receipt?.objectId);
  assert.notEqual(view.exercise.objectId, view.receipt.objectId);
  const revoke = { action: "revoke", confirm: true, grantId };
  await manageDelegation(h.tenant(), presence, envelopeId, revoke);
  await manageDelegation(h.tenant(), presence, envelopeId, revoke);
  const revoked = (await delegationView(h.tenant(), member, envelopeId)).grant!;
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revocation?.objectId, view.receipt.objectId);
  assert.notEqual(revoked.revocation?.actionId, view.receipt.actionId);
  const revokedState = await reminderState();
  const refusal = {
    code: "forbidden",
    status: 403,
    message: "This account has no authority for that reminder.",
  };
  await assert.rejects(
    checkReminderWithoutDelivery(h.tenant(), member, envelopeId, remind),
    refusal,
  );
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, remind),
    refusal,
  );
  assert.deepEqual(await reminderState(), revokedState);
  await assert.rejects(
    manageDelegation(h.tenant(), presence, envelopeId, input),
    /already used/,
  );
  assert.equal(actions(h), before + 3);
  assert.deepEqual(await readObjectHistory(h.tenant(), a.objectId!), history);
});

test("native read outage and lost provider reply cannot duplicate a reminder", async () => {
  let blockReads = false;
  const h = harness(async (fetch, input, init) => {
    if (blockReads && String(input).includes("/public/objects/"))
      return new Response("unavailable", { status: 503 });
    return fetch(input, init);
  });
  const { presence, token } = await owner(h, "scope-held"),
    member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const remind = { action: "remind", confirm: true, grantId };
  const before = actions(h);
  let calls = 0;
  const c = {
    ...h.tenant(),
    email: () => ({
      ...emailService,
      send: async () => {
        calls++;
        throw new Error("simulated lost mail response");
      },
    }),
  };
  blockReads = true;
  await assert.rejects(exerciseDelegation(c, member, envelopeId, remind));
  assert.equal(calls, 0);
  assert.equal(actions(h), before);
  blockReads = false;
  await assert.rejects(
    exerciseDelegation(c, member, envelopeId, remind),
    /delivery is unconfirmed/,
  );
  await assert.rejects(
    exerciseDelegation(c, member, envelopeId, remind),
    /Delivery is unconfirmed/,
  );
  assert.equal(calls, 1);
  assert.equal(actions(h), before + 1);
  assert.equal(
    (await delegationView(c, member, envelopeId)).grant?.delivery,
    "unknown",
  );
});

test("revocation wins before exercise, and a different agreement cannot reuse the grant", async () => {
  const h = harness(),
    { presence, token } = await owner(h, "scope-revoke"),
    member = await teammate(h, token);
  const first = await sent(h, presence, 1),
    second = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, first.envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const remind = { action: "remind", confirm: true, grantId };
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, second.envelopeId, remind),
    /no authority/,
  );
  await manageDelegation(h.tenant(), presence, first.envelopeId, {
    action: "revoke",
    confirm: true,
    grantId,
  });
  const before = actions(h);
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, first.envelopeId, remind),
    /no authority/,
  );
  assert.equal(actions(h), before);
});

test("expiry and removal of the named member stop exercise before either Dual or mail dispatch", async () => {
  const h = harness(),
    { presence, token } = await owner(h, "scope-expiry"),
    member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const remind = { action: "remind", confirm: true, grantId },
    before = actions(h);
  const grant = (await delegationView(h.tenant(), member, envelopeId)).grant!;
  const expired = { ...h.tenant(), now: () => grant.expiresAt * 1000 };
  assert.equal(
    (await delegationView(expired, member, envelopeId)).grant?.status,
    "expired",
  );
  await assert.rejects(
    exerciseDelegation(expired, member, envelopeId, remind),
    /expired/,
  );
  h.standIn.removeMember(presence.workspace.organizationId, grant.member);
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, remind),
  );
  assert.equal(actions(h), before);
});

test("a revoke committed during an unresolved native response stops the member immediately and reconciles once", async () => {
  let hideActions = false,
    loseNext = false;
  const h = harness(async (fetch, input, init) => {
    const url = String(input);
    if (hideActions && url.includes("/public/action-logs"))
      return new Response("unavailable", { status: 503 });
    const response = await fetch(input, init);
    if (loseNext && url.endsWith("/ebus/execute")) {
      loseNext = false;
      hideActions = true;
      throw new Error("simulated lost response");
    }
    return response;
  });
  const { presence, token } = await owner(h, "scope-reconcile"),
    member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const revoke = { action: "revoke", confirm: true, grantId },
    before = actions(h);
  loseNext = true;
  await assert.rejects(
    manageDelegation(h.tenant(), presence, envelopeId, revoke),
  );
  assert.equal(
    (await delegationView(h.tenant(), member, envelopeId)).grant?.status,
    "revoking",
  );
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, {
      action: "remind",
      confirm: true,
      grantId,
    }),
    /no authority/,
  );
  hideActions = false;
  await manageDelegation(h.tenant(), presence, envelopeId, revoke);
  assert.equal(
    (await delegationView(h.tenant(), member, envelopeId)).grant?.status,
    "revoked",
  );
  assert.equal(actions(h), before + 1);
});

test("revocation cannot overtake an already committed mail handoff", async () => {
  const h = harness(),
    { presence, token } = await owner(h, "scope-race"),
    member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const handoff = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const c = {
    ...h.tenant(),
    email: () => ({
      ...emailService,
      send: async (m: TransactionalEmailMessage) => {
        handoff.resolve();
        await release.promise;
        return emailService.send(m);
      },
    }),
  };
  const sending = exerciseDelegation(c, member, envelopeId, {
    action: "remind",
    confirm: true,
    grantId,
  });
  await handoff.promise;
  const revoke = { action: "revoke", confirm: true, grantId };
  try {
    await assert.rejects(
      manageDelegation(h.tenant(), presence, envelopeId, revoke),
      /in progress/,
    );
  } finally {
    release.resolve();
  }
  await sending;
  await manageDelegation(h.tenant(), presence, envelopeId, revoke);
  const view = (await delegationView(h.tenant(), member, envelopeId)).grant!;
  assert.equal(view.delivery, "sent");
  assert.equal(view.status, "revoked");
});

test("changed invitation and native grant readback both refuse exercise before any dispatch", async () => {
  let changedObject: string | null = null;
  const h = harness(async (fetch, input, init) => {
    const response = await fetch(input, init);
    if (
      !changedObject ||
      !new URL(String(input)).pathname.endsWith(
        "/public/objects/" + changedObject,
      )
    )
      return response;
    const object = (await response.json()) as Record<string, unknown>;
    return Response.json({ ...object, state_hash: "0x" + "a".repeat(64) });
  });
  const { presence, token } = await owner(h, "scope-exact"),
    member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 1),
    grantId = randomUUID();
  await manageDelegation(h.tenant(), presence, envelopeId, {
    action: "grant",
    confirm: true,
    grantId,
    walletId: member.session.row.walletId,
    position: 1,
  });
  const grant = (await delegationView(h.tenant(), member, envelopeId)).grant!;
  const remind = { action: "remind", confirm: true, grantId },
    before = actions(h),
    mailCount = outbox.length;
  changedObject = grant.receipt!.objectId;
  assert.equal(
    (await delegationView(h.tenant(), member, envelopeId)).grant?.status,
    "unavailable",
  );
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, remind),
  );
  changedObject = null;
  await database.query(
    "update signers set signing_token_expires_at=1 where envelope_id=$1",
    [envelopeId],
  );
  await assert.rejects(
    exerciseDelegation(h.tenant(), member, envelopeId, remind),
    /active invitation/,
  );
  assert.equal(actions(h), before);
  assert.equal(outbox.length, mailCount);
});

import { manageReminderTimer, timedReminderView } from "./timed-reminders.ts";
import {
  lookupTimerDelivery,
  runReminderTimers,
} from "./reminder-timer-worker.ts";

async function prepareTimer(h: Harness, label: string) {
  const { presence } = await owner(h, label),
    { envelopeId, parties } = await sent(h, presence, 2);
  const ctx = h.tenant(),
    start = ctx.now();
  let elapsed = 0;
  const c = { ...ctx, now: () => start + elapsed };
  const see = () =>
    timedReminderView(
      c,
      { workspace: presence.workspace, role: "owner" },
      envelopeId,
    );
  const option = (await see()).targets[0]!;
  assert.equal(option.email, parties[0]!.email);
  const input = {
    action: "schedule",
    id: randomUUID(),
    confirm: true,
    position: option.position,
    review: option.review,
    dueAt: Math.floor(start / 1000) + 10,
    expiresAt: Math.floor(start / 1000) + 500,
  };
  const manage = (body: Record<string, unknown>) =>
    manageReminderTimer(c, presence, envelopeId, body);
  const revoke = () =>
    manage({ action: "revoke", id: input.id, confirm: true });
  return {
    c,
    presence,
    see,
    input,
    manage,
    revoke,
    envelopeId,
    parties,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
}
test("owner schedules one verified guest turn; due worker reuses the issued link, records zero native writes and one acknowledged handoff", async (t) => {
  const h = harness(),
    f = await prepareTimer(h, "timer-single"),
    before = actions(h);
  await assert.rejects(f.manage({ ...f.input, position: 2 }));
  await assert.rejects(f.manage({ ...f.input, review: "0".repeat(64) }));
  await assert.rejects(f.manage({ ...f.input, expiresAt: f.input.dueAt }));
  await f.manage(f.input);
  await f.manage(f.input);
  const auth = (await f.see()).timers[0]!;
  assert.equal(auth.state, "scheduled");
  assert.ok(auth.grant);
  assert.equal(actions(h), before + 1);
  await runReminderTimers(f.c);
  assert.equal((await f.see()).timers[0]?.execution, null);
  f.advance(15_000);
  await Promise.all([runReminderTimers(f.c), runReminderTimers(f.c)]);
  const timer = (await f.see()).timers[0]!;
  assert.equal(timer.state, "sent");
  assert.ok(timer.messageId);
  assert.equal(timer.execution?.nativeWrites, 0);
  assert.equal(timer.execution?.policy.actionId, auth.grant.actionId);
  assert.equal(actions(h), before + 1);
  const messages = outbox.filter((m) => m.to === f.parties[0]!.email),
    invite = messages.find((m) => m.template === "signing_invitation")!;
  const reminders = messages.filter((m) => m.template === "automatic_reminder");
  assert.equal(reminders.length, 1);
  assert.equal(
    reminders[0]?.textBody.match(/\/sign\/[^\s]+/)?.[0],
    invite.textBody.match(/\/sign\/[^\s]+/)?.[0],
  );
  const audit = await database.query(
    "select count(*)::int as n from audit_events where envelope_id=$1 and metadata->>'operationId'=$2",
    [f.envelopeId, f.input.id],
  );
  assert.equal(audit.rows[0].n, 1);
  await f.revoke();
  await f.revoke();
  await runReminderTimers(f.c);
  assert.equal(actions(h), before + 2);
  const revoked = (await f.see()).timers[0]!;
  assert.equal(revoked.revocation?.objectId, auth.grant.objectId);
  assert.equal(revoked.state, "sent");
  assert.equal(revoked.revoked, true);
  assert.equal((await f.see()).targets.length, 0);
  t.diagnostic(
    JSON.stringify({
      timer: timer.id,
      execution: timer.execution,
      message: timer.messageId,
      revocation: revoked.revocation,
    }),
  );
});
test("unavailable native proof, a rotated invitation, expiry, and native revocation prevent timer delivery", async () => {
  let offline = false;
  const h = harness(async (fetch, input, init) =>
    offline && String(input).includes("/public/objects/")
      ? new Response("", { status: 503 })
      : fetch(input, init),
  );
  const f = await prepareTimer(h, "timer-hold");
  await f.manage(f.input);
  f.advance(15_000);
  offline = true;
  await runReminderTimers(f.c);
  const held = await f.see();
  assert.equal(held.timers[0]?.state, "scheduled");
  assert.match(held.timers[0]!.reason!, /proof/);
  offline = false;
  await database.query(
    "update signers set signing_token_hash=null where envelope_id=$1 and sign_order=1",
    [f.envelopeId],
  );
  f.advance(61_000);
  await runReminderTimers(f.c);
  assert.equal((await f.see()).timers[0]?.state, "stopped");
  const e = await prepareTimer(h, "timer-expired");
  await e.manage(e.input);
  e.advance(501_000);
  await runReminderTimers(e.c);
  assert.equal((await e.see()).timers[0]?.state, "expired");
  const r = await prepareTimer(h, "timer-revoked");
  await r.manage(r.input);
  await r.revoke();
  r.advance(15_000);
  await runReminderTimers(r.c);
  assert.ok((await r.see()).timers[0]?.revocation);
  assert.equal((await r.see()).timers[0]?.execution, null);
  for (const x of [r, e, f])
    assert.ok(
      !outbox.some(
        (m) =>
          m.to === x.parties[0]!.email && m.template === "automatic_reminder",
      ),
    );
});
test("an ambiguous timer handoff uses only the original provider label, recipient and subject for recovery", async () => {
  const h = harness(),
    f = await prepareTimer(h, "timer-reconcile");
  await f.manage(f.input);
  let attempts = 0,
    lookups = 0;
  let expected:
    { label: string; recipient: string; subject: string } | undefined;
  const service: EmailService = {
    sendBatch: async () => [],
    async send(message, options) {
      attempts++;
      expected = {
        label: options!.completionLabel!,
        recipient: message.to,
        subject: message.subject,
      };
      throw Error("Lost after provider receipt");
    },
    completionLookup: {
      source: "fixture_inbox_a",
      async find(input) {
        lookups++;
        assert.deepEqual(input, expected);
        return lookups >= 4 ? "timer-provider-exact" : null;
      },
    },
  };
  const c = { ...f.c, email: () => service };
  f.advance(15_000);
  await runReminderTimers(c);
  let timer = (await f.see()).timers[0]!;
  assert.equal(timer.state, "leased");
  assert.equal(timer.messageId, null);
  await f.revoke();
  f.advance(61_000);
  await runReminderTimers({
    ...c,
    email: () => ({
      ...service,
      completionLookup: {
        ...service.completionLookup!,
        source: "fixture_inbox_b",
      },
    }),
  });
  assert.equal(lookups, 0);
  for (let i = 0; i < 4; i++) {
    f.advance(61_000);
    await runReminderTimers(c);
  }
  assert.equal(lookups, 3);
  const lookup = { action: "lookup", id: f.input.id, confirm: true };
  await lookupTimerDelivery(c, f.presence, f.envelopeId, lookup);
  await lookupTimerDelivery(c, f.presence, f.envelopeId, lookup);
  timer = (await f.see()).timers[0]!;
  assert.equal(timer.state, "sent");
  assert.equal(timer.messageId, "timer-provider-exact");
  assert.equal(attempts, 1);
  assert.equal(lookups, 4);
  assert.equal(timer.revoked, true);
});
test("timer dispatch waits for a lost native grant, refuses mismatched native history and a closed agreement", async () => {
  let lose = false,
    hide = false,
    alter: string | null = null;
  const h = harness(async (fetch, input, init) => {
    const url = new URL(String(input));
    if (hide && url.pathname.includes("/public/action-logs"))
      return new Response("", { status: 503 });
    const response = await fetch(input, init);
    if (lose && url.pathname.endsWith("/ebus/execute")) {
      lose = false;
      hide = true;
      throw Error("Lost mint response");
    }
    if (alter && url.pathname.endsWith("/public/objects/" + alter))
      return Response.json({
        ...(await response.json()),
        state_hash: "0x" + "f".repeat(64),
      });
    return response;
  });
  const f = await prepareTimer(h, "timer-pending"),
    before = actions(h);
  lose = true;
  await assert.rejects(f.manage(f.input));
  f.advance(15_000);
  await runReminderTimers(f.c);
  assert.equal((await f.see()).timers[0]?.state, "confirming");
  hide = false;
  await f.manage({ action: "check", id: f.input.id, confirm: true });
  assert.equal(actions(h), before + 1);
  alter = (await f.see()).timers[0]!.grant!.objectId;
  await runReminderTimers(f.c);
  assert.equal((await f.see()).timers[0]?.execution, null);
  alter = null;
  await database.query("update envelopes set status='declined' where id=$1", [
    f.envelopeId,
  ]);
  f.advance(61_000);
  await runReminderTimers(f.c);
  assert.equal((await f.see()).timers[0]?.state, "stopped");
  assert.equal(actions(h), before + 1);
  assert.ok(
    !outbox.some(
      (m) =>
        m.to === f.parties[0]!.email && m.template === "automatic_reminder",
    ),
  );
});
test("timed authorization expires during provider preparation and revocation is ordered against handoff", async () => {
  const h = harness(),
    f = await prepareTimer(h, "timer-cutoff");
  await f.manage(f.input);
  f.advance(15_000);
  const c = {
    ...f.c,
    email: () => ({
      ...emailService,
      async send(
        message: TransactionalEmailMessage,
        options?: import("../services/email.ts").EmailSendOptions,
      ) {
        f.advance(500_000);
        options!.beforeSubmit!();
        return emailService.send(message);
      },
    }),
  };
  await runReminderTimers(c);
  assert.equal((await f.see()).timers[0]?.state, "expired");
  assert.ok(
    !outbox.some(
      (m) =>
        m.to === f.parties[0]!.email && m.template === "automatic_reminder",
    ),
  );
  const r = await prepareTimer(h, "timer-order");
  await r.manage(r.input);
  r.advance(15_000);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const send = runReminderTimers({
    ...r.c,
    email: () => ({
      ...emailService,
      async send(message: TransactionalEmailMessage) {
        entered.resolve();
        await release.promise;
        return emailService.send(message);
      },
    }),
  });
  await entered.promise;
  try {
    await assert.rejects(r.revoke(), /in progress/);
    assert.equal((await r.see()).timers[0]?.state, "leased");
  } finally {
    release.resolve();
  }
  await send;
  await r.revoke();
  const timer = (await r.see()).timers[0]!;
  assert.equal(timer.state, "sent");
  assert.ok(timer.revocation);
  assert.equal(
    outbox.filter(
      (m) =>
        m.to === r.parties[0]!.email && m.template === "automatic_reminder",
    ).length,
    1,
  );
});

// These tests route every request through DualStandIn. Setting the network
// label exercises Mainnet consent and transport policy without live access.
const asMainnet = (c: TenantContext): TenantContext => ({
  ...c,
  transport: {
    ...c.transport,
    bases: { ...c.transport.bases, network: "mainnet" },
  },
});

test("Mainnet delegation reviews exact intent, survives a restart and lost mint response, and cannot replay its native stages", async () => {
  let loseResponse = false;
  const h = harness(async (fetch, input, init) => {
    const response = await fetch(input, init);
    if (
      loseResponse &&
      init?.method === "POST" &&
      new URL(String(input)).pathname === "/ebus/execute"
    ) {
      loseResponse = false;
      throw new Error("Response lost after stand-in accepted the action");
    }
    return response;
  }, "mainnet");
  const { presence, token } = await owner(h, "mainnet-grant");
  const member = await teammate(h, token);
  const { envelopeId } = await sent(h, presence, 2);
  const input = {
    action: "grant",
    confirm: true,
    grantId: randomUUID(),
    walletId: member.session.row.walletId,
    position: 1,
  };
  const c = () => asMainnet(h.tenant());
  const before = actions(h);
  const review = await manageDelegation(c(), presence, envelopeId, input);
  assert.ok(review?.mainnetReview.digest);
  assert.equal(actions(h), before, "review creates no native object");
  await assert.rejects(
    manageDelegation(c(), presence, envelopeId, {
      ...input,
      mainnetReviewSha256: "0".repeat(64),
    }),
    /changed/,
  );
  await assert.rejects(
    exerciseDelegation(c(), member, envelopeId, {
      action: "remind",
      confirm: true,
      grantId: input.grantId,
    }),
  );
  assert.equal(actions(h), before);
  loseResponse = true;
  await manageDelegation(c(), presence, envelopeId, {
    ...input,
    mainnetReviewSha256: review.mainnetReview.digest,
  });
  assert.equal(actions(h), before + 1);
  await manageDelegation(c(), presence, envelopeId, input);
  assert.equal(
    actions(h),
    before + 1,
    "fresh context reconciles the original native journal",
  );
  await exerciseDelegation(c(), member, envelopeId, {
    action: "remind",
    confirm: true,
    grantId: input.grantId,
  });
  assert.equal(actions(h), before + 2);
  await assert.rejects(
    exerciseDelegation(c(), member, envelopeId, {
      action: "remind",
      confirm: true,
      grantId: input.grantId,
    }),
    /already sent/,
  );
  const claims = await database.query(
    "select operation,consumed_native_actions,dispatched_stages from signudoc_mainnet_worker_operation_grants where target_id=$1 order by operation",
    [input.grantId],
  );
  assert.equal(claims.rows.length, 2);
  for (const row of claims.rows) {
    assert.equal(row.consumed_native_actions, 2);
    assert.deepEqual(row.dispatched_stages, ["template", "execute"]);
  }
  const revoke = { action: "revoke", confirm: true, grantId: input.grantId };
  const revokeReview = await manageDelegation(
    c(),
    presence,
    envelopeId,
    revoke,
  );
  assert.ok(revokeReview?.mainnetReview);
  assert.equal(actions(h), before + 2);
  await manageDelegation(c(), presence, envelopeId, {
    ...revoke,
    mainnetReviewSha256: revokeReview.mainnetReview.digest,
  });
  await manageDelegation(c(), presence, envelopeId, revoke);
  assert.equal(actions(h), before + 3);
  const { reminderNativeAuthority } =
    await import("./reminder-fee-authority.ts");
  const savedScope = (
    await database.query(
      "select scope from dual_tenant_reminder_grants where id=$1",
      [input.grantId],
    )
  ).rows[0].scope;
  const staleAuthority = await reminderNativeAuthority(
    c(),
    presence,
    savedScope,
    "grant",
  );
  await assert.rejects(staleAuthority.reserve("execute"), /already reserved/);
  await assert.rejects(
    reminderNativeAuthority(
      c(),
      presence,
      { ...savedScope, recipient_sha256: "0".repeat(64) },
      "grant",
    ),
    /review and authorize/,
  );
  assert.equal(actions(h), before + 3);
  assert.equal(
    (await delegationView(c(), member, envelopeId)).grant?.status,
    "revoked",
  );
});

test("Mainnet owner revocation stops the member before additional fee consent or native revocation", async () => {
  const h = harness(undefined, "mainnet"),
    { presence, token } = await owner(h, "mainnet-stop");
  const member = await teammate(h, token),
    { envelopeId } = await sent(h, presence, 2);
  const c = asMainnet(h.tenant());
  const input = {
    action: "grant",
    confirm: true,
    grantId: randomUUID(),
    walletId: member.session.row.walletId,
    position: 1,
  };
  const review = await manageDelegation(c, presence, envelopeId, input);
  await manageDelegation(c, presence, envelopeId, {
    ...input,
    mainnetReviewSha256: review!.mainnetReview.digest,
  });
  const before = actions(h),
    mailBefore = outbox.length;
  await manageDelegation(c, presence, envelopeId, {
    action: "revoke",
    confirm: true,
    grantId: input.grantId,
  });
  await assert.rejects(
    exerciseDelegation(asMainnet(h.tenant()), member, envelopeId, {
      action: "remind",
      confirm: true,
      grantId: input.grantId,
    }),
    /no authority/,
  );
  assert.equal(actions(h), before);
  assert.equal(outbox.length, mailBefore);
  const saved = await database.query(
    "select revoked_at from signudoc_mainnet_worker_operation_grants where target_id=$1 and operation like '%:exercise'",
    [input.grantId],
  );
  assert.ok(saved.rows[0]?.revoked_at);
});

test("Mainnet scheduled reminder resumes from durable consent, sends once, and keeps a zero-native-write worker receipt", async () => {
  const h = harness(undefined, "mainnet"),
    f = await prepareTimer(h, "mainnet-timer");
  const c = () => asMainnet(f.c);
  const before = actions(h),
    mailBefore = outbox.length;
  const review = await manageReminderTimer(
    c(),
    f.presence,
    f.envelopeId,
    f.input,
  );
  assert.ok(review?.mainnetReview.digest);
  assert.equal(actions(h), before);
  await assert.rejects(
    manageReminderTimer(c(), f.presence, f.envelopeId, {
      ...f.input,
      mainnetReviewSha256: "0".repeat(64),
    }),
    /changed/,
  );
  await runReminderTimers(c());
  assert.equal(outbox.length, mailBefore);
  await manageReminderTimer(c(), f.presence, f.envelopeId, {
    ...f.input,
    mainnetReviewSha256: review.mainnetReview.digest,
  });
  assert.equal(actions(h), before + 1);
  f.advance(10_000);
  await Promise.all([runReminderTimers(c()), runReminderTimers(c())]);
  const timer = (await f.see()).timers[0]!;
  assert.equal(timer.state, "sent");
  assert.equal(timer.execution?.nativeWrites, 0);
  assert.equal(actions(h), before + 1);
  assert.equal(outbox.length, mailBefore + 1);
  f.advance(60_000);
  await runReminderTimers(c());
  assert.equal(outbox.length, mailBefore + 1);
  const revoke = { action: "revoke", confirm: true, id: f.input.id };
  const revokeReview = await manageReminderTimer(
    c(),
    f.presence,
    f.envelopeId,
    revoke,
  );
  assert.ok(revokeReview?.mainnetReview);
  assert.equal(actions(h), before + 1);
  await manageReminderTimer(c(), f.presence, f.envelopeId, {
    ...revoke,
    mainnetReviewSha256: revokeReview.mainnetReview.digest,
  });
  assert.ok((await f.see()).timers[0]?.revocation);
  assert.equal(actions(h), before + 2);
});

test("Mainnet timer worker rejects removed consent after restart without handing off mail", async () => {
  const h = harness(undefined, "mainnet"),
    f = await prepareTimer(h, "mainnet-denied-timer");
  const c = asMainnet(f.c);
  const review = await manageReminderTimer(
    c,
    f.presence,
    f.envelopeId,
    f.input,
  );
  await manageReminderTimer(c, f.presence, f.envelopeId, {
    ...f.input,
    mainnetReviewSha256: review!.mainnetReview.digest,
  });
  await database.query(
    "update signudoc_mainnet_worker_operation_grants set revoked_at=now() where target_id=$1",
    [f.input.id],
  );
  const before = actions(h),
    mailBefore = outbox.length;
  f.advance(10_000);
  await runReminderTimers(asMainnet(f.c));
  assert.equal((await f.see()).timers[0]?.execution, null);
  assert.equal(actions(h), before);
  assert.equal(outbox.length, mailBefore);
});

test("expired Mainnet worker consent cannot reserve a fresh stage", async () => {
  const h = harness(undefined, "mainnet"),
    f = await prepareTimer(h, "mainnet-expired-consent");
  const c = asMainnet(f.c);
  const review = await manageReminderTimer(
    c,
    f.presence,
    f.envelopeId,
    f.input,
  );
  const { reviewReminderFees, reminderNativeAuthority } =
    await import("./reminder-fee-authority.ts");
  const scope = (
    await database.query(
      "select scope from dual_tenant_reminder_timers where id=$1",
      [f.input.id],
    )
  ).rows[0].scope;
  await reviewReminderFees(
    c,
    f.presence,
    scope,
    "grant",
    review!.mainnetReview.digest,
  );
  const authority = await reminderNativeAuthority(
    c,
    f.presence,
    scope,
    "grant",
  );
  f.advance(501_000);
  const before = actions(h),
    mailBefore = outbox.length;
  await assert.rejects(authority.reserve("template"), /expired/);
  await runReminderTimers(asMainnet(f.c));
  assert.equal(actions(h), before);
  assert.equal(outbox.length, mailBefore);
  const rows = await database.query(
    "select consumed_native_actions from signudoc_mainnet_worker_operation_grants where target_id=$1",
    [f.input.id],
  );
  assert.equal(rows.rows[0].consumed_native_actions, 0);
});
