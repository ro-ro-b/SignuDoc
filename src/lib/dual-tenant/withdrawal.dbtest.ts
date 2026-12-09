import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { afterStatement, openTestDatabase } from "../db/test-database.ts";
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
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  getSigningPayloadForToken,
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import { runAgreementAction } from "./actions.ts";
import { exportVerifiedWorkspaceAudit } from "./audit-export.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";
import { callTenantDual } from "./client.ts";
import { tenantContextFrom, type TenantContext } from "./context.ts";
import { parsePublicObject } from "./contract.ts";
import { createTenantDraft } from "./draft.ts";
import { readTenantDraftEditor, replaceTenantDraftFields } from "./fields.ts";
import type { TenantRouting } from "./protocol.ts";
import { recordAgreement } from "./record.ts";
import { sendAgreement } from "./send.ts";
import {
  destroyAuthority,
  latestWrite,
  openTenantWrite,
  readTenantAgreement,
  readTenantWrites,
} from "./store.ts";
import { tenantAgreementView } from "./view.ts";
import { guestClosure } from "./termination.ts";
import { withdrawAgreement } from "./withdrawal.ts";
import { advanceTenantAgreement } from "./worker.ts";

// The owner's withdrawal of a sent workspace agreement, against a real
// Postgres. Dual is SIMULATED by the in-memory stand-in and email is
// captured; no test reaches a network. Fictional people and PDFs only.

const SECRET = "withdrawal-dbtest-secret-0123456789012345";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const outbox: TransactionalEmailMessage[] = [];
const emailService = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);
    return { accepted: [message.to], messageId: `m-${String(outbox.length)}`, rejected: [] };
  },
  sendBatch: async () => [],
} as unknown as EmailService;

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-withdrawal-"));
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
  await database.query(`delete from envelopes where workspace_id is not null`);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

type FetchWrap = (
  fetch: typeof globalThis.fetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

function harness(wrap?: FetchWrap, verifierOrigin = false) {
  const clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock,
    ...(verifierOrigin ? {bases:{identity:"https://identity.dual-stand-in.test",sandbox:"https://api-sandbox.dual.network"}} : {}) });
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
  const started = await startSignup(h.workspace, null, { consent: true, email, organizationName: `${label} Studio` });
  const token = started.session!.token;
  await confirmEmail(h.workspace, token, { code: h.standIn.latestCode(email, "confirm") });
  const created = await createOrganization(h.workspace, token, { confirm: true, organizationName: `${label} Studio` });
  assert.ok(created.view.step === "active");
  await claimFaucet(h.workspace, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: created.view.organization.id,
  });
  return { presence: await senderPresence(h.tenant(), token), token };
}

