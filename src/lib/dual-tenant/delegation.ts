import {
  reviewReminderFees,
  stopReminderFees,
} from "./reminder-fee-authority.ts";
import {
  queryMany,
  queryOne,
  sessionPoolFor,
  type DbExecutor,
} from "../db/connection.ts";
import { buildReminderEmail } from "../reminders.ts";
import { readGuestQuote } from "../dual-contracts/guest-quote.ts";
import { recordEmailSent } from "../services/audit.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { signingUrlFor } from "../services/signing-links.ts";
import { getBranding } from "../settings.ts";
import {
  assertManifestUnchanged,
  readFacts,
  verifiedSourceSha256,
} from "./agreement.ts";
import {
  proveApprover,
  requireRosterApprover,
  type ApproverPresence,
} from "./approvers.ts";
import {
  proveSender,
  type SenderPresence,
  type ViewerPresence,
} from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { deriveInvitationToken } from "./crypto.ts";
import {
  digest,
  pending,
  proveEvent,
  publishEvent,
  readEvent,
  type NativeReceipt,
  type Scope,
} from "./delegation-native.ts";
import { lockTenantEnvelope, requireTenantEnvelope } from "./draft.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { recheckStage } from "./record.ts";
import { isJournalStage } from "./snapshot.ts";
import {
  approvalClearSql,
  latestWrite,
  readOwnTenantAgreement,
  readTenantWrites,
  type TenantAgreement,
} from "./store.ts";

type Grant = {
  id: string;
  envelope_id: string;
  workspace_id: string;
  member_id: string;
  wallet_id: string;
  member_label: string;
  position: number;
  signer_id: string;
  scope: Scope;
  revoke_requested: boolean;
  revoked: boolean;
  delivery: "ready" | "unknown" | "sent";
};
export type InvitationTarget = {
  requiresCode: boolean;
  predecessor_step: string;
  predecessor_action_id: string;
  position: number;
  id: string;
  email: string;
  name: string;
  title: string;
  token_nonce: string;
  token_sha256: string;
  expires: number;
};
const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);
const conflict = (message: string) => new TenantError("conflict", message, 409);
const denied = () =>
  new TenantError(
    "forbidden",
    "This account has no authority for that reminder.",
    403,
  );
const oneDay = 86400;
const nowSeconds = (c: TenantContext) => Math.floor(c.now() / 1000);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const listInvitationTargets = (
  db: DbExecutor,
  envelope: string,
  now: number,
  heldHash: string | null = null,
) =>
  queryMany<InvitationTarget>(
    db,
    `
  select i.position, s.require_email_code AS "requiresCode", i.predecessor_step, i.predecessor_action_id, s.id, s.email, s.name, e.title, i.token_nonce, i.token_sha256,
      least(e.expires_at,s.signing_token_expires_at) as expires
  from dual_tenant_invitations i join envelopes e on e.id=i.envelope_id
  join signers s on s.envelope_id=e.id and s.id=i.signer_id
  where e.id=$1 and e.status='sent' and e.tenant_record_version=2 and i.state='sent' and i.message_id is not null
    and s.role='signer' and s.status='notified' and s.signed_at is null and s.sign_order=i.position
    and (($3::text is null and s.signing_token_hash=i.token_sha256) or (s.signing_token_hash is null and i.token_sha256=$3)) and s.signing_token_expires_at > $2
    and (e.expires_at is null or e.expires_at > $2) and not dual_tenant_withdrawal_held(e.id)
    and ${approvalClearSql("e.id")}
  order by i.position`,
    [envelope, now, heldHash],
  );
const readGrant = (
  db: DbExecutor,
  workspace: string,
  envelope: string,
  id: string,
) =>
  queryOne<Grant>(
    db,
    "select * from dual_tenant_reminder_grants where workspace_id=$1 and envelope_id=$2 and id=$3",
    [workspace, envelope, id],
  );

export async function verifyInvitationSource(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
) {
  const record = tenantRecordOf(a);
  if (!a.objectId || record.version !== 2)
    throw conflict(
      "Only a recorded version 2 agreement supports reminder delegation.",
    );
  const facts = await readFacts(db, a.envelopeId);
  assertManifestUnchanged(a, facts);
  if ((await verifiedSourceSha256(c.storage(), facts)) !== a.sourceSha256)
    throw pending();
  const writes = await readTenantWrites(db, a.envelopeId);
  if (
    writes.some(
      (w) => isJournalStage(w.step) && !w.settled && w.dispatch !== "rejected",
    )
  )
    throw pending();
  const stages = record.stages.map((s) => ({
    stage: s,
    write: latestWrite(writes, s),
  }));
  const confirmed = stages.filter((s) => s.write?.settled === "confirmed");
  const last = confirmed.at(-1),
    stateHash = last?.write?.facts?.next_state_hash;
  if (
    !last?.write?.resultId ||
    typeof stateHash !== "string" ||
    !stateHash ||
    stages[confirmed.length - 1]?.stage !== last.stage ||
    !(await recheckStage(c, a, last.stage, db)).ok
  )
    throw pending();
  return {
    agreement_action_id: last.write.resultId,
    agreement_state_hash: stateHash,
  };
}

