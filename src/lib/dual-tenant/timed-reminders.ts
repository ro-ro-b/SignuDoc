import {
  reviewReminderFees,
  stopReminderFees,
} from "./reminder-fee-authority.ts";
import { z } from "zod";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import type { SenderPresence, ViewerPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import {
  digest,
  pending,
  proveEvent,
  publishEvent,
  readEvent,
  type TimerScope,
} from "./delegation-native.ts";
import {
  invitationAgreementFor,
  listInvitationTargets,
  proveInvitationOwner,
  withInvitationControlLock,
} from "./delegation.ts";
import { requireTenantEnvelope } from "./draft.ts";
import { checkInvitationTurn } from "./link-controls.ts";
import { TenantError } from "./protocol.ts";
import { readOwnTenantAgreement, type TenantAgreement } from "./store.ts";

const schema = "signudoc-timed-reminder-v1";
const request = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("schedule"),
    id: z.uuid(),
    confirm: z.literal(true),
    position: z.number().int().min(1).max(10),
    review: z.string().regex(/^[a-f0-9]{64}$/),
    dueAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    action: z.enum(["revoke", "check"]),
    id: z.uuid(),
    confirm: z.literal(true),
  }),
]);
export const timerSeconds = (c: TenantContext) => Math.floor(c.now() / 1000);
const conflict = (message: string) => new TenantError("conflict", message, 409);
export type ReminderTimer = {
  id: string;
  workspace_id: string;
  envelope_id: string;
  signer_id: string;
  position: number;
  scope: TimerScope;
  due_at: number;
  expires_at: number;
  state: "confirming" | "scheduled" | "expired" | "stopped" | "leased" | "sent";
  revoke_requested: boolean;
  revoked: boolean;
  reason: string | null;
  message_id: string | null;
  provider_source: string | null;
  target_sealed: Buffer | null;
  lookup_attempts: number;
  next_check: number;
  execution: {
    policy: {
      objectId: string;
      actionId: string;
      changeId: string;
      stateHash: string;
    };
    agreementAction: string;
    agreementObject: string;
    agreementState: string;
    turnAction: string;
    nativeWrites: 0;
    scopeSha256: string;
    recipientSha256: string;
    dueAt: number;
    expiresAt: number;
    checkedAt: number;
    operationId: string;
  } | null;
};
export const readTimer = (db: DbExecutor, id: string) =>
  queryOne<ReminderTimer>(
    db,
    "select * from dual_tenant_reminder_timers where id=$1",
    [id],
  );