/** A recorded, sent record version 2 agreement of `count` fictional guests. */
async function sent(h: Harness, presence: SenderPresence, count: number, version: 1 | 2 = 2, routing: TenantRouting = "ordered", closureDeadline?: number) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([612, 792]).drawText("A fictional, non-binding agreement.", { font, x: 72, y: 720 });
  const guests = ["Ada Alder", "Ben Birch", "Cy Cedar"].slice(0, count).map((name) => ({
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
  const fields = await database.query<{ email: string; id: string }>(
    `select s.email, f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );
  await recordAgreement(h.tenant(), presence, envelopeId);
  await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7, closureDeadline });
  const parties = guests.map((g): Party => ({
    ...g,
    fields: fields.rows.filter((row) => row.email === g.email).map((row) => row.id),
  }));
  return { envelopeId, parties };
}

function invitedToken(party: Party): string {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast((m) => m.to === party.email && m.template === "signing_invitation")?.textBody ?? "",
  )?.[1];
  assert.ok(invited, `${party.name} has an invitation`);
  return decodeURIComponent(invited);
}

/** The guest's code and consent, then (unless `submit` is false) their signature. */
async function sign(party: Party, { submit = true } = {}) {
  const token = invitedToken(party);
  const passed = { database, verifiedMethods: ["email_code" as const] };
  await sendSignerEmailCode(token, { database, emailService });
  const code = /^\d{6}$/m.exec(
    outbox.findLast((m) => m.to === party.email && m.template === "signing_code")?.textBody ?? "",
  )?.[0];
  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(token, { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION }, passed);
  const submitNow = (submitWith: pg.Pool = database) =>
    submitSigningForToken(
      token,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: party.fields.map((fieldId) => ({ fieldId, inputMethod: "typed", type: "signature", value: party.name })),
      },
      { ...passed, database: submitWith, emailService, storageService },
    );
  if (submit) await submitNow();
  return submitNow;
}

const executes = (h: Harness) => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
const withdraw = (h: Harness, presence: SenderPresence, id: string, confirm: unknown = true) =>
  runAgreementAction(h.tenant(), presence, id, { action: "withdraw", confirm }, { ipAddress: null, userAgent: null });
const envelopeOf = async (id: string) =>
  (
    await database.query<{ status: string; voided_at: string | null }>(
      `select status, voided_at from envelopes where id = $1`,
      [id],
    )
  ).rows[0]!;
const signersOf = async (id: string) =>
  (
    await database.query<{ signed_at: string | null; status: string; token: string | null }>(
      `select status, signed_at, signing_token_hash as token from signers where envelope_id = $1 order by sign_order`,
      [id],
    )
  ).rows;
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const closedLinkError = {
  name: "SigningAccessError",
  state: "closed",
  statusCode: 410,
  message: "This signing link is closed. Contact the sender.",
};

test("the owner withdraws a sent agreement once, on an exact Dual receipt, without touching its document or signatures", async () => {
  const h = harness();
  const { presence } = await owner(h, "withdraw-owner");
  const { envelopeId, parties } = await sent(h, presence, 2);

  // The first guest signs and Dual confirms it; the second has their turn.
  await sign(parties[0]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  const signed1 = latestWrite(await readTenantWrites(database, envelopeId), "signed_1");
  assert.equal(signed1?.settled, "confirmed");
  const secondToken = invitedToken(parties[1]!);
  const submitSecond = await sign(parties[1]!, { submit: false });
  const openPage = await getSigningPayloadForToken(secondToken, { database, verifiedMethods: ["email_code"] });
  assert.equal(openPage.envelopeId, envelopeId);
  assert.equal((await tenantAgreementView(database, presence.workspace.id, envelopeId, Date.now(), { role: "owner", walletId: null })).withdrawal?.canWithdraw, true);
  assert.equal((await tenantAgreementView(database, presence.workspace.id, envelopeId, Date.now(), { role: "member", walletId: null })).withdrawal?.canWithdraw, false);

  const before = {
    agreement: (await readTenantAgreement(database, envelopeId))!,
    executes: executes(h),
    mail: outbox.length,
    signers: await signersOf(envelopeId),
    fields: sha256(JSON.stringify((await database.query(`select id, value from fields where envelope_id = $1 order by id`, [envelopeId])).rows)),
  };

  // Not without its confirmation.
  await assert.rejects(withdraw(h, presence, envelopeId, false), /Confirm that you withdraw/);
  assert.equal(executes(h), before.executes);

  await withdraw(h, presence, envelopeId);
  assert.equal(executes(h), before.executes + 1, "one withdrawal mint");
  assert.equal(outbox.length, before.mail, "no notification of any kind");

  const view = await tenantAgreementView(database, presence.workspace.id, envelopeId, Date.now(), { role: "owner", walletId: null });
  assert.equal(view.withdrawal?.state, "withdrawn");
  assert.equal(view.next.step, "ended");
  assert.match(view.next.detail, /^Withdrawn by its owner/);
  assert.equal(view.envelope.status, "voided");
  const envelope = await envelopeOf(envelopeId);
  assert.equal(envelope.status, "voided");
  assert.ok(envelope.voided_at);

  // The exact public evidence: the owner's one mint, bound to this
  // agreement and the last stage Dual confirmed, and nothing private.
  const read = await callTenantDual("publicObject", { credential: { kind: "none" }, params: { objectId: view.withdrawal!.objectId! } }, h.tenant().transport);
  assert.equal(read.kind, "ok");
  const object = parsePublicObject(read.kind === "ok" ? read.json : null);
  assert.equal(object.owner.toLowerCase(), before.agreement.ownerAddress.toLowerCase());
  assert.deepEqual(object.custom, {
    schema: "signudoc-withdrawal-v1",
    business_ref: before.agreement.businessRef,
    organization_id: before.agreement.organizationId,
    owner_address: before.agreement.ownerAddress.toLowerCase(),
    agreement_object_id: before.agreement.objectId,
    source_sha256: before.agreement.sourceSha256,
    manifest_sha256: before.agreement.manifestSha256,
    confirmed_step: "signed_1",
    confirmed_action_id: signed1!.resultId,
    confirmed_data_hash: signed1!.dataHash,
    withdrawal: "withdrawn",
  });
  assert.equal(/@example\.test|Ada|Ben|Fictional supply/.test(JSON.stringify(object)), false);

  // Signatures and the document stay exactly as they were; links are gone.
  const after = await signersOf(envelopeId);
  assert.deepEqual(after.map((s) => [s.status, s.signed_at]), before.signers.map((s) => [s.status, s.signed_at]));
  assert.deepEqual(after.map((s) => s.token), [null, null]);
  assert.equal(sha256(JSON.stringify((await database.query(`select id, value from fields where envelope_id = $1 order by id`, [envelopeId])).rows)), before.fields);
  const kept = (await readTenantAgreement(database, envelopeId))!;
  assert.equal(kept.sourceSha256, before.agreement.sourceSha256);
  assert.equal(kept.authoritySealed, null, "the agreement's key is cleared");
  await assert.rejects(submitSecond(), closedLinkError);
  await assert.rejects(getSigningPayloadForToken(secondToken, { database }), closedLinkError);
  await assert.rejects(getSigningPayloadForToken(randomUUID(), { database }), closedLinkError);

  // Replayed: read back only, nothing minted or sent again.
  await withdraw(h, presence, envelopeId);
  assert.equal(executes(h), before.executes + 1);
  assert.equal(outbox.length, before.mail);
  await assert.rejects(
    database.query(`update dual_tenant_withdrawals set receipt = '{}'::jsonb where envelope_id = $1`, [envelopeId]),
    /only moves forward/,
  );
});

test("Withdraw retires its own key and leaves another agreement's cleared key for an explicit Check", async () => {
  const h = harness();
  const { presence } = await owner(h, "withdraw-key-scope");
  const original = (await sent(h, presence, 1)).envelopeId;
  const other = (await sent(h, presence, 1)).envelopeId;
  const originalKey = (await readTenantAgreement(database, original))!.authorityKeyId!;
  const otherKey = (await readTenantAgreement(database, other))!.authorityKeyId!;
  assert.ok(await destroyAuthority(database, other, h.tenant().now()));
  const deletes = (key: string) => h.standIn.count("sandbox", "DELETE", new RegExp(`^/api-keys/${key}$`));
  const before = executes(h);
  const mail = outbox.length;

  await withdraw(h, presence, original);
  await withdraw(h, presence, original);
  assert.equal(deletes(originalKey), 1);
  assert.equal(deletes(otherKey), 0);
  assert.equal((await envelopeOf(original)).status, "voided");
  assert.deepEqual(h.standIn.liveApiKeys().map(key => key.id), [otherKey]);
  assert.equal(executes(h), before + 1);
  assert.equal(outbox.length, mail);

  await runAgreementAction(h.tenant(), presence, original, { action: "check" }, { ipAddress: null, userAgent: null });
  assert.equal(deletes(otherKey), 1);
  assert.ok((await readTenantAgreement(database, other))!.authorityRevokedAt);
});

test("workspace audit export requires the owner and the exact current Dual evidence", async () => {
  let hiddenAction = "";
  const h = harness(async (fetch, input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (hiddenAction && url.pathname.endsWith("/public/action-logs") &&
        url.searchParams.get("id") === hiddenAction) {
      return Response.json({ action_logs: [] });
    }
    return fetch(input, init);
  });
  const { presence } = await owner(h, "audit-export");
  const outsider = await owner(h, "audit-outsider");
  const ownerViewer = { ...presence, role: "owner" as const, walletId: null };
  const { envelopeId, parties } = await sent(h, presence, 2);
  await sign(parties[0]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const signature = latestWrite(await readTenantWrites(database, envelopeId), "signed_1")!;
  assert.ok(signature.resultId);

  const nativeBeforeExport = executes(h);
  const mailedBeforeExport = outbox.length;
  const csv = await exportVerifiedWorkspaceAudit(h.tenant(), ownerViewer, envelopeId);
  assert.ok(csv.body.includes("Dual organization," + agreement.organizationId));
  assert.ok(csv.body.includes("Dual verified stage,signed_1," + signature.resultId));
  assert.ok(csv.body.includes("Manifest SHA-256," + agreement.manifestSha256));
  assert.match(csv.body, /Hash chain check,/);
  assert.equal(executes(h), nativeBeforeExport);
  assert.equal(outbox.length, mailedBeforeExport);

  await assert.rejects(exportVerifiedWorkspaceAudit(h.tenant(), {
    ...ownerViewer, role: "member",
  }, envelopeId), { status: 403 });
  await assert.rejects(exportVerifiedWorkspaceAudit(h.tenant(), {
    ...outsider.presence, role: "owner",
  }, envelopeId), { status: 404 });
  hiddenAction = signature.resultId;
  await assert.rejects(exportVerifiedWorkspaceAudit(h.tenant(), ownerViewer, envelopeId), {
    status: 409,
  });

  hiddenAction = "";
  await withdraw(h, presence, envelopeId);
  const withdrawn = await tenantAgreementView(database, presence.workspace.id, envelopeId, Date.now(), ownerViewer);
  const objectId = withdrawn.withdrawal?.objectId;
  const actionId = withdrawn.withdrawal?.actionId;
  assert.ok(objectId && actionId);
  const withdrawalCsv = await exportVerifiedWorkspaceAudit(h.tenant(), ownerViewer, envelopeId);
  assert.ok(withdrawalCsv.body.includes("Dual withdrawal," + objectId + "," + actionId));
  hiddenAction = actionId;
  await assert.rejects(exportVerifiedWorkspaceAudit(h.tenant(), ownerViewer, envelopeId), {
    status: 409,
  });
  assert.equal(executes(h), nativeBeforeExport + 1);
  assert.equal(outbox.length, mailedBeforeExport);
});

test("a committed withdrawal holds signing, stage claims and invitations until resolved; a workspace agreement is never voided without one", async () => {
  const h = harness();
  const { presence } = await owner(h, "withdraw-hold");
  const closureDeadline = Math.floor(h.tenant().now() / 1000) + 7 * 86400;
  const { envelopeId, parties } = await sent(h, presence, 1, 2, "ordered", closureDeadline);
  const submitFinal = await sign(parties[0]!, { submit: false });

  await assert.rejects(
    database.query(`update envelopes set status = 'voided' where id = $1`, [envelopeId]),
    /only by its owner's withdrawal/,
  );

  // An intent committed and not yet read back (a capture-only fixture: its
  // action is not on Dual, so it stays pending), committed after the final
  // guest's link was checked, once their signature's transaction holds the
  // envelope's row and before the signature is taken: so it is that
  // transaction's own check that refuses it, not the link check before it.
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  let committed = false;
  const racing = afterStatement(
    database,
    (text, values) =>
      !committed &&
      values[0] === envelopeId &&
      text.includes("WHERE id = $1 AND status = 'sent'") &&
      text.includes("FOR NO KEY UPDATE"),
    async () => {
      committed = true;
      await database.query(
        `insert into dual_tenant_withdrawals
           (envelope_id, workspace_id, native_template_name, state, intent, created_at, updated_at)
         values ($1, $2, $3, 'intent', $4, $5, $5)`,
        [
          envelopeId,
          presence.workspace.id,
          `sd-withdrawal-${randomUUID().replaceAll("-", "")}`,
          JSON.stringify({ action: {}, nonce: 999_999, snapshot: { owner_address: agreement.ownerAddress.toLowerCase() } }),
          Date.now(),
        ],
      );
    },
  );
  const before = { executes: executes(h), mail: outbox.length };

  // The final guest's signature is refused, the agreement is not completed.
  await assert.rejects(submitFinal(racing), closedLinkError);
  assert.ok(committed, "the intent was committed inside the signature's transaction");
  // Afterwards the link itself no longer opens.
  await assert.rejects(submitFinal(), closedLinkError);
  assert.equal((await envelopeOf(envelopeId)).status, "sent");
  assert.equal((await signersOf(envelopeId))[0]!.status, "notified");
  const token = invitedToken(parties[0]!);
  await assert.rejects(getSigningPayloadForToken(token, { database }), closedLinkError);
  // If the deadline passes during the hold, the page must still show the
  // withdrawn link's neutral screen instead of offering an expiry receipt.
  assert.equal(await guestClosure({ ...h.tenant(), now: () => (closureDeadline + 1) * 1000 }, token), null);

  // The worker only reads it back; the page shows it pending.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(executes(h), before.executes);
  const view = await tenantAgreementView(database, presence.workspace.id, envelopeId, Date.now(), { role: "owner", walletId: null });
  assert.equal(view.withdrawal?.state, "pending");
  assert.equal(view.next.step, "wait_withdrawal");

  // No stage is claimed and no invitation leased while it holds.
  const write = await openTenantWrite(database, {
    credential: "authority",
    envelopeId,
    now: Date.now(),
    requestSha256: "0".repeat(64),
    step: "signed_1",
  });
  assert.ok(write);
  await assert.rejects(
    database.query(`update dual_tenant_writes set dispatch = 'intent' where envelope_id = $1 and step = 'signed_1' and dispatch = 'none'`, [envelopeId]),
    /being withdrawn/,
  );
  await assert.rejects(
    database.query(`update dual_tenant_invitations set state = 'leased' where envelope_id = $1`, [envelopeId]),
    /being withdrawn/,
  );
  await assert.rejects(
    database.query(`update envelopes set status = 'voided' where id = $1`, [envelopeId]),
    /only by its owner's withdrawal/,
  );

  // An earlier build serving after a rollback knows nothing of withdrawals:
  // the database alone refuses it a turn, a signature, a decline, a
  // completion or a decline of the agreement while held.
  for (const status of ["signed", "declined"]) {
    await assert.rejects(
      database.query(`update signers set status = $2 where envelope_id = $1 and status = 'notified'`, [envelopeId, status]),
      /being withdrawn/,
    );
  }
  for (const status of ["completed", "declined"]) {
    await assert.rejects(
      database.query(`update envelopes set status = $2 where id = $1`, [envelopeId, status]),
      /being withdrawn/,
    );
  }
  assert.equal((await envelopeOf(envelopeId)).status, "sent");
  assert.equal(outbox.length, before.mail);

  // Another agreement, with no withdrawal, moves exactly as before.
  const other = await sent(h, presence, 1);
  await database.query(`update signers set status = 'declined' where envelope_id = $1 and status = 'notified'`, [other.envelopeId]);
  await database.query(`update envelopes set status = 'declined' where id = $1`, [other.envelopeId]);
  assert.equal((await envelopeOf(other.envelopeId)).status, "declined");
});

test("the database prevents an earlier build from activating a later guest while withdrawal is pending", async () => {
  const h = harness();
  const { presence } = await owner(h, "withdraw-pending-turn");
  const { envelopeId } = await sent(h, presence, 2);
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const signers = await signersOf(envelopeId);
  assert.deepEqual(signers.map((signer) => signer.status), ["notified", "pending"]);

  await database.query(
    `INSERT INTO dual_tenant_withdrawals
       (envelope_id, workspace_id, native_template_name, state, intent, created_at, updated_at)
     VALUES ($1, $2, $3, 'intent', $4, $5, $5)`,
    [
      envelopeId,
      presence.workspace.id,
      `sd-withdrawal-${randomUUID().replaceAll("-", "")}`,
      JSON.stringify({
        action: {},
        nonce: 999_999,
        snapshot: { owner_address: agreement.ownerAddress.toLowerCase() },
      }),
      Date.now(),
    ],
  );

  await assert.rejects(
    database.query(
      "UPDATE signers SET status = 'notified' WHERE envelope_id = $1 AND status = 'pending'",
      [envelopeId],
    ),
    /being withdrawn/,
  );
  assert.deepEqual((await signersOf(envelopeId)).map((signer) => signer.status), [
    "notified",
    "pending",
  ]);
});

test("a lost execute answer and a partial public log entry leave the withdrawal pending, never lifted, until it reads back exactly", async () => {
  // Dual takes the one execute, but its answer is lost; then its public log
  // names neither the action nor its template for a while.
  let loseExecute = false;
  let partialLogs = false;
  const partial = (entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return;
    const record = entry as Record<string, unknown>;
    delete record.name;
    if (typeof record.params === "object" && record.params !== null)
      delete (record.params as Record<string, unknown>).template_id;
  };
  const h = harness(async (fetch, input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const response = await fetch(input, init);
    if (loseExecute && init?.method === "POST" && url.pathname === "/ebus/execute") {
      loseExecute = false;
      partialLogs = true;
      return new Response("upstream timeout", { status: 504 });
    }
    if (partialLogs && url.pathname === "/public/action-logs" && response.ok) {
      const json: unknown = await response.json();
      if (Array.isArray(json)) json.forEach(partial);
      else if (typeof json === "object" && json !== null) {
        const { action_logs: logs } = json as { action_logs?: unknown };
        if (Array.isArray(logs)) logs.forEach(partial);
        else partial(json);
      }
      return Response.json(json);
    }
    return response;
  });
  const { presence } = await owner(h, "withdraw-lost");
  const { envelopeId } = await sent(h, presence, 1);
  const before = executes(h);
  loseExecute = true;

  await withdraw(h, presence, envelopeId);
  assert.equal(executes(h), before + 1, "the one execute reached Dual");
  const held = await database.query<{ action_id: string | null; state: string }>(
    `select state, action_id from dual_tenant_withdrawals where envelope_id = $1`,
    [envelopeId],
  );
  assert.deepEqual(held.rows, [{ action_id: null, state: "intent" }], "still held, never lifted");
  assert.equal((await envelopeOf(envelopeId)).status, "sent");
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal((await database.query(`select state from dual_tenant_withdrawals where envelope_id = $1`, [envelopeId])).rows[0]?.state, "intent");

  // Once Dual's log names it exactly, it is kept, and nothing is sent again.
  partialLogs = false;
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(executes(h), before + 1);
  assert.equal((await database.query(`select state from dual_tenant_withdrawals where envelope_id = $1`, [envelopeId])).rows[0]?.state, "withdrawn");
  assert.equal((await envelopeOf(envelopeId)).status, "voided");
});

test("the final signature taken first wins: the withdrawal then refuses, and nothing is committed", async () => {
  const h = harness();
  const { presence } = await owner(h, "withdraw-race");
  const { envelopeId } = await sent(h, presence, 1);
  const before = executes(h);

  // The final signer's transaction holds the envelope's row first.
  const signer = await database.connect();
  try {
    await signer.query("begin");
    await signer.query(`select id from envelopes where id = $1 and status = 'sent' for no key update`, [envelopeId]);
    const pending = withdrawAgreement(h.tenant(), presence, envelopeId, { confirm: true });
    const settled = pending.then(() => null, (error: unknown) => error);
    // Until the withdrawal waits for that row (or gives up first).
    for (let tries = 0; tries < 100; tries += 1) {
      const waiting = await database.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'
           and query like '%FOR NO KEY UPDATE%'`,
      );
      if (waiting.rowCount) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await signer.query(`update envelopes set status = 'completed', completed_at = 1 where id = $1`, [envelopeId]);
    await signer.query("commit");
    const error = await settled;
    assert.ok(error instanceof Error && /already completed/.test(error.message), String(error));
  } finally {
    signer.release();
  }
  assert.equal(executes(h), before);
  const row = await database.query(`select state from dual_tenant_withdrawals where envelope_id = $1`, [envelopeId]);
  assert.ok(row.rows.every((r: { state: string }) => r.state === "open"));
});