export function invitationSigningUrl(
  c: TenantContext,
  envelopeId: string,
  t: InvitationTarget,
) {
  const token = deriveInvitationToken(c.key, {
    envelopeId,
    nonce: t.token_nonce,
    position: t.position,
    signerId: t.id,
  });
  if (hashOpaqueToken(token) !== t.token_sha256)
    throw conflict("The original invitation link could not be verified.");
  return signingUrlFor(token);
}

async function exactTarget(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
  g: Grant,
) {
  const t = (await listInvitationTargets(db, a.envelopeId, nowSeconds(c))).find(
    (t) => t.position === g.position && t.id === g.signer_id,
  );
  const s = g.scope;
  if (!t || s.expires_at <= nowSeconds(c) || t.expires < s.expires_at)
    throw conflict(
      "The reminder has expired or its recipient no longer has an active invitation.",
    );
  if (
    s.grant_id !== g.id ||
    s.position !== g.position ||
    s.scope !== "one_recipient_reminder" ||
    s.organization_id !== a.organizationId ||
    s.workspace_sha256 !== digest(a.workspaceId) ||
    s.agreement_object_id !== a.objectId ||
    s.manifest_sha256 !== a.manifestSha256 ||
    s.source_sha256 !== a.sourceSha256 ||
    s.member_sha256 !== digest([g.id, g.member_id, g.wallet_id]) ||
    s.recipient_sha256 !== digest([g.id, t.id, t.token_sha256])
  )
    throw pending();
  const stage = await verifyInvitationSource(c, db, a);
  if (
    stage.agreement_action_id !== s.agreement_action_id ||
    stage.agreement_state_hash !== s.agreement_state_hash
  )
    throw conflict(
      "This agreement has advanced since the grant. Its owner can revoke it and grant a reminder for the current stage.",
    );
  return { target: t, url: invitationSigningUrl(c, a.envelopeId, t) };
}

export async function withInvitationControlLock<T>(
  c: Pick<TenantContext, "database">,
  envelopeId: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const client = await sessionPoolFor(c.database).connect();
  let acquired = false;
  let reusable = false;
  const key = "signudoc:reminder:" + envelopeId;
  try {
    const lock = await queryOne<{ ok: boolean }>(
      client,
      "select pg_try_advisory_lock(hashtextextended($1,0)) as ok",
      [key],
    );
    if (lock?.ok !== true) {
      reusable = lock?.ok === false;
      throw conflict(
        "Another invitation change is in progress. Refresh and try again.",
      );
    }
    acquired = true;
    return await run(client);
  } finally {
    if (acquired) {
      try {
        const unlock = await queryOne<{ ok: boolean }>(
          client,
          "select pg_advisory_unlock(hashtextextended($1,0)) as ok",
          [key],
        );
        reusable = unlock?.ok === true;
      } catch {
        // Closing the physical connection releases a lock whose outcome is unknown.
      }
      if (!reusable) {
        console.error(
          "[db] Discarding an invitation connection after an unconfirmed unlock.",
        );
      }
    }
    client.release(!reusable);
  }
}
export async function invitationAgreementFor(
  db: DbExecutor,
  p: SenderPresence,
  envelope: string,
) {
  await requireTenantEnvelope(db, p.workspace.id, envelope);
  const a = await readOwnTenantAgreement(db, p.workspace.id, envelope);
  if (!a?.objectId || a.organizationId !== p.workspace.organizationId)
    throw conflict("This agreement has no recorded Dual object.");
  return a;
}
export async function proveInvitationOwner(
  c: TenantContext,
  p: SenderPresence,
  a: TenantAgreement,
) {
  const owner = await proveSender(c, p);
  if (
    owner.address !== a.ownerAddress ||
    owner.organizationId !== a.organizationId ||
    owner.walletId !== a.walletId
  )
    throw denied();
}
async function knownGrant(db: DbExecutor, g: Grant, owner: string) {
  const event = await readEvent(db, g.id, "grant");
  if (
    !event?.receipt ||
    event.actor !== owner ||
    event.snapshot.event !== "grant" ||
    event.snapshot.grant_object_id ||
    event.snapshot.grant_action_id
  )
    throw pending();
  if (
    digest(event.snapshot) !==
    digest({
      ...g.scope,
      event: "grant",
      grant_object_id: "",
      grant_action_id: "",
    })
  )
    throw pending();
  return { event, receipt: event.receipt };
}

