import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { authorizeMainnetOperation } from "./mainnet-authority.ts";
import { agreementOperationIntent } from "./mainnet-operations.ts";
import { randomBytes, randomUUID } from "node:crypto";
import {
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { verifyAuditChain } from "../services/audit.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  assertManifestUnchanged,
  readFacts,
  verifiedSourceSha256,
} from "./agreement.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import {
  digest,
  nativeEventDataHash,
  pending,
  proveEvent,
  publishEvent,
  readEvent,
  reconcileNativeEvent,
  type ClosureScope,
} from "./delegation-native.ts";
import { lockTenantEnvelope } from "./draft.ts";
import { readActionLog } from "./ledger.ts";
import { isJournalStage } from "./snapshot.ts";
import { tenantRecordOf, TenantError } from "./protocol.ts";
import { recheckStage, settleWithin } from "./record.ts";
import {
  latestWrite,
  readTenantAgreement,
  readTenantWrites,
  type TenantAgreement,
} from "./store.ts";

const schema = "signudoc-closure-v1";
type Last = {
  last_stage: string;
  last_action_id: string;
  last_state_hash: string;
};
type Intent = {
  last: Last;
  kind: "declined" | "expired";
  at: number;
  signer: string | null;
  position: number;
  audit: string | null;
  reasonHash: string;
  retainedHash: string;
};
type Policy = {
  envelope_id: string;
  id: string;
  expires_at: number;
  salt: string;
  intent: Intent | null;
  confirmed_at: number | null;
  held_at: number | null;
  native_mode: "legacy" | "private-fingerprint-v1";
};
const policyFor = (db: DbExecutor, envelope: string) =>
  queryOne<Policy>(
    db,
    "select * from dual_tenant_closure_policies where envelope_id=$1",
    [envelope],
  );
const conflict = (message: string) => new TenantError("conflict", message, 409);
const envelopeFor = (db: DbExecutor, id: string) =>
  queryOne<{ status: string; expires_at: number | null }>(
    db,
    "select status,expires_at from envelopes where id=$1",
    [id],
  );
async function serialized<T>(
  c: TenantContext,
  id: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const db = await c.database.connect(),
    label = "signudoc-closure:" + id;
  let locked = false,
    discard = false;
  try {
    locked =
      (
        await queryOne<{ ok: boolean }>(
          db,
          "select pg_try_advisory_lock(hashtextextended($1,0)) as ok",
          [label],
        )
      )?.ok === true;
    if (!locked)
      throw conflict(
        "Another closure check is running. Refresh and try again.",
      );
    return await run(db);
  } finally {
    try {
      if (locked)
        await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
          label,
        ]);
    } catch {
      discard = true;
    }
    db.release(discard);
  }
}

async function stage(c: TenantContext, db: DbExecutor, a: TenantAgreement) {
  const shape = tenantRecordOf(a);
  if (shape.version !== 2 || !a.objectId) throw pending();
  const facts = await readFacts(db, a.envelopeId);
  assertManifestUnchanged(a, facts);
  if ((await verifiedSourceSha256(c.storage(), facts)) !== a.sourceSha256)
    throw pending();
  const last = await lastRecorded(db, a);
  if (!(await recheckStage(c, a, last.last_stage, db)).ok) throw pending();
  return last;
}
async function lastRecorded(db: DbExecutor, a: TenantAgreement) {
  const shape = tenantRecordOf(a);
  const writes = await readTenantWrites(db, a.envelopeId);
  if (
    writes.some(
      (w) =>
        isJournalStage(w.step) &&
        w.dispatch !== "rejected" &&
        w.dispatch !== "none" &&
        !w.settled,
    )
  )
    throw pending();
  const confirmed = shape.stages.filter(
    (s) => latestWrite(writes, s)?.settled === "confirmed",
  );
  const last = confirmed.at(-1);
  if (
    !last ||
    last === "completed" ||
    confirmed.some((s, i) => s !== shape.stages[i])
  )
    throw pending();
  const entry = latestWrite(writes, last)!;
  const state = entry.facts?.next_state_hash;
  if (!entry.resultId || typeof state !== "string") throw pending();
  return {
    last_stage: last,
    last_action_id: entry.resultId,
    last_state_hash: state,
  };
}
function base(
  p: Policy,
  a: TenantAgreement,
  issued: {
    last_stage: string;
    last_action_id: string;
    last_state_hash: string;
  },
): ClosureScope {
  return {
    schema,
    scope: "verified_guest_decline_or_deadline",
    grant_id: p.id,
    organization_id: a.organizationId,
    workspace_sha256: digest(a.workspaceId),
    agreement_object_id: a.objectId!,
    manifest_sha256: a.manifestSha256,
    source_sha256: a.sourceSha256,
    expires_at: Number(p.expires_at),
    issued_action_id: issued.last_action_id,
    issued_state_hash: issued.last_state_hash,
    decision: "armed",
    actor_scope: "workspace_owner",
    position: 0,
    decided_at: 0,
    actor_sha256: "",
    reason_sha256: "",
    retained_sha256: "",
    ...issued,
  };
}