test("terminal, unrelated-workspace and member attempts are refused before anything is written", async () => {
  const h = harness();
  const { presence, token } = await owner(h, "withdraw-refusals");
  const other = await owner(h, "withdraw-stranger");
  const { envelopeId } = await sent(h, presence, 1);
  const before = executes(h);

  await assert.rejects(withdraw(h, other.presence, envelopeId), /No such|not found/i);

  // A member is never a sender: their session is refused for every change.
  const memberEmail = `member+${randomUUID().slice(0, 8)}@example.test`;
  await inviteTeammate(h.workspace, token, { consent: true, email: memberEmail });
  const joined = await joinWithInvitation(h.workspace, null, { confirm: true, link: h.standIn.latestCode(memberEmail, "invite") });
  await assert.rejects(senderPresence(h.tenant(), joined.session!.token));

  for (const [status, pattern] of [
    ["declined", /declined/],
    ["completed", /already completed/],
  ] as const) {
    await database.query(`update envelopes set status = $2 where id = $1`, [envelopeId, status]);
    await assert.rejects(withdraw(h, presence, envelopeId), pattern);
  }
  await database.query(`update envelopes set status = 'sent', expires_at = 1 where id = $1`, [envelopeId]);
  await assert.rejects(withdraw(h, presence, envelopeId), /deadline has passed/);
  assert.equal(executes(h), before);
  const rows = await database.query(`select 1 from dual_tenant_withdrawals where envelope_id = $1`, [envelopeId]);
  assert.equal(rows.rowCount, 0);
});