/** Origin, JSON limits and role-specific session validation are supplied by the workspace route. */
export async function manageDelegation(
  c: TenantContext,
  p: SenderPresence,
  envelope: string,
  body: Record<string, unknown>,
) {
  const { mainnetReviewSha256, ...requestBody } = body;
  body = requestBody;
  const grantId = body.grantId;
  if (
    body.confirm !== true ||
    typeof grantId !== "string" ||
    !uuid.test(grantId)
  )
    throw invalid("Confirm the named delegation.");
  const grant = body.action === "grant";
  if (
    (!grant && body.action !== "revoke") ||
    Object.keys(body).some(
      (k) =>
        !(
          grant
            ? ["action", "grantId", "confirm", "walletId", "position"]
            : ["action", "grantId", "confirm"]
        ).includes(k),
    )
  )
    throw invalid("Unknown delegation action or fields.");
  return withInvitationControlLock(c, envelope, async (db) => {
    const a = await invitationAgreementFor(db, p, envelope);
    await proveInvitationOwner(c, p, a);
    let g = await readGrant(db, p.workspace.id, envelope, grantId);
    if (!grant) {
      if (!g) throw denied();
      // Stops new exercise even if Dual becomes unavailable during revocation.
      await db.query(
        "update dual_tenant_reminder_grants set revoke_requested=true where id=$1",
        [g.id],
      );
      await stopReminderFees(c, p.workspace.id, g.scope);
      const first = await readEvent(db, g.id, "grant");
      if (!first?.receipt && first?.nonce == null) {
        // No mint was submitted. A template alone confers no authority.
        await db.query(
          "update dual_tenant_reminder_grants set revoked=true where id=$1",
          [g.id],
        );
        return;
      }
      const feeReview = await reviewReminderFees(
        c,
        p,
        g.scope,
        "revoke",
        mainnetReviewSha256,
      );
      if (feeReview) return { mainnetReview: feeReview };
      if (!first?.receipt) {
        // A mint may have been accepted. Reconcile its saved nonce before revoking it.
        await publishEvent(c, db, p, {
          actor: a.ownerAddress,
          kind: "grant",
          scope: g.scope,
        });
      }
      const verified = await knownGrant(db, g, a.ownerAddress);
      if ((await readEvent(db, g.id, "revoke"))?.nonce == null && !g.revoked)
        await proveEvent(c, verified.event, verified.receipt);
      await publishEvent(c, db, p, {
        actor: a.ownerAddress,
        scope: g.scope,
        kind: "revoke",
        grant: verified.event,
      });
      await db.query(
        "update dual_tenant_reminder_grants set revoked=true where id=$1",
        [g.id],
      );
      return;
    }
    if (typeof body.walletId !== "string" || !Number.isInteger(body.position))
      throw invalid("Select the member and the guest.");
    const member = await requireRosterApprover(c, p, body.walletId);
    if (
      g &&
      (g.revoke_requested ||
        g.wallet_id !== member.walletId ||
        g.member_id !== member.memberId ||
        g.position !== body.position)
    )
      throw conflict("This grant request was already used.");
    if (!g) {
      const t = (await listInvitationTargets(db, envelope, nowSeconds(c))).find(
        (t) => t.position === body.position,
      );
      if (!t)
        throw conflict("This recipient has no current delivered invitation.");
      invitationSigningUrl(c, envelope, t);
      const stage = await verifyInvitationSource(c, db, a);
      const scope: Scope = {
        schema: "signudoc-agreement-reminder-v1",
        scope: "one_recipient_reminder",
        grant_id: grantId,
        organization_id: a.organizationId,
        workspace_sha256: digest(a.workspaceId),
        agreement_object_id: a.objectId!,
        manifest_sha256: a.manifestSha256,
        source_sha256: a.sourceSha256,
        position: t.position,
        expires_at: Math.min(t.expires, nowSeconds(c) + oneDay),
        member_sha256: digest([grantId, member.memberId, member.walletId]),
        recipient_sha256: digest([grantId, t.id, t.token_sha256]),
        ...stage,
      };
      await db.query(
        `insert into dual_tenant_reminder_grants(id,envelope_id,workspace_id,member_id,wallet_id,member_label,signer_id,position,scope,created_at)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) on conflict do nothing`,
        [
          grantId,
          envelope,
          p.workspace.id,
          member.memberId,
          member.walletId,
          member.label,
          t.id,
          t.position,
          scope,
          c.now(),
        ],
      );
      g = await readGrant(db, p.workspace.id, envelope, grantId);
      if (!g) throw conflict("An existing delegation must be revoked first.");
    }
    const selected = g;
    async function authorizeGrant() {
      await proveInvitationOwner(c, p, a);
      await requireRosterApprover(c, p, selected.wallet_id, selected.member_id);
      await exactTarget(c, db, a, selected);
    }
    await authorizeGrant();
    const feeReview = await reviewReminderFees(
      c,
      p,
      g.scope,
      "grant",
      mainnetReviewSha256,
    );
    if (feeReview) return { mainnetReview: feeReview };
    await publishEvent(c, db, p, {
      authorize: authorizeGrant,
      actor: a.ownerAddress,
      scope: g.scope,
      kind: "grant",
    });
  });
}