async function proveOwner(
  c: TenantContext,
  owner: SenderPresence,
  a: TenantAgreement,
) {
  const proved = await proveSender(c, owner);
  if (
    proved.address !== a.ownerAddress ||
    proved.walletId !== a.walletId ||
    proved.organizationId !== a.organizationId ||
    owner.workspace.id !== a.workspaceId
  )
    throw conflict(
      "Only the owner who recorded this agreement may attest its closure.",
    );
}

/** Called only at an explicit owner Send. Pin the absolute timestamp before any
 * native request. A retry must describe exactly the same operation. */
export async function prepareClosurePolicy(
  c: TenantContext,
  owner: SenderPresence,
  a: TenantAgreement,
  expires: number,
  enabled: boolean,
) {
  if (!enabled && !(await policyFor(c.database, a.envelopeId))) return;
  if (!enabled || tenantRecordOf(a).version !== 2)
    throw conflict("Resume the original native closure policy and deadline.");
  c = await authorizeMainnetOperation(c, a, "closure_policy", agreementOperationIntent(a, { deadline: expires, maximumActions: 1 }));
  await serialized(c, a.envelopeId, async (db) => {
    await proveOwner(c, owner, a);
    await withTransaction(async (tx) => {
      if (
        !(await lockTenantEnvelope(tx, a.workspaceId, a.envelopeId)) ||
        (await envelopeFor(tx, a.envelopeId))?.status !== "draft"
      )
        throw pending();
      await tx.query(
        "insert into dual_tenant_closure_policies(envelope_id,id,expires_at,salt,native_mode) values($1,$2,$3,$4,'private-fingerprint-v1') on conflict do nothing",
        [a.envelopeId, randomUUID(), expires, randomBytes(32).toString("hex")],
      );
    }, c.database);
    const p = (await policyFor(db, a.envelopeId))!;
    if (
      Number(p.expires_at) !== expires ||
      expires <= Math.floor(c.now() / 1000)
    )
      throw conflict(
        "Resume the exact deadline already authorized for this draft.",
      );
    const issued = await stage(c, db, a);
    if (issued.last_stage !== "issued") throw pending();
    await publishEvent(c, db, owner, {
      actor: a.ownerAddress.toLowerCase(),
      scope: base(p, a, issued),
      kind: "grant",
      authorize: async () => {
        await proveOwner(c, owner, a);
        if (
          (await envelopeFor(db, a.envelopeId))?.status !== "draft" ||
          digest(await stage(c, db, a)) !== digest(issued)
        )
          throw pending();
      },
    });
  });
}
async function events(db: DbExecutor, p: Policy) {
  const grant = await readEvent(db, p.id, "grant", schema);
  if (!grant?.receipt || grant.snapshot.schema !== schema) throw pending();
  return { grant, receipt: grant.receipt };
}
async function policyMatches(
  c: TenantContext,
  db: DbExecutor,
  p: Policy,
  a: TenantAgreement,
  closed = false,
) {
  const { grant, receipt } = await events(db, p);
  const issue = latestWrite(await readTenantWrites(db, a.envelopeId), "issued");
  if (!issue?.resultId || typeof issue.facts?.next_state_hash !== "string")
    throw pending();
  const expected = base(p, a, {
    last_stage: "issued",
    last_action_id: issue.resultId,
    last_state_hash: issue.facts.next_state_hash,
  });
  if (
    digest(grant.snapshot) !==
      digest({
        ...expected,
        event: "grant",
        grant_object_id: "",
        grant_action_id: "",
      }) ||
    grant.actor !== a.ownerAddress.toLowerCase() ||
    !grant.template_id
  )
    throw pending();
  if (!closed) await proveEvent(c, grant, receipt);
  else {
    const read = await readActionLog(c, receipt.actionId),
      log = read.state === "ok" && read.data.length === 1 ? read.data[0] : null;
    const effect = log?.affected[0];
    if (
      !log ||
      log.id !== receipt.actionId ||
      log.status !== "completed" ||
      log.account?.toLowerCase() !== grant.actor ||
      log.nonce !== grant.nonce ||
      log.name !== "mint" ||
      log.params.templateId !== grant.template_id ||
      log.params.num !== 1 ||
      log.dataHash !== nativeEventDataHash(grant, workspaceNetwork(c.transport.bases)) ||
      log.affected.length !== 1 ||
      effect?.id !== receipt.objectId ||
      effect.stateChangeId !== receipt.changeId ||
      effect.nextStateHash !== receipt.stateHash
    )
      throw pending();
  }
  return { grant, receipt, expected };
}