const correct = (
  h: Harness,
  presence: SenderPresence,
  id: string,
  email: string,
  position = 1,
) =>
  runAgreementAction(
    h.tenant(),
    presence,
    id,
    { action: "correct", position, email, confirm: true },
    { ipAddress: null, userAgent: null },
  );
const resume = (h: Harness, presence: SenderPresence, id: string) =>
  runAgreementAction(
    h.tenant(),
    presence,
    id,
    { action: "resume_correction" },
    { ipAddress: null, userAgent: null },
  );
const correction = async (h: Harness, presence: SenderPresence, id: string) =>
  (
    await tenantAgreementView(
      database,
      presence.workspace.id,
      id,
      h.tenant().now(),
      { role: "owner", walletId: presence.workspace.walletId },
    )
  ).correction;

async function retentionVerified(h: Harness, id: string, signedPdfKey: string) {
  const { proveRetentionAgreement } = await import("./retention-proof.ts");
  const agreement = (await readTenantAgreement(database, id))!;
  return proveRetentionAgreement(h.tenant(), storageService, {
    businessRef: agreement.businessRef,
    envelopeId: id,
    objectId: agreement.objectId!,
    organizationId: agreement.organizationId,
    ownerAddress: agreement.ownerAddress,
    registration: agreement.registration!,
    signedPdfKey,
    templateId: agreement.templateId!,
    workspaceId: agreement.workspaceId,
  });
}