function bindings(
  a: TenantAgreement,
  turn: Awaited<ReturnType<typeof checkInvitationTurn>>,
) {
  const { target, source } = turn;
  return {
    organization_id: a.organizationId,
    workspace_sha256: digest(a.workspaceId),
    agreement_object_id: a.objectId!,
    manifest_sha256: a.manifestSha256,
    source_sha256: a.sourceSha256,
    ...source,
    position: target.position,
    turn_action_id: target.predecessor_action_id,
    invitation_expires_at: Number(target.expires),
    recipient_sha256: digest([
      target.id,
      target.token_sha256,
      target.name,
      target.email,
    ]),
  };
}
function expectedScope(
  t: ReminderTimer,
  binding: ReturnType<typeof bindings>,
): TimerScope {
  return {
    schema,
    scope: "send_one_reminder",
    grant_id: t.id,
    ...binding,
    review_sha256: digest(binding),
    due_at: Number(t.due_at),
    expires_at: Number(t.expires_at),
    revoke_policy: "owner_until_handoff",
  };
}
export async function exactTimedTurn(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
  t: ReminderTimer,
) {
  const turn = await checkInvitationTurn(c, db, a, t.position);
  if (
    turn.target.id !== t.signer_id ||
    digest(t.scope) !== digest(expectedScope(t, bindings(a, turn)))
  ) {
    throw conflict("The invitation or agreement stage changed.");
  }
  return turn;
}
export async function timerGrant(
  db: DbExecutor,
  a: TenantAgreement,
  t: ReminderTimer,
) {
  const grant = await readEvent(db, t.id, "grant", schema);
  if (
    !grant?.receipt ||
    grant.actor !== a.ownerAddress ||
    digest(grant.snapshot) !==
      digest({
        ...t.scope,
        event: "grant",
        grant_object_id: "",
        grant_action_id: "",
      })
  )
    throw pending();
  return { ...grant, receipt: grant.receipt };
}
export async function manageReminderTimer(
  c: TenantContext,
  p: SenderPresence,
  envelope: string,
  body: Record<string, unknown>,
) {
  const { mainnetReviewSha256, ...requestBody } = body;
  const parsed = request.safeParse(requestBody);
  if (!parsed.success)
    throw new TenantError(
      "invalid_request",
      "Review and confirm this reminder.",
      400,
    );
  const input = parsed.data;
  return withInvitationControlLock(c, envelope, async (db) => {
    const a = await invitationAgreementFor(db, p, envelope);
    await proveInvitationOwner(c, p, a);
    let timer = await readTimer(db, input.id);
    if (
      timer &&
      (timer.workspace_id !== p.workspace.id || timer.envelope_id !== envelope)
    )
      throw conflict("This request belongs to another agreement.");
    if (input.action === "revoke") {
      if (!timer) throw conflict("The timer could not be found.");
      await db.query(
        "update dual_tenant_reminder_timers set revoke_requested=true where id=$1",
        [timer.id],
      );
      await stopReminderFees(c, p.workspace.id, timer.scope);
      let grant = await readEvent(db, timer.id, "grant", schema);
      if (grant?.nonce != null || grant?.receipt) {
        const feeReview = await reviewReminderFees(
          c,
          p,
          timer.scope,
          "revoke",
          mainnetReviewSha256,
        );
        if (feeReview) return { mainnetReview: feeReview };
        if (!grant.receipt)
          await publishEvent(c, db, p, {
            kind: "grant",
            actor: a.ownerAddress,
            scope: timer.scope,
          });
        grant = await timerGrant(db, a, timer);
        const revoke = await readEvent(db, timer.id, "revoke", schema);
        const authorize = async () => {
          await proveInvitationOwner(c, p, a);
          await proveEvent(c, grant!, grant!.receipt!);
        };
        if (revoke?.nonce == null && !revoke?.receipt) await authorize();
        await publishEvent(c, db, p, {
          kind: "revoke",
          actor: a.ownerAddress,
          scope: timer.scope,
          grant,
          authorize,
        });
      }
      await db.query(
        "update dual_tenant_reminder_timers set revoked=true where id=$1",
        [timer.id],
      );
      return;
    }
    if (input.action === "check" && !timer)
      throw conflict("The timer could not be found.");
    if (input.action === "schedule") {
      if (
        timer &&
        (timer.position !== input.position ||
          Number(timer.due_at) !== input.dueAt ||
          Number(timer.expires_at) !== input.expiresAt ||
          timer.scope.review_sha256 !== input.review)
      )
        throw conflict("This request already has different terms.");
      if (!timer) {
        const { target, ...rest } = await checkInvitationTurn(
          c,
          db,
          a,
          input.position,
        );
        const binding = bindings(a, { target, ...rest });
        if (digest(binding) !== input.review)
          throw conflict(
            "The invitation changed. Review the current guest and try again.",
          );
        if (
          input.dueAt <= timerSeconds(c) ||
          input.expiresAt <= input.dueAt ||
          input.expiresAt > binding.invitation_expires_at
        )
          throw conflict(
            "Choose a future time and a later cutoff within this invitation’s lifetime.",
          );
        const scope: TimerScope = {
          ...binding,
          review_sha256: digest(binding),
          schema,
          scope: "send_one_reminder",
          revoke_policy: "owner_until_handoff",
          grant_id: input.id,
          due_at: input.dueAt,
          expires_at: input.expiresAt,
        };
        const saved = await db.query(
          `insert into dual_tenant_reminder_timers(id,envelope_id,workspace_id,signer_id,position,due_at,expires_at,scope,created_at)
          select $1,$2,$3,$4,$5,$6,$7,$8,$9 where not exists(select 1 from dual_tenant_reminder_timers where envelope_id=$2 and signer_id=$4 and state in ('leased','sent'))
          on conflict do nothing returning id`,
          [
            input.id,
            envelope,
            a.workspaceId,
            target.id,
            target.position,
            input.dueAt,
            input.expiresAt,
            scope,
            c.now(),
          ],
        );
        if (!saved.rowCount)
          throw conflict(
            "An existing timer already covers this agreement or guest.",
          );
        timer = await readTimer(db, input.id);
      }
    }
    if (!timer || timer.revoke_requested)
      throw conflict("This timer is stopped.");
    const selected = timer;
    const authorize = async () => {
      await proveInvitationOwner(c, p, a);
      await exactTimedTurn(c, db, a, selected);
      if (timerSeconds(c) >= Number(selected.due_at))
        throw conflict(
          "The scheduled time has passed. Revoke this request and choose a later time.",
        );
    };
    const prior = await readEvent(db, timer.id, "grant", schema);
    if (!prior?.receipt && prior?.nonce == null) await authorize();
    const feeReview = await reviewReminderFees(
      c,
      p,
      timer.scope,
      "grant",
      mainnetReviewSha256,
    );
    if (feeReview) return { mainnetReview: feeReview };
    await publishEvent(c, db, p, {
      kind: "grant",
      actor: a.ownerAddress,
      scope: timer.scope,
      authorize,
    });
    await db.query(
      "update dual_tenant_reminder_timers set state='scheduled' where id=$1 and state='confirming' and not revoke_requested",
      [timer.id],
    );
  });
}
export async function timedReminderView(
  c: TenantContext,
  p: Pick<ViewerPresence, "workspace" | "role">,
  envelope: string,
) {
  if (p.role !== "owner")
    throw new TenantError(
      "forbidden",
      "Only the workspace owner can manage reminder timers.",
      403,
    );
  await requireTenantEnvelope(c.database, p.workspace.id, envelope);
  const a = await readOwnTenantAgreement(c.database, p.workspace.id, envelope);
  const targets: {
    position: number;
    name: string;
    email: string;
    expiresAt: number;
    review: string;
  }[] = [];
  const timers = await queryMany<ReminderTimer>(
    c.database,
    "select * from dual_tenant_reminder_timers where envelope_id=$1 and workspace_id=$2 order by created_at desc,id desc limit 10",
    [envelope, p.workspace.id],
  );
  let turnPending = false;
  if (
    a?.objectId &&
    !timers.some(
      (t) =>
        !t.revoked && (t.state === "scheduled" || t.state === "confirming"),
    )
  ) {
    const attempted = await queryMany<{ signer_id: string }>(
      c.database,
      "select signer_id from dual_tenant_reminder_timers where envelope_id=$1 and state in ('sent','leased')",
      [envelope],
    );
    for (const candidate of await listInvitationTargets(
      c.database,
      envelope,
      timerSeconds(c),
    )) {
      if (attempted.some((t) => t.signer_id === candidate.id)) continue;
      try {
        const turn = await checkInvitationTurn(
          c,
          c.database,
          a,
          candidate.position,
        );
        targets.push({
          position: candidate.position,
          name: candidate.name,
          email: candidate.email,
          expiresAt: Number(candidate.expires),
          review: digest(bindings(a, turn)),
        });
      } catch {
        turnPending = true;
      }
    }
  }
  const history = await Promise.all(
    timers.map(async (t) => {
      const grant = await readEvent(c.database, t.id, "grant", schema),
        revoke = await readEvent(c.database, t.id, "revoke", schema);
      return {
        id: t.id,
        position: t.position,
        dueAt: Number(t.due_at),
        expiresAt: Number(t.expires_at),
        state: t.state,
        reason: t.reason,
        revoked: t.revoked,
        revokeRequested: t.revoke_requested,
        messageId: t.message_id,
        execution: t.execution,
        canLookUp:
          t.state === "leased" &&
          Boolean(t.provider_source) &&
          Number(t.next_check) <= c.now(),
        grant: grant?.receipt ?? null,
        revocation: revoke?.receipt ?? null,
      };
    }),
  );
  return { targets, timers: history, turnPending, checkedAt: timerSeconds(c) };
}
export type TimedReminderView = Awaited<ReturnType<typeof timedReminderView>>;
