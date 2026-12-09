import { z } from "zod";
import { assertReminderWorkerFees } from "./reminder-fee-authority.ts";
import {
  queryMany,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { readEnvelopeSender, workspaceOwnerRef } from "../envelope-owner.ts";
import { buildReminderEmail } from "../reminders.ts";
import { readGuestQuote } from "../dual-contracts/guest-quote.ts";
import { recordAuditEvent } from "../services/audit.ts";
import { getBranding } from "../settings.ts";
import type { TenantContext } from "./context.ts";
import { digest, proveEvent } from "./delegation-native.ts";
import type { SenderPresence } from "./authority.ts";
import {
  invitationAgreementFor,
  proveInvitationOwner,
  withInvitationControlLock,
} from "./delegation.ts";
import { lockTenantEnvelope } from "./draft.ts";
import { TenantError } from "./protocol.ts";
import { readOwnTenantAgreement } from "./store.ts";
import {
  exactTimedTurn,
  readTimer,
  timerGrant,
  timerSeconds,
  type ReminderTimer,
} from "./timed-reminders.ts";

const retryAfter = 60_000;
const maxChecks = 3;
const targetSchema = z.strictObject({
  recipient: z.email(),
  subject: z.string(),
});
const label = (id: string) => "signudoc-timer-" + id;
function recipient(c: TenantContext, t: ReminderTimer) {
  return targetSchema.parse(
    openJson(
      c.key.key,
      t.target_sealed!,
      t.id,
      "timed-reminder/" + t.envelope_id,
    ),
  );
}
async function ack(db: DbExecutor, id: string, messageId: string) {
  await db.query(
    "update dual_tenant_reminder_timers set state='sent',message_id=$2,reason=null where id=$1 and state='leased'",
    [id, messageId],
  );
}
async function audit(c: TenantContext, t: ReminderTimer) {
  await withTransaction(async (tx) => {
    if (!(await lockTenantEnvelope(tx, t.workspace_id, t.envelope_id))) return;
    const won = await tx.query(
      "update dual_tenant_reminder_timers set audited_at=$2 where id=$1 and state='sent' and audited_at is null returning message_id",
      [t.id, c.now()],
    );
    if (!won.rowCount) return;
    await recordAuditEvent(
      {
        actorType: "system",
        envelopeId: t.envelope_id,
        event: "email_sent",
        metadata: {
          template: "automatic_reminder",
          recipient: recipient(c, t).recipient,
          signerId: t.signer_id,
          messageId: won.rows[0].message_id,
          operationId: t.id,
        },
      },
      tx,
    );
  }, c.database);
}
async function reconcile(c: TenantContext, db: DbExecutor, t: ReminderTimer) {
  const lookup = c.email().completionLookup;
  if (!lookup || lookup.source !== t.provider_source) return;
  await db.query(
    "update dual_tenant_reminder_timers set lookup_attempts=lookup_attempts+1,next_check=$2 where id=$1",
    [t.id, c.now() + retryAfter],
  );
  const id = await lookup.find({ label: label(t.id), ...recipient(c, t) });
  if (typeof id === "string" && id.trim()) await ack(db, t.id, id);
}
/** After automatic lookups have been exhausted, the owner can ask the same
 * provider for the same message. This path has no mail or Dual write call. */
export async function lookupTimerDelivery(
  c: TenantContext,
  p: SenderPresence,
  envelope: string,
  body: Record<string, unknown>,
) {
  const input = z
    .strictObject({
      action: z.literal("lookup"),
      id: z.uuid(),
      confirm: z.literal(true),
    })
    .safeParse(body);
  if (!input.success)
    throw new TenantError(
      "invalid_request",
      "Confirm the timer delivery lookup.",
      400,
    );
  await withInvitationControlLock(c, envelope, async (db) => {
    const a = await invitationAgreementFor(db, p, envelope);
    await proveInvitationOwner(c, p, a);
    const timer = await readTimer(db, input.data.id);
    if (
      !timer ||
      timer.envelope_id !== envelope ||
      timer.workspace_id !== a.workspaceId
    )
      throw new TenantError("not_found", "This timer could not be found.", 404);
    if (timer.state === "sent") return;
    if (
      timer.state !== "leased" ||
      !timer.provider_source ||
      c.email().completionLookup?.source !== timer.provider_source
    )
      throw new TenantError(
        "not_ready",
        "The original mail provider has no available receipt lookup.",
        409,
      );
    if (Number(timer.next_check) > c.now())
      throw new TenantError(
        "not_ready",
        "Wait a minute before checking the receipt again.",
        409,
      );
    await reconcile(c, db, timer);
    const after = await readTimer(db, timer.id);
    if (after?.state === "sent") await audit(c, after);
  });
}
class CutoffPassed extends Error {}
async function dispatch(c: TenantContext, db: DbExecutor, t: ReminderTimer) {
  await db.query("begin");
  try {
    const envelope = await lockTenantEnvelope(
      db,
      t.workspace_id,
      t.envelope_id,
    );
    if (!envelope)
      throw new TenantError("conflict", "The agreement is unavailable.", 409);
    await db.query("select dual_tenant_withdrawal_lock($1)", [t.envelope_id]);
    const a = await readOwnTenantAgreement(db, t.workspace_id, t.envelope_id);
    if (!a)
      throw new TenantError("conflict", "The agreement is unavailable.", 409);
    await assertReminderWorkerFees(c, a, t.scope);
    const grant = await timerGrant(db, a, t);
    const { target, source, url } = await exactTimedTurn(c, db, a, t);
    const sender = await readEnvelopeSender(
      workspaceOwnerRef(a.workspaceId),
      a.envelopeId,
      db,
    );
    if (!sender) throw new Error("The agreement sender is unavailable.");
    const message = buildReminderEmail({
      branding: await getBranding(),
      envelopeId: a.envelopeId,
      envelopeTitle: target.title,
      quoteVersion: await readGuestQuote(
        db,
        a.envelopeId,
        target.title,
        c.storage,
      ),
      expiresAt: envelope.expiresAt,
      kind: "automatic",
      senderName: sender.name?.trim() || sender.email,
      signerEmail: target.email,
      signerName: target.name,
      signingUrl: url,
    });
    const provider = c.email();
    await proveEvent(c, grant, grant.receipt);
    const beforeSubmit = () => {
      const now = timerSeconds(c);
      if (now >= Number(t.expires_at) || now < Number(t.due_at))
        throw new CutoffPassed();
    };
    beforeSubmit();
    const operation = {
      operationId: t.id,
      nativeWrites: 0,
      scopeSha256: digest(t.scope),
      recipientSha256: t.scope.recipient_sha256,
      dueAt: t.scope.due_at,
      expiresAt: t.scope.expires_at,
      checkedAt: c.now(),
      policy: grant.receipt,
      agreementObject: a.objectId,
      agreementAction: source.agreement_action_id,
      agreementState: source.agreement_state_hash,
      turnAction: target.predecessor_action_id,
    };
    // This independent autocommit survives a lost connection to the mail provider
    // while the other connection keeps signing, withdrawal and revocation ordered.
    const claim = await c.database.query(
      `update dual_tenant_reminder_timers set state='leased',execution=$2,target_sealed=$3,provider_source=$4,
      next_check=$5,reason=null where id=$1 and state='scheduled' and not revoke_requested returning id`,
      [
        t.id,
        operation,
        sealJson(
          c.key.key,
          { recipient: target.email, subject: message.subject },
          t.id,
          "timed-reminder/" + t.envelope_id,
        ),
        provider.completionLookup?.source ?? null,
        c.now() + retryAfter,
      ],
    );
    if (claim.rowCount) {
      beforeSubmit();
      const result = await provider.send(message, {
        idempotencyKey: "timer/" + t.id,
        completionLabel: label(t.id),
        beforeSubmit,
      });
      if (
        result.accepted.length === 1 &&
        result.accepted[0] === target.email &&
        !result.rejected.length &&
        result.messageId?.trim()
      ) {
        await ack(c.database, t.id, result.messageId);
      }
    }
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    if (error instanceof CutoffPassed) {
      await db.query(
        "update dual_tenant_reminder_timers set state='expired',reason='The authorized delivery window closed before handoff.' where id=$1 and state in ('scheduled','leased')",
        [t.id],
      );
    } else if (error instanceof TenantError && error.code === "conflict") {
      await db.query(
        "update dual_tenant_reminder_timers set state='stopped',reason=$2 where id=$1 and state='scheduled'",
        [t.id, error.message],
      );
    } else {
      await db.query(
        "update dual_tenant_reminder_timers set reason='Waiting for the exact agreement and timer proof.' where id=$1 and state='scheduled'",
        [t.id],
      );
    }
  }
}
export async function runReminderTimers(c: TenantContext) {
  // Rolling deployments may start before the policy migration has been installed.
  if (
    !(
      await c.database.query(
        "select to_regclass('dual_tenant_reminder_timers') as timers",
      )
    ).rows[0]?.timers
  )
    return;
  const rows = await queryMany<Pick<ReminderTimer, "id" | "envelope_id">>(
    c.database,
    `select id,envelope_id from dual_tenant_reminder_timers
    where (state='scheduled' and not revoke_requested and due_at <= $1 and next_check <= $2)
    or (state='leased' and provider_source is not null and lookup_attempts < $3 and next_check <= $2)
    or (state='sent' and audited_at is null and next_check <= $2)
    order by next_check,due_at,id limit 4`,
    [timerSeconds(c), c.now(), maxChecks],
  );
  for (const row of rows) {
    try {
      await withInvitationControlLock(c, row.envelope_id, async (db) => {
        const t = await readTimer(db, row.id);
        if (!t) return;
        // Check eligibility again after the session lock. Two concurrent scans
        // may both have selected the row before either one took the lock.
        const check = await db.query(
          "update dual_tenant_reminder_timers set last_checked_at=$2,next_check=$3 where id=$1 and next_check<=$2 returning id",
          [t.id, c.now(), c.now() + retryAfter],
        );
        if (!check.rowCount) return;
        if (t.state === "leased" && t.lookup_attempts < maxChecks)
          await reconcile(c, db, t);
        if (t.state === "scheduled" && !t.revoke_requested) {
          if (timerSeconds(c) >= Number(t.expires_at))
            await db.query(
              "update dual_tenant_reminder_timers set state='expired',reason='The delivery window has ended.' where id=$1",
              [t.id],
            );
          else if (timerSeconds(c) >= Number(t.due_at))
            await dispatch(c, db, t);
        }
        const after = await readTimer(db, t.id);
        if (after?.state === "sent") await audit(c, after);
      });
    } catch {
      /* A concurrent owner or worker holds the timer; later ticks reread it. */
    }
  }
}