test("the owner corrects one guest, then separately records, sends, signs and verifies the linked replacement", async () => {
  // The verifier pins the canonical origin. Every fetch still goes only to the in-memory fixture.
  let hiddenWithdrawal = "";
  const h = harness(async (fetch, input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (
      hiddenWithdrawal &&
      url.pathname === "/public/objects/" + hiddenWithdrawal
    )
      return Response.json({ id: hiddenWithdrawal, custom: {} });
    return fetch(input, init);
  }, true);
  const { presence } = await owner(h, "correction-owner");
  const { envelopeId, parties } = await sent(h, presence, 1);
  const email = "corrected+" + randomUUID() + "@example.test";
  const token = invitedToken(parties[0]!);
  const before = executes(h),
    mail = outbox.length;
  const original = (await readTenantAgreement(database, envelopeId))!;
  assert.equal((await correction(h, presence, envelopeId))?.state, "available");

  await correct(h, presence, envelopeId, email);
  const relation = await correction(h, presence, envelopeId);
  assert.equal(relation?.state, "reissued");
  const child = relation!.replacement!.envelopeId;
  assert.equal((await correction(h, presence, child))?.state, "replacement");
  assert.equal((await envelopeOf(child)).status, "draft");
  await assert.rejects(getSigningPayloadForToken(token, { database }));
  await Promise.all([
    resume(h, presence, envelopeId),
    correct(h, presence, envelopeId, email),
  ]);
  await assert.rejects(
    correct(h, presence, envelopeId, "different@example.test"),
    /different correction/,
  );
  assert.equal(executes(h), before + 1);
  assert.equal(outbox.length, mail);
  assert.equal(await readTenantAgreement(database, child), null);
  // Simulate an old build freezing an otherwise valid ordinary v2 record.
  await assert.rejects(
    database.query(
      `INSERT INTO dual_tenant_agreements(envelope_id,workspace_id,business_ref,organization_id,owner_address,wallet_id,
       source_sha256,manifest,manifest_sha256,template_name,contact_sealed,seal_key_id,created_at,updated_at,policy,signer_count)
     SELECT $1,workspace_id,'SDT-ZZZZZZZZZZZZ',organization_id,owner_address,wallet_id,source_sha256,manifest,
       manifest_sha256,'old-build-rollback',contact_sealed,seal_key_id,created_at,updated_at,policy,signer_count
       FROM dual_tenant_agreements WHERE envelope_id=$2`,
      [child, envelopeId],
    ),
    /must commit its exact native withdrawal/,
  );
  const fields = await database.query<{ id: string }>(
    `SELECT id FROM fields WHERE envelope_id=$1`,
    [child],
  );
  // A direct editor visit and a manual POST both preserve the corrected layout before Record.
  assert.deepEqual(await readTenantDraftEditor(database, presence.workspace.id, child), { editable: false });
  await assert.rejects(
    replaceTenantDraftFields(h.tenant(), presence, child, { fields: [] }),
    /correction keeps the original agreement's fields/,
  );
  assert.deepEqual((await database.query("SELECT id FROM fields WHERE envelope_id=$1", [child])).rows, fields.rows);
  const originalTitle = (
    await database.query("SELECT title FROM envelopes WHERE id=$1", [child])
  ).rows[0]!.title;
  await database.query("UPDATE envelopes SET title='tampered' WHERE id=$1", [
    child,
  ]);
  await assert.rejects(
    recordAgreement(h.tenant(), presence, child),
    /matches the authorized correction/,
  );
  assert.equal(executes(h), before + 1);
  await database.query("UPDATE envelopes SET title=$2 WHERE id=$1", [
    child,
    originalTitle,
  ]);
  await recordAgreement(h.tenant(), presence, child);
  const replacement = (await readTenantAgreement(database, child))!;
  const w = (
    await database.query(
      "SELECT receipt FROM dual_tenant_withdrawals WHERE envelope_id=$1",
      [envelopeId],
    )
  ).rows[0]!.receipt;
  const issue = latestWrite(
    await readTenantWrites(database, envelopeId),
    "issued",
  )!;
  const expected = [
    "v1",
    original.objectId,
    issue.resultId,
    w.objectId,
    w.actionId,
  ].join(":");
  assert.equal(
    JSON.parse(replacement.manifest.toString()).correction,
    expected,
  );
  const issued = latestWrite(
    await readTenantWrites(database, child),
    "issued",
  )!;
  assert.equal(
    (issued.snapshot as { correction: string }).correction,
    expected,
  );
  assert.equal(replacement.sourceSha256, original.sourceSha256);
  assert.notEqual(replacement.manifestSha256, original.manifestSha256);
  assert.equal(outbox.length, mail);
  hiddenWithdrawal = w.objectId;
  const beforeHeldSend = executes(h);
  await assert.rejects(
    sendAgreement(h.tenant(), presence, child, {
      confirm: true,
      expiresInDays: 7,
    }),
    /exact original issue and withdrawal/,
  );
  assert.equal(executes(h), beforeHeldSend);
  assert.equal(outbox.length, mail);
  hiddenWithdrawal = "";
  await sendAgreement(h.tenant(), presence, child, {
    confirm: true,
    expiresInDays: 7,
  });
  await sign({
    email,
    name: parties[0]!.name,
    fields: fields.rows.map((f) => f.id),
  });
  await advanceTenantAgreement(h.tenant(), child);
  const finished = (await readTenantAgreement(database, child))!;
  const published = JSON.parse(finished.registration!).record;
  assert.deepEqual(
    published.stages.map((e: { stage: string }) => e.stage),
    ["issued", "signed_1", "completed"],
  );
  assert.ok(
    published.stages.every(
      (s: { snapshot: { correction: string } }) =>
        s.snapshot.correction === expected,
    ),
  );
  assert.ok(!JSON.stringify(published).includes("@"));
  const key = (
    await database.query("SELECT signed_pdf_key FROM envelopes WHERE id=$1", [
      child,
    ])
  ).rows[0]!.signed_pdf_key;
  assert.equal(await retentionVerified(h, child, key), true);
  hiddenWithdrawal = w.objectId;
  assert.equal(await retentionVerified(h, child, key), false);
  hiddenWithdrawal = "";
  const fileSha256 = createHash("sha256")
    .update((await storageService.getObject(key)).body)
    .digest("hex");
  const { checkAgainstDual } =
    await import("../../../public/verify/tenant/record-check.js");
  const result = await checkAgainstDual({
    record: published,
    fileSha256,
    getJson: async (url: string) => {
      const response = await h.standIn.fetch(url);
      return { status: response.status, json: await response.json() };
    },
  });
  assert.equal(result.outcome, "pass", JSON.stringify(result.checks));
  assert.equal(
    result.checks.find((check: { id: string }) => check.id === "correction")?.status,
    "pass",
  );
});