async function runReminderCommand(
  c: TenantContext,
  p: ApproverPresence,
  envelope: string,
  body: Record<string, unknown>,
  delivery: "enabled" | "disabled",
) {
  if (
    body.action !== "remind" ||
    body.confirm !== true ||
    typeof body.grantId !== "string" ||
    !uuid.test(body.grantId) ||
    Object.keys(body).some((k) => !["action", "grantId", "confirm"].includes(k))
  )
    throw invalid("Confirm this one reminder.");
  const id = body.grantId;
  const handoff =
    delivery === "enabled" ? { branding: await getBranding() } : null;
  return withInvitationControlLock(c, envelope, async (db) => {
    const a = await invitationAgreementFor(db, p, envelope);
    const g = await readGrant(db, p.workspace.id, envelope, id);
    if (!g || g.revoke_requested || g.wallet_id !== p.session.row.walletId)
      throw denied();
    if (g.delivery !== "ready")
      throw conflict(
        g.delivery === "sent"
          ? "This reminder was already sent."
          : "Delivery is unconfirmed. This reminder cannot be sent again.",
      );
    const memberProof = () =>
      proveApprover(c, p, {
        issuerAddress: a.ownerAddress,
        memberId: g.member_id,
        walletId: g.wallet_id,
      });
    const member = await memberProof();
    const grant = await knownGrant(db, g, a.ownerAddress);
    await proveEvent(c, grant.event, grant.receipt);
    const { target: grantedTarget } = await exactTarget(c, db, a, g);
    // The authorization check has no handoff. Even a fully authorized command
    // stops before the exercise record, delivery claim, audit entry and mail.
    if (!handoff) return;
    const quoteVersion = await readGuestQuote(
      db,
      envelope,
      grantedTarget.title,
      c.storage,
    );
    await publishEvent(c, db, p, {
      authorize: async () => {
        if ((await memberProof()).address !== member.address) throw denied();
        await proveEvent(c, grant.event, grant.receipt);
        await exactTarget(c, db, a, g);
      },
      actor: member.address,
      kind: "exercise",
      scope: g.scope,
      grant: grant.event,
    });
    const exercise = await readEvent(db, g.id, "exercise");
    if (!exercise?.receipt) throw pending();
    const service = c.email();
    // Crash before or during provider handoff leaves an explicitly uncertain delivery.
    await db.query(
      "update dual_tenant_reminder_grants set delivery='unknown' where id=$1 and delivery='ready'",
      [g.id],
    );
    let attempted = false;
    await db.query("begin");
    try {
      const held = await lockTenantEnvelope(db, p.workspace.id, envelope);
      if (!held) throw denied();
      await db.query("select dual_tenant_withdrawal_lock($1)", [envelope]);
      const proof = await memberProof();
      if (proof.address !== member.address) throw denied();
      await proveEvent(c, grant.event, grant.receipt);
      await proveEvent(c, exercise, exercise.receipt);
      const { target, url } = await exactTarget(c, db, a, g);
      if (g.scope.expires_at <= nowSeconds(c))
        throw conflict("This reminder grant has expired.");
      const message = buildReminderEmail({
        branding: handoff.branding,
        envelopeId: envelope,
        envelopeTitle: target.title,
        quoteVersion,
        expiresAt: held.expiresAt,
        kind: "manual",
        senderName: g.member_label,
        signerEmail: target.email,
        signerName: target.name,
        signingUrl: url,
      });
      attempted = true;
      const response = await service.send(message, {
        idempotencyKey: "signudoc-reminder-" + g.id,
      });
      if (
        !response.messageId ||
        response.rejected.length ||
        !response.accepted.includes(target.email)
      )
        throw conflict("The mail provider did not confirm this delivery.");
      await db.query(
        "update dual_tenant_reminder_grants set delivery='sent',message_id=$2 where id=$1",
        [g.id, response.messageId],
      );
      await db.query("update signers set last_nudged_at=$2 where id=$1", [
        target.id,
        nowSeconds(c),
      ]);
      await recordEmailSent(
        {
          envelopeId: envelope,
          signerId: target.id,
          recipient: target.email,
          messageId: response.messageId,
          template: "manual_nudge",
        },
        db,
      );
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      if (!attempted) {
        await db.query(
          "update dual_tenant_reminder_grants set delivery='ready' where id=$1 and delivery='unknown'",
          [g.id],
        );
        throw error;
      }
      throw conflict(
        "Reminder delivery is unconfirmed. SignuDoc will not send it again.",
      );
    }
  });
}