async function retained(db: DbExecutor, p: Policy) {
  const result = await db.query(
    `select s.id,s.sign_order,s.signed_at,f.id as field,f.value,f.input_method,f.image_key,f.checked,f.submitted_at
    from signers s left join fields f on f.signer_id=s.id where s.envelope_id=$1 and s.status='signed'
    order by s.sign_order,s.id,f.id`,
    [p.envelope_id],
  );
  return digest([p.salt, result.rows]);
}
async function noWithdrawal(db: DbExecutor, id: string) {
  if (
    (
      await queryOne<{ held: boolean }>(
        db,
        "select dual_tenant_withdrawal_held($1) as held",
        [id],
      )
    )?.held
  )
    throw conflict("This agreement is being withdrawn.");
}
export async function checkGuestClosure(
  c: TenantContext | null,
  db: DbExecutor,
  envelopeId: string,
  signerId: string,
  tokenHash: string,
  verified: boolean,
  now: number,
) {
  const p = await policyFor(db, envelopeId);
  if (!p) return false;
  if (!c || !verified || p.intent || now >= Number(p.expires_at))
    throw conflict("This verified signing turn is no longer available.");
  await db.query("select dual_tenant_withdrawal_lock($1)", [envelopeId]);
  await noWithdrawal(db, envelopeId);
  const a = await readTenantAgreement(db, envelopeId),
    e = await envelopeFor(db, envelopeId);
  if (
    !a ||
    e?.status !== "sent" ||
    Number(e.expires_at) !== Number(p.expires_at)
  )
    throw pending();
  const i = await queryOne<{
    position: number;
    predecessor_step: string;
    predecessor_action_id: string;
  }>(
    db,
    "select position,predecessor_step,predecessor_action_id from dual_tenant_invitations where envelope_id=$1 and signer_id=$2 and token_sha256=$3",
    [envelopeId, signerId, tokenHash],
  );
  const verification = await queryOne(
    db,
    `select 1 from audit_events v join signers s on s.id=$2 and s.envelope_id=v.envelope_id
    where v.envelope_id=$1 and v.event='verified' and v.actor_type='signer' and v.actor_email=s.email
    and v.metadata->>'signerId'=s.id and v.metadata->>'method'='email_code' and v.sequence is not null limit 1`,
    [envelopeId, signerId],
  );
  if (!verification || !(await verifyAuditChain(envelopeId, db)).ok)
    throw conflict("Verify the email code for this signing turn first.");
  if (!i) throw pending();
  const prev = (await readTenantWrites(db, envelopeId)).find(
    (w) =>
      w.step === i.predecessor_step &&
      w.settled === "confirmed" &&
      w.resultId === i.predecessor_action_id,
  );
  if (!prev) throw pending();
  const facts = await readFacts(db, envelopeId);
  assertManifestUnchanged(a, facts);
  if ((await verifiedSourceSha256(c.storage(), facts)) !== a.sourceSha256)
    throw pending();
  const last = await lastRecorded(db, a),
    check = await recheckStage(c, a, last.last_stage, db);
  if (!check.ok && check.definite)
    throw conflict(
      "The original agreement no longer matches its recorded stage.",
    );
  try {
    await policyMatches(c, db, p, a);
  } catch (error) {
    if (error instanceof TenantError && error.code === "dual_unavailable")
      return "held";
    throw error;
  }
  return check.ok ? "verified" : "held";
}
export async function captureGuestClosure(
  db: DbExecutor,
  id: string,
  signer: string,
  position: number,
  reason: string,
  audit: string,
  at: number,
  held: boolean,
) {
  const p = await policyFor(db, id);
  if (!p || p.intent) throw pending();
  const a = await readTenantAgreement(db, id);
  if (!a) throw pending();
  const intent: Intent = {
    last: await lastRecorded(db, a),
    kind: "declined",
    at,
    signer,
    position,
    audit,
    reasonHash: digest([p.salt, reason]),
    retainedHash: await retained(db, p),
  };
  if (
    !(
      await db.query(
        "update dual_tenant_closure_policies set intent=$2,held_at=$3 where envelope_id=$1 and intent is null",
        [id, intent, held ? at * 1000 : null],
      )
    ).rowCount
  )
    throw pending();
}
export async function captureExpiry(c: TenantContext, a: TenantAgreement) {
  const p = await policyFor(c.database, a.envelopeId);
  if (!p || p.intent || Number(p.expires_at) > Math.floor(c.now() / 1000))
    return;
  for (const write of await readTenantWrites(c.database, a.envelopeId)) {
    if (
      isJournalStage(write.step) &&
      !write.settled &&
      write.dispatch !== "none" &&
      write.dispatch !== "rejected"
    ) {
      await settleWithin({ ...c, settleDelaysMs: [] }, a, write.step);
    }
  }
  await withTransaction(async (tx) => {
    await lockTenantEnvelope(tx, a.workspaceId, a.envelopeId);
    await tx.query("select dual_tenant_withdrawal_lock($1)", [a.envelopeId]);
    await noWithdrawal(tx, a.envelopeId);
    const e = await envelopeFor(tx, a.envelopeId);
    if (e?.status !== "sent" || Number(e.expires_at) !== Number(p.expires_at))
      return;
    const intent: Intent = {
      last: await lastRecorded(tx, a),
      kind: "expired",
      at: Number(p.expires_at),
      signer: null,
      position: 0,
      audit: null,
      reasonHash: digest([p.salt, "deadline_elapsed"]),
      retainedHash: await retained(tx, p),
    };
    await tx.query(
      "update dual_tenant_closure_policies set intent=$2 where envelope_id=$1 and intent is null",
      [p.envelope_id, intent],
    );
  }, c.database);
}