test("correction and resume retire only the original agreement's key; Check can clear the workspace", async () => {
  let holdDeletion = true;
  const deletionAttempts: string[] = [];
  const h = harness(async (fetch, input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method === "DELETE" && path.startsWith("/api-keys/")) {
      deletionAttempts.push(path.slice("/api-keys/".length));
      if (holdDeletion) return new Response(null, { status: 503 });
    }
    return fetch(input, init);
  });
  const { presence } = await owner(h, "correction-key-scope");
  const { envelopeId: original } = await sent(h, presence, 1);
  const { envelopeId: other } = await sent(h, presence, 1);
  const state = (id: string) => readTenantAgreement(database, id);
  const originalKey = (await state(original))!.authorityKeyId!;
  const otherKey = (await state(other))!.authorityKeyId!;
  assert.ok(await destroyAuthority(database, other, h.tenant().now()));

  const email = "corrected@example.test";
  await correct(h, presence, original, email);
  assert.equal((await correction(h, presence, original))?.state, "reissued");
  assert.deepEqual(deletionAttempts, [originalKey]);
  assert.equal((await state(original))!.authorityRevokedAt, null);
  const executed = executes(h);
  const mail = outbox.length;

  holdDeletion = false;
  await resume(h, presence, original);
  await correct(h, presence, original, email);
  assert.deepEqual(deletionAttempts, [originalKey, originalKey]);
  assert.ok((await state(original))!.authorityRevokedAt);
  assert.equal((await state(other))!.authorityRevokedAt, null);
  assert.deepEqual(h.standIn.liveApiKeys().map(key => key.id), [otherKey]);
  assert.equal(executes(h), executed);
  assert.equal(outbox.length, mail);

  await runAgreementAction(h.tenant(), presence, original, { action: "check" }, { ipAddress: null, userAgent: null });
  assert.deepEqual(deletionAttempts, [originalKey, originalKey, otherKey]);
  assert.ok((await state(other))!.authorityRevokedAt);
  assert.deepEqual(h.standIn.liveApiKeys(), []);
});