export function exerciseDelegation(
  c: TenantContext,
  p: ApproverPresence,
  envelope: string,
  body: Record<string, unknown>,
) {
  return runReminderCommand(c, p, envelope, body, "enabled");
}

export function checkReminderWithoutDelivery(
  c: TenantContext,
  p: ApproverPresence,
  envelope: string,
  body: Record<string, unknown>,
) {
  return runReminderCommand(c, p, envelope, body, "disabled");
}

export type DelegationView = {
  targets: { name: string; position: number }[];
  grant: null | {
    id: string;
    member: string;
    walletId: string;
    position: number;
    expiresAt: number;
    status:
      | "confirming"
      | "active"
      | "revoking"
      | "revoked"
      | "unavailable"
      | "expired"
      | "cancelled";
    delivery: Grant["delivery"];
    canExercise: boolean;
    receipt: NativeReceipt | null;
    exercise: NativeReceipt | null;
    revocation: NativeReceipt | null;
  };
};
export async function delegationView(
  c: TenantContext,
  p: ViewerPresence,
  envelope: string,
): Promise<DelegationView> {
  await requireTenantEnvelope(c.database, p.workspace.id, envelope);
  const targets = await listInvitationTargets(
    c.database,
    envelope,
    nowSeconds(c),
  );
  const g = await queryOne<Grant>(
    c.database,
    `select * from dual_tenant_reminder_grants where workspace_id=$1 and envelope_id=$2
    order by revoked asc, created_at desc,id desc limit 1`,
    [p.workspace.id, envelope],
  );
  const options =
    p.role === "owner"
      ? targets.map(({ name, position }) => ({ name, position }))
      : [];
  if (!g || (p.role === "member" && p.session.row.walletId !== g.wallet_id))
    return { targets: options, grant: null };
  const [grant, exercise, revoke] = await Promise.all(
    (["grant", "exercise", "revoke"] as const).map((kind) =>
      readEvent(c.database, g.id, kind),
    ),
  );
  let status: NonNullable<DelegationView["grant"]>["status"] = g.revoked
    ? grant?.receipt
      ? "revoked"
      : "cancelled"
    : g.revoke_requested
      ? "revoking"
      : grant?.receipt
        ? "active"
        : "confirming";
  if (status === "active" || status === "revoked") {
    try {
      const a = await readOwnTenantAgreement(
        c.database,
        p.workspace.id,
        envelope,
      );
      if (!a || !grant?.receipt) throw pending();
      const original = await knownGrant(c.database, g, a.ownerAddress);
      if (status === "revoked") {
        if (!revoke?.receipt || revoke.actor !== a.ownerAddress)
          throw pending();
        await proveEvent(c, revoke, revoke.receipt, original.receipt);
      } else {
        await proveEvent(c, original.event, original.receipt);
        if (nowSeconds(c) >= g.scope.expires_at) status = "expired";
        else if (g.delivery === "ready") await exactTarget(c, c.database, a, g);
      }
    } catch {
      status = "unavailable";
    }
  }
  return {
    targets: options,
    grant: {
      id: g.id,
      member: g.member_label,
      walletId: g.wallet_id,
      position: g.position,
      expiresAt: g.scope.expires_at,
      status,
      delivery: g.delivery,
      canExercise:
        p.role === "member" &&
        p.session.row.walletId === g.wallet_id &&
        status === "active" &&
        g.delivery === "ready" &&
        nowSeconds(c) < g.scope.expires_at &&
        targets.some((t) => t.id === g.signer_id && t.position === g.position),
      receipt: grant?.receipt ?? null,
      exercise: exercise?.receipt ?? null,
      revocation: revoke?.receipt ?? null,
    },
  };
}