async function closureScope(
  c: TenantContext,
  db: DbExecutor,
  p: Policy,
  a: TenantAgreement,
  dispatched: boolean,
) {
  const intent = p.intent,
    e = await envelopeFor(db, p.envelope_id);
  if (
    !intent ||
    Number(e?.expires_at) !== Number(p.expires_at) ||
    !(await verifyAuditChain(p.envelope_id, db)).ok ||
    (await retained(db, p)) !== intent.retainedHash
  )
    throw pending();
  await noWithdrawal(db, p.envelope_id);
  if (intent.kind === "declined") {
    const proof = await queryOne<{
      reason: string;
      position: number;
      at: number;
      email: string;
      event_email: string;
      metadata: { signerId: string; reason?: string };
    }>(
      db,
      `select s.decline_reason as reason,s.sign_order as position,s.declined_at as at,s.email,v.actor_email as event_email,v.metadata
       from signers s join audit_events v on v.envelope_id=s.envelope_id and v.event='declined' and v.actor_type='signer'
       where s.envelope_id=$1 and s.id=$2 and s.status='declined' and v.id=$3`,
      [p.envelope_id, intent.signer, intent.audit],
    );
    if (
      e?.status !== "declined" ||
      !proof ||
      proof.position !== intent.position ||
      Number(proof.at) !== intent.at ||
      intent.at >= p.expires_at ||
      proof.email !== proof.event_email ||
      proof.metadata.signerId !== intent.signer ||
      (proof.metadata.reason ?? "") !== (proof.reason ?? "") ||
      digest([p.salt, proof.reason ?? ""]) !== intent.reasonHash
    )
      throw pending();
  } else if (
    e?.status !== "sent" ||
    intent.at !== Number(p.expires_at) ||
    intent.at > Math.floor(c.now() / 1000)
  )
    throw pending();
  const { expected, grant, receipt } = await policyMatches(
    c,
    db,
    p,
    a,
    dispatched,
  );
  const last = await stage(c, db, a);
  if (digest(last) !== digest(intent.last)) throw pending();
  const scope: ClosureScope = {
    ...expected,
    ...last,
    decision: intent.kind,
    actor_scope:
      intent.kind === "declined" ? "verified_guest" : "owner_approved_deadline",
    position: intent.position,
    decided_at: intent.at,
    actor_sha256: digest([p.salt, intent.signer, intent.audit, intent.kind]),
    reason_sha256: intent.reasonHash,
    retained_sha256: intent.retainedHash,
  };
  return { scope, grant, receipt };
}

/** Read-only without the exact owner's express confirmation. The ordinary
 * agreement background key is class-wide and is never used for closure. */