test("a committed signature wins over correction even before its native stage", async () => {
  const h = harness();
  const { presence } = await owner(h, "correction-signed");
  const other = await owner(h, "correction-other");
  const { envelopeId, parties } = await sent(h, presence, 2);
  const before = executes(h);
  await assert.rejects(
    correct(h, other.presence, envelopeId, "correct@example.test"),
    /No such/,
  );
  await assert.rejects(
    correct(h, presence, envelopeId, parties[1]!.email),
    /different from every/,
  );
  await assert.rejects(
    correct(h, presence, envelopeId, "correct@example.test", 3),
    /existing guest/,
  );
  const signer = await database.connect();
  try {
    await signer.query("BEGIN");
    await signer.query(
      "SELECT id FROM envelopes WHERE id=$1 FOR NO KEY UPDATE",
      [envelopeId],
    );
    const racing = correct(
      h,
      presence,
      envelopeId,
      "correct@example.test",
    ).then(
      () => null,
      (error: unknown) => error,
    );
    let waiting = false;
    for (let i = 0; i < 100; i++) {
      waiting = Boolean(
        (
          await database.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE '%FOR NO KEY UPDATE%'`)
        ).rowCount,
      );
      if (waiting) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await signer.query(
      "UPDATE signers SET status='signed',signed_at=1 WHERE envelope_id=$1 AND sign_order=1",
      [envelopeId],
    );
    await signer.query("COMMIT");
    assert.ok(waiting);
    assert.match(String(await racing), /already signed/);
  } finally {
    await signer.query("ROLLBACK");
    signer.release();
  }
  assert.equal(await correction(h, presence, envelopeId), null);
  assert.equal(executes(h), before);
  assert.equal(
    (
      await database.query(
        "SELECT 1 FROM dual_tenant_withdrawals WHERE envelope_id=$1",
        [envelopeId],
      )
    ).rowCount,
    0,
  );
});

test("a lost withdrawal response holds original access until concurrent owner resumes recover one draft", async () => {
  let lose = false,
    hide = false;
  const h = harness(async (fetch, input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const response = await fetch(input, init);
    if (lose && init?.method === "POST" && url.pathname === "/ebus/execute") {
      lose = false;
      hide = true;
      return new Response("timeout", { status: 504 });
    }
    if (hide && url.pathname === "/public/action-logs")
      return Response.json({ action_logs: [] });
    return response;
  });
  const { presence } = await owner(h, "correction-lost");
  const { envelopeId, parties } = await sent(h, presence, 1);
  const before = executes(h),
    mail = outbox.length;
  lose = true;
  await correct(h, presence, envelopeId, "correct@example.test");
  assert.equal((await correction(h, presence, envelopeId))?.state, "pending");
  assert.equal((await correction(h, presence, envelopeId))?.canCorrect, true);
  await assert.rejects(
    getSigningPayloadForToken(invitedToken(parties[0]!), { database }),
  );
  assert.equal((await correction(h, presence, envelopeId))?.replacement, null);
  hide = false;
  await Promise.all([
    resume(h, presence, envelopeId),
    resume(h, presence, envelopeId),
  ]);
  assert.equal((await correction(h, presence, envelopeId))?.state, "reissued");
  assert.equal(
    (
      await database.query(
        "SELECT id FROM envelopes WHERE tenant_correction_of=$1",
        [envelopeId],
      )
    ).rowCount,
    1,
  );
  assert.equal(executes(h), before + 1);
  assert.equal(outbox.length, mail);
});

test("a saved correction resumes after a temporary funding read failure and the old signing deadline", async () => {
  let unavailable = false;
  const h = harness(async (fetch, input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (unavailable && url.pathname.includes("/balance"))
      return new Response("unavailable", { status: 503 });
    return fetch(input, init);
  });
  const { presence } = await owner(h, "correction-expiry");
  const { envelopeId, parties } = await sent(h, presence, 1);
  const before = executes(h),
    mail = outbox.length;
  unavailable = true;
  await assert.rejects(
    correct(h, presence, envelopeId, "correct@example.test"),
    /test DUAL/,
  );
  assert.equal((await correction(h, presence, envelopeId))?.state, "pending");
  await assert.rejects(
    getSigningPayloadForToken(invitedToken(parties[0]!), { database }),
  );
  assert.equal(executes(h), before);
  await database.query("UPDATE envelopes SET expires_at=1 WHERE id=$1", [
    envelopeId,
  ]);
  unavailable = false;
  await resume(h, presence, envelopeId);
  const child = (await correction(h, presence, envelopeId))!.replacement!
    .envelopeId;
  assert.equal(executes(h), before + 1);
  await runAgreementAction(
    h.tenant(),
    presence,
    child,
    { action: "delete" },
    { ipAddress: null, userAgent: null },
  );
  await resume(h, presence, envelopeId);
  const after = await correction(h, presence, envelopeId);
  assert.equal(after?.state, "reissued");
  assert.equal(after?.replacement, null);
  assert.equal(after?.canCorrect, false);
  assert.equal(outbox.length, mail);
  assert.equal(executes(h), before + 1);
});

test("a lost template creation stays pending across correction resumes with no second dispatch", async () => {
  let drop = false;
  let attempts = 0;
  const h = harness(async (fetch, input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (drop && init?.method === "POST" && url.pathname === "/templates") {
      attempts++;
      throw new Error("Connection closed without a template receipt");
    }
    return fetch(input, init);
  });
  const { presence } = await owner(h, "correction-template-lost");
  const { envelopeId, parties } = await sent(h, presence, 1);
  const before = executes(h);
  drop = true;
  await correct(h, presence, envelopeId, "lost-template@example.test");
  await resume(h, presence, envelopeId);
  const pending = await correction(h, presence, envelopeId);
  assert.equal(pending?.state, "pending");
  assert.equal(pending.replacement, null);
  assert.equal(attempts, 1);
  assert.equal(executes(h), before);
  await assert.rejects(getSigningPayloadForToken(invitedToken(parties[0]!), { database }));
});

for (const pause of ["template creation", "template lookup", "balance read"] as const) {
  test(`identical corrections converge when the first ${pause} overlaps the second confirmation`, { timeout: 15_000 }, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = false;
    const h = harness(async (fetch, input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const match = pause === "balance read"
        ? url.pathname.endsWith("/balance")
        : url.pathname === "/templates" && init?.method === (pause === "template creation" ? "POST" : "GET");
      if (armed && match) {
        armed = false;
        entered.resolve();
        await release.promise;
      }
      return fetch(input, init);
    });
    const { presence } = await owner(h, "correction-concurrent");
    const { envelopeId, parties } = await sent(h, presence, 1);
    const templates = () => h.standIn.count("sandbox", "POST", /^\/templates$/);
    const before = { executes: executes(h), templates: templates(), mail: outbox.length };
    const submit = () => correct(h, presence, envelopeId, "concurrent@example.test");
    armed = true;
    const first = submit();
    try {
      // Fail promptly if the fixture no longer intercepts the intended request.
      await Promise.race([entered.promise, first.then(() => { throw Error("Expected paused request"); })]);
      const second = await submit();
      if (pause === "template creation") {
        assert.equal((await correction(h, presence, envelopeId))?.state, "pending");
        assert.equal(executes(h), before.executes);
        await assert.rejects(getSigningPayloadForToken(invitedToken(parties[0]!), { database }));
      } else {
        assert.equal((await correction(h, presence, envelopeId))?.state, "reissued");
      }
      release.resolve();
      assert.deepEqual(await first, second);
    } finally {
      release.resolve();
      await first;
    }
    const settled = await correction(h, presence, envelopeId);
    assert.equal(settled?.state, "reissued");
    const children = await database.query(
      "SELECT id FROM envelopes WHERE tenant_correction_of=$1", [envelopeId],
    );
    assert.deepEqual(children.rows, [{ id: settled.replacement!.envelopeId }]);
    assert.equal(templates(), before.templates + 1);
    assert.equal(executes(h), before.executes + 1);
    assert.equal(outbox.length, before.mail);
  });
}

test("legacy and mixed originals retain their PDF, fields, unaffected guests and invitation groups", async () => {
  const h = harness();
  const { presence } = await owner(h, "correction-routing");
  for (const [count, version, routing] of [
    [2, 1, "ordered"],
    [3, 2, "mixed:1,1,2"],
  ] as const) {
    const { envelopeId, parties } = await sent(
      h,
      presence,
      count,
      version,
      routing,
    );
    const address = "new-" + randomUUID() + "@example.test";
    await correct(h, presence, envelopeId, address, 2);
    const child = (await correction(h, presence, envelopeId))!.replacement!
      .envelopeId;
    await recordAgreement(h.tenant(), presence, child);
    const view = await tenantAgreementView(
      database,
      presence.workspace.id,
      child,
      h.tenant().now(),
    );
    assert.equal(view.envelope.routing, routing);
    assert.equal(view.envelope.recordVersion, 2);
    assert.deepEqual(
      view.guests.map((g) => g.email),
      parties.map((p, i) => (i === 1 ? address : p.email)),
    );
    const before = (
      await database.query("SELECT source_pdf_key FROM envelopes WHERE id=$1", [
        envelopeId,
      ])
    ).rows[0]!.source_pdf_key;
    const after = (
      await database.query("SELECT source_pdf_key FROM envelopes WHERE id=$1", [
        child,
      ])
    ).rows[0]!.source_pdf_key;
    assert.notEqual(before, after);
    assert.deepEqual(
      (await storageService.getObject(after)).body,
      (await storageService.getObject(before)).body,
    );
  }
});

test("two confirmed original signatures stay on their original manifest while the corrected guest signs and verifies the replacement", async () => {
  let hiddenAction = "";
  const h = harness(async (fetch, input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (hiddenAction && url.searchParams.get("id") === hiddenAction)
      return Response.json({ action_logs: [] });
    return fetch(input, init);
  }, true);
  const { presence } = await owner(h, "prior-signatures");
  const { envelopeId, parties } = await sent(h, presence, 3);
  const original = (await readTenantAgreement(database, envelopeId))!;
  for (const party of parties.slice(0, 2)) {
    await sign(party);
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }
  const oldToken = invitedToken(parties[2]!);
  const originals = (await readTenantWrites(database, envelopeId)).filter(
    (w) => /^signed_/.test(w.step) && w.settled === "confirmed",
  );
  assert.equal(originals.length, 2);
  const before = executes(h);
  const email = "corrected+" + randomUUID() + "@example.test";
  hiddenAction = originals[0]!.resultId!;
  await assert.rejects(
    correct(h, presence, envelopeId, email, 3),
    /already signed/,
  );
  assert.equal((await envelopeOf(envelopeId)).status, "sent");
  hiddenAction = "";
  await assert.rejects(
    correct(h, presence, envelopeId, email, 1),
    /already signed/,
  );
  assert.equal((await correction(h, presence, envelopeId))?.canCorrect, true);
  await correct(h, presence, envelopeId, email, 3);
  await Promise.all([
    resume(h, presence, envelopeId),
    resume(h, presence, envelopeId),
  ]);
  assert.equal(executes(h), before + 1);
  await assert.rejects(getSigningPayloadForToken(oldToken, { database }));
  const child = (await correction(h, presence, envelopeId))!.replacement!
    .envelopeId;
  const { downloadPriorSignatures } = await import("./correction.ts");
  const evidence = await downloadPriorSignatures(
    h.tenant(),
    { workspace: presence.workspace, role: "owner" },
    envelopeId,
  );
  assert.equal(sha256(evidence.manifestUtf8), original.manifestSha256);
  assert.ok(
    evidence.signatures.every(
      (s) => sha256(s.evidenceUtf8) === s.evidenceSha256,
    ),
  );
  await assert.rejects(
    downloadPriorSignatures(
      h.tenant(),
      { workspace: presence.workspace, role: "member" },
      envelopeId,
    ),
    /Only the owner/,
  );
  const childRows = (
    await database.query(
      "select s.name,s.email,s.sign_order,f.id from signers s join fields f on f.signer_id=s.id where s.envelope_id=$1",
      [child],
    )
  ).rows;
  assert.deepEqual(
    childRows.map((r) => [r.name, r.email, r.sign_order]),
    [[parties[2]!.name, email, 1]],
  );
  const mail = outbox.length;
  await recordAgreement(h.tenant(), presence, child);
  await sendAgreement(h.tenant(), presence, child, {
    confirm: true,
    expiresInDays: 7,
  });
  const corrected = {
    name: parties[2]!.name,
    email,
    fields: childRows.map((r) => r.id),
  };
  const submit = await sign(corrected, { submit: false });
  const payload = await getSigningPayloadForToken(invitedToken(corrected), {
    database,
    verifiedMethods: ["email_code"],
  });
  assert.deepEqual(
    payload.priorVersion?.signatures.map((p) => p.actionId),
    originals.map((w) => w.resultId),
  );
  assert.equal(payload.priorVersion?.manifestSha256, original.manifestSha256);
  assert.deepEqual(
    outbox
      .slice(mail)
      .filter((m) => m.template === "signing_invitation")
      .map((m) => m.to),
    [email],
  );
  await submit();
  await advanceTenantAgreement(h.tenant(), child);
  const replacement = (await readTenantAgreement(database, child))!;
  const record = JSON.parse(replacement.registration!).record;
  assert.equal(record.signer_count, 1);
  assert.equal(replacement.sourceSha256, original.sourceSha256);
  assert.notEqual(replacement.manifestSha256, original.manifestSha256);
  assert.deepEqual(
    record.previous_signatures,
    payload.priorVersion!.signatures,
  );
  assert.ok(!JSON.stringify(record).includes("@"));
  const key = (
    await database.query("select signed_pdf_key from envelopes where id=$1", [child])
  ).rows[0]!.signed_pdf_key;
  const pdf = (await storageService.getObject(key)).body;
  assert.equal(await retentionVerified(h, child, key), true);
  hiddenAction = originals[0]!.resultId!;
  assert.equal(await retentionVerified(h, child, key), false);
  hiddenAction = "";
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  assert.equal(document.numPages, 2);
  const appendix = await (await document.getPage(2)).getTextContent();
  const text = appendix.items
    .map((item: {str?:string}) => item.str ?? "")
    .join(" ");
  assert.ok(
    text.includes("Signatures on the original version") &&
      text.includes(original.manifestSha256),
  );
  assert.ok(originals.every((w) => text.includes(w.resultId!)));
  await document.destroy();
  const { checkAgainstDual } =
    await import("../../../public/verify/tenant/record-check.js");
  const check = (r: typeof record, badAction?: string) =>
    checkAgainstDual({
      record: r,
      fileSha256: sha256(Buffer.from(pdf)),
      getJson: async (url: string) => {
        const response = await h.standIn.fetch(url);
        const json = await response.json();
        if (badAction && new URL(url).searchParams.get("id") === badAction) {
          const log = Array.isArray(json) ? json[0] : json.action_logs[0];
          log.params.data_hash = "0x" + "f".repeat(64);
        }
        return { status: response.status, json };
      },
    });
  const verified = await check(record);
  assert.equal(verified.outcome, "pass", JSON.stringify(verified.checks));
  assert.equal((await check(record, originals[0]!.resultId!)).outcome, "fail");
  assert.equal(
    (
      await check({
        ...record,
        previous_signatures: record.previous_signatures.slice(1),
      })
    ).outcome,
    "fail",
  );
  assert.equal(
    (
      await check({
        ...record,
        previous_signatures: [...record.previous_signatures].reverse(),
      })
    ).outcome,
    "fail",
  );
  assert.deepEqual(
    (await readTenantAgreement(database, envelopeId))!.manifest,
    original.manifest,
  );
});

test("parallel non-prefix signatures stay open for reconciliation; a settled prefix can continue in the same signing groups", async () => {
  const h = harness();
  const { presence } = await owner(h, "partial-groups");
  for (const routing of ["parallel", "mixed:1,1,2"] as const) {
    const { envelopeId, parties } = await sent(h, presence, 3, 2, routing);
    const target = "remaining+" + randomUUID() + "@example.test";
    await sign(parties[1]!);
    await advanceTenantAgreement(h.tenant(), envelopeId);
    const before = executes(h);
    await assert.rejects(
      correct(h, presence, envelopeId, target, 3),
      /already signed/,
    );
    assert.equal(executes(h), before);
    assert.equal((await envelopeOf(envelopeId)).status, "sent");
    await sign(parties[0]!);
    await advanceTenantAgreement(h.tenant(), envelopeId);
    await correct(h, presence, envelopeId, target, 3);
    const child = (await correction(h, presence, envelopeId))!.replacement!
      .envelopeId;
    assert.equal(
      (
        await database.query(
          "select tenant_routing from envelopes where id=$1",
          [child],
        )
      ).rows[0]!.tenant_routing,
      routing === "parallel" ? "parallel" : "mixed:1",
    );
    await recordAgreement(h.tenant(), presence, child);
  }
});
