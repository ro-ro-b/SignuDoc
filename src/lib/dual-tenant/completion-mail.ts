import { randomUUID } from "node:crypto";
import {
  queryMany,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { recordAuditEvent } from "../services/audit.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";

type Role = "owner" | "guest" | "copy";
export type PreparedCompletionMessage = {
  /** Older pending rows keep the exact original subject used for receipt lookup. */
  legacySubject?: string;
  recipient: string;
  subject: string;
  createMessage: (database?: DbExecutor) => Promise<TransactionalEmailMessage>;
  signerId: string | null;
  role: Role;
};
type Row = {
  id: string;
  ordinal: number;
  role: Role;
  signer_id: string | null;
  target_sealed: Buffer;
  state: "pending" | "leased" | "accepted" | "audited";
  source: string | null;
  message_id: string | null;
  leased_at: number | null;
};
function purpose(envelopeId: string, role: Role, signerId: string | null) {
  return `completion-mail/v1|${envelopeId}|${role}|${signerId ?? ""}`;
}
function openTarget(key: Buffer, envelopeId: string, row: Row) {
  const value = openJson(
    key,
    row.target_sealed,
    row.id,
    purpose(envelopeId, row.role, row.signer_id),
  );
  if (
    !value ||
    typeof value !== "object" ||
    !("recipient" in value) ||
    typeof value.recipient !== "string" ||
    !("subject" in value) ||
    typeof value.subject !== "string"
  )
    throw new Error("The sealed completion recipient cannot be opened.");
  return { recipient: value.recipient, subject: value.subject };
}

export const COMPLETION_MAIL_CHECK_DELAY_MS = 60_000;
export const COMPLETION_MAIL_AUTOMATIC_LOOKUPS = 3;
// Allow in-flight provider requests and receipt writes to finish before an
// otherwise due private-data purge. A lost ACK never overrides retention.
export const COMPLETION_MAIL_RETENTION_GRACE_MS = 5 * 60_000;
const rowsFor = (db: DbExecutor, envelopeId: string) =>
  queryMany<Row>(
    db,
    `SELECT id, ordinal, role, signer_id, target_sealed, state, source, message_id, leased_at
   FROM dual_tenant_completion_mail WHERE envelope_id = $1 ORDER BY ordinal`,
    [envelopeId],
  );

export async function completionMailView(
  db: DbExecutor,
  envelopeId: string,
  now: number,
) {
  const rows = await rowsFor(db, envelopeId);
  let guests = 0;
  let copies = 0;
  return rows.map((row) => ({
    role: row.role,
    label:
      row.role === "owner"
        ? "Owner"
        : row.role === "guest"
          ? `Guest ${++guests}`
          : `Copy recipient ${++copies}`,
    canLookUp: Boolean(row.source),
    ordinal: row.ordinal,
    state:
      row.state === "leased"
        ? now - Number(row.leased_at) >= COMPLETION_MAIL_CHECK_DELAY_MS
          ? "unknown"
          : "sending"
        : row.state === "audited" || row.state === "accepted"
          ? "accepted"
          : "pending",
    messageId: row.message_id,
  }));
}

async function plan(
  db: DbPool,
  envelopeId: string,
  messages: PreparedCompletionMessage[],
  key: Buffer,
  now: number,
) {
  await withTransaction(async (tx) => {
    // The prior app also tests and sets this fence atomically. If it won,
    // there is no way to prove which recipients it attempted. Leave it closed.
    const won = await tx.query(
      `UPDATE dual_tenant_agreements SET completion_emails_sent_at = $2
      WHERE envelope_id = $1 AND completion_emails_sent_at IS NULL AND registration IS NOT NULL
        AND completion_released_at IS NOT NULL RETURNING envelope_id`,
      [envelopeId, now],
    );
    if (!won.rowCount) return;
    if (!messages.length)
      throw new Error("The agreement has no completion recipients.");
    for (const [ordinal, { recipient, subject, signerId, role }] of messages.entries()) {
      const id = randomUUID();
      await tx.query(
        `INSERT INTO dual_tenant_completion_mail
        (id,envelope_id,ordinal,role,signer_id,target_sealed) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          id,
          envelopeId,
          ordinal,
          role,
          signerId,
          sealJson(
            key,
            { recipient, subject },
            id,
            purpose(envelopeId, role, signerId),
          ),
        ],
      );
    }
  }, db);
}

async function acknowledge(
  db: DbPool,
  id: string,
  messageId: string,
  now: number,
) {
  await db.query(
    `UPDATE dual_tenant_completion_mail SET state = 'accepted', message_id = $2, accepted_at = $3
    WHERE id = $1 AND state = 'leased'`,
    [id, messageId, now],
  );
}

async function auditAccepted(
  db: DbPool,
  envelopeId: string,
  id: string,
  key: Buffer,
) {
  await withTransaction(async (tx) => {
    // Retention takes the envelope before its mail rows. The new audit
    // event needs a share of the same envelope for its foreign key.
    const envelope = await tx.query(
      "SELECT 1 FROM envelopes WHERE id = $1 FOR KEY SHARE",
      [envelopeId],
    );
    if (!envelope.rowCount) return;
    const result = await tx.query<Row>(
      `UPDATE dual_tenant_completion_mail SET state = 'audited'
      WHERE id = $1 AND envelope_id = $2 AND state = 'accepted' RETURNING id, role, target_sealed, signer_id, message_id`,
      [id, envelopeId],
    );
    const row = result.rows[0];
    if (!row) return;
    await recordAuditEvent(
      {
        actorType: "system",
        envelopeId,
        event: "email_sent",
        metadata: {
          messageId: row.message_id,
          recipient: openTarget(key, envelopeId, row).recipient,
          signerId: row.signer_id,
          template: "completion_notification",
        },
      },
      tx,
    );
  }, db);
}

/** Only an unattempted row may cross the provider POST boundary. A claimed
 * row can advance only with a provider ACK or an exact read-only lookup. */
export async function deliverTenantCompletionMail(input: {
  db: DbPool;
  envelopeId: string;
  fenced: boolean;
  key: Buffer;
  now: () => number;
  prepare: () => Promise<PreparedCompletionMessage[]>;
  provider: () => EmailService | Promise<EmailService>;
  verify: () => Promise<boolean>;
}) {
  const { db, envelopeId, key } = input;
  let rows = await rowsFor(db, envelopeId);
  let prepared: PreparedCompletionMessage[] | undefined;
  if (!rows.length && !input.fenced) {
    prepared = await input.prepare();
    await plan(db, envelopeId, prepared, key, input.now());
    rows = await rowsFor(db, envelopeId);
  }
  if (!rows.length) return; // Historical fence; never synthesize new recipients.
  for (const row of rows.filter((row) => row.state === "accepted")) {
    await auditAccepted(db, envelopeId, row.id, key);
  }
  for (const row of rows.filter((row) => row.state === "pending")) {
    prepared ??= await input.prepare();
    const expected = openTarget(key, envelopeId, row);
    const target = prepared.find(
      (candidate) =>
        candidate.role === row.role && candidate.signerId === row.signer_id,
    );
    if (
      !target ||
      target.recipient !== expected.recipient ||
      (target.subject !== expected.subject && target.legacySubject !== expected.subject)
    )
      continue;
    const email = await input.provider();
    if (!(await input.verify())) return;
    const message = await withTransaction(async (tx) => {
      // Retention locks the envelope before the mail rows. Issue only this
      // recipient's links, in the same transaction as the delivery claim.
      const envelope = await tx.query(
        "SELECT 1 FROM envelopes WHERE id = $1 FOR KEY SHARE",
        [envelopeId],
      );
      if (!envelope.rowCount) return null;
      const won = await tx.query(
        `UPDATE dual_tenant_completion_mail SET state = 'leased', leased_at = $2, source = $3
        WHERE id = $1 AND state = 'pending' RETURNING id`,
        [row.id, input.now(), email.completionLookup?.source ?? null],
      );
      return won.rowCount ? target.createMessage(tx) : null;
    }, db);
    if (!message) continue;
    let receipt;
    try {
      receipt = await email.send({ ...message, subject: expected.subject }, {
        completionLabel: `signudoc-completion-${row.id}`,
        idempotencyKey: `completion/${envelopeId}/${row.ordinal}`,
      });
    } catch {
      continue; // Any POST exception may follow acceptance. Never resubmit it.
    }
    if (
      typeof receipt.messageId !== "string" ||
      !receipt.messageId.trim() ||
      receipt.rejected.length ||
      receipt.accepted.length !== 1 ||
      receipt.accepted[0] !== expected.recipient
    )
      continue;
    await acknowledge(db, row.id, receipt.messageId, input.now());
    await auditAccepted(db, envelopeId, row.id, key);
  }

  for (const row of rows.filter(
    (row) =>
      row.state === "leased" &&
      input.now() - Number(row.leased_at) >= COMPLETION_MAIL_CHECK_DELAY_MS,
  )) {
    const lookup = (await input.provider()).completionLookup;
    if (!lookup || lookup.source !== row.source) continue;
    const check = await db.query(
      `UPDATE dual_tenant_completion_mail SET last_checked_at = $2, lookup_attempts = lookup_attempts + 1
      WHERE id = $1 AND state = 'leased' AND (last_checked_at IS NULL OR last_checked_at <= $2::bigint - $3::bigint)
      RETURNING id`,
      [row.id, input.now(), COMPLETION_MAIL_CHECK_DELAY_MS],
    );
    if (!check.rowCount) continue;
    const messageId = await lookup
      .find({
        label: `signudoc-completion-${row.id}`,
        ...openTarget(key, envelopeId, row),
      })
      .catch(() => null);
    if (!messageId) continue;
    await acknowledge(db, row.id, messageId, input.now());
    await auditAccepted(db, envelopeId, row.id, key);
  }
}