export async function settleClosure(
  c: TenantContext,
  a: TenantAgreement,
  owner?: { presence: SenderPresence; digest: string },
) {
  return serialized(c, a.envelopeId, async (db) => {
    const p = await policyFor(db, a.envelopeId);
    if (!p?.intent) throw conflict("There is no captured closure to attest.");
    const saved = await readEvent(db, p.id, "revoke", schema),
      dispatched = saved?.nonce != null;
    if (!owner && !dispatched) return null;
    if (owner) c = await authorizeMainnetOperation(c, a, "closure_attestation", agreementOperationIntent(a, { review: owner.digest, maximumActions: 1 }));
    if (owner) {
      await proveOwner(c, owner.presence, a);
      if (owner.digest !== digest(p.intent))
        throw conflict(
          "The reviewed closure or owner changed. Refresh this agreement.",
        );
    }
    const { scope, grant, receipt } = await closureScope(
      c,
      db,
      p,
      a,
      dispatched,
    ).catch(async (error) => {
      await db.query(
        "update dual_tenant_closure_policies set held_at=$2 where envelope_id=$1",
        [p.envelope_id, c.now()],
      );
      throw error;
    });
    const expected = {
      ...scope,
      event: "revoke",
      grant_object_id: receipt.objectId,
      grant_action_id: receipt.actionId,
    };
    if (
      saved &&
      (digest(saved.snapshot) !== digest(expected) ||
        saved.actor !== a.ownerAddress.toLowerCase())
    )
      throw pending();
    let proof;
    if (saved?.receipt) {
      await proveEvent(c, saved, saved.receipt, receipt);
      proof = saved.receipt;
    } else if (saved && dispatched)
      proof = await reconcileNativeEvent(c, db, saved, receipt);
    else if (owner)
      proof = await publishEvent(c, db, owner.presence, {
        actor: a.ownerAddress.toLowerCase(),
        scope,
        kind: "revoke",
        grant,
        authorize: async () => {
          await proveOwner(c, owner.presence, a);
          const fresh = await closureScope(c, db, p, a, false);
          if (digest(fresh.scope) !== digest(scope)) throw pending();
        },
      });
    if (!proof) return null;
    if (!p.confirmed_at || p.held_at)
      await db.query(
        "update dual_tenant_closure_policies set confirmed_at=coalesce(confirmed_at,$2),held_at=null where envelope_id=$1",
        [p.envelope_id, c.now()],
      );
    return proof;
  });
}

export async function closureView(
  db: DbExecutor,
  envelopeId: string,
  owner = false,
) {
  const p = await policyFor(db, envelopeId);
  if (!p) return null;
  const grant = await readEvent(db, p.id, "grant", schema);
  const close = await readEvent(db, p.id, "revoke", schema);
  const reason =
    owner && p.intent?.kind === "declined"
      ? await queryOne<{ decline_reason: string | null }>(
          db,
          "select decline_reason from signers where envelope_id=$1 and id=$2",
          [envelopeId, p.intent.signer],
        )
      : null;
  return {
    deadline: Number(p.expires_at),
    kind: p.intent?.kind ?? null,
    position: p.intent?.position ?? 0,
    reason: reason?.decline_reason ?? null,
    lastStage: p.intent?.last.last_stage ?? null,
    lastAction: p.intent?.last.last_action_id ?? null,
    review: p.intent ? digest(p.intent) : null,
    policy: grant?.receipt?.objectId ?? null,
    // Legacy policies retain their original public closure scope; freshly
    // armed policies expose one opaque native fingerprint instead.
    privateFingerprint: p.native_mode === "private-fingerprint-v1",
    state: p.confirmed_at
      ? "confirmed"
      : close?.nonce != null
        ? "checking"
        : p.intent
          ? p.held_at
            ? "held"
            : "awaiting_owner"
          : grant?.receipt
            ? "armed"
            : "preparing",
    receipt: p.confirmed_at ? (close?.receipt ?? null) : null,
    observedAt: p.confirmed_at,
  };
}
export async function guestClosure(c: TenantContext | null, token: string) {
  if (!c) return null;
  const r = await queryOne<{ envelope_id: string }>(
    c.database,
    `select p.envelope_id from dual_tenant_invitations i
    join dual_tenant_closure_policies p using(envelope_id) join envelopes e on e.id=p.envelope_id
    where i.token_sha256=$1 and (p.intent is not null or (e.status='sent' and p.expires_at<=$2))
      and not dual_tenant_withdrawal_held(e.id)`,
    [hashOpaqueToken(token), Math.floor(c.now() / 1000)],
  );
  if (!r) return null;
  const a = await readTenantAgreement(c.database, r.envelope_id);
  if (!a) return null;
  const v = await closureView(c.database, r.envelope_id);
  if (!v) return null;
  if (v.state === "confirmed" && !(await settleClosure(c, a).catch(() => null))) {
    return { kind: v.kind, state: "checking" };
  }
  return {
    kind: v.kind ?? "expired",
    state: v.state === "armed" ? "awaiting_owner" : v.state,
  };
}
