import { authorizeMainnetOperation, mainnetOperationDigest } from "./mainnet-authority.ts";
import { mainnetDeliveryConfigured } from "./mainnet-review.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { readEnvelopeSender, workspaceOwnerRef } from "../envelope-owner.ts";
import { recordEmailSent } from "../services/audit.ts";
import type { EmailService } from "../services/email.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { buildSigningInvitationEmail } from "../services/signing-invitation-email.ts";
import { readQuoteVersion } from "../dual-contracts/quote-version.ts";
import { getBranding } from "../settings.ts";
import { agreementEmailService } from "./agreement-email.ts";
import type { SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { deriveInvitationToken } from "./crypto.ts";
import {
  digest,
  pending,
  proveEvent,
  publishEvent,
  readEvent,
  type LinkScope,
} from "./delegation-native.ts";
import {
  invitationAgreementFor,
  invitationSigningUrl,
  listInvitationTargets,
  proveInvitationOwner,
  verifyInvitationSource,
  withInvitationControlLock,
} from "./delegation.ts";
import { lockTenantEnvelope } from "./draft.ts";
import { predecessorStepOf } from "./invitations.ts";
import { actionProblems, readActionLog } from "./ledger.ts";
import { TenantError, tenantRecordOf } from "./protocol.ts";
import { readTenantWrites, type TenantAgreement } from "./store.ts";
import { isJournalStage } from "./snapshot.ts";
import { nativeSnapshotFor } from "./private-fingerprint.ts";
import { tenantV2TurnProblem } from "./turn.ts";

const schema = "signudoc-signing-link-replacement-v1";
const bodySchema = z.strictObject({
  action: z.enum(["resend", "replace"]),
  position: z.number().int().min(1).max(10),
  requestId: z.uuid(),
  confirm: z.literal(true),
  feeDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
type Operation = {
  id: string;
  workspace_id: string;
  envelope_id: string;
  signer_id: string;
  position: number;
  purpose: "resend" | "replace";
  state: "held" | "ready" | "unknown" | "sent";
  scope: LinkScope | null;
  old_hash: string;
  next_hash: string;
  next_nonce: string;
  message_id: string | null;
};
const unavailable = () =>
  new TenantError(
    "conflict",
    "This recipient has no eligible pending invitation.",
    409,
  );
const seconds = (c: TenantContext) => Math.floor(c.now() / 1000);
const opFor = (db: DbExecutor, id: string) =>
  queryOne<Operation>(
    db,
    "select * from dual_invitation_controls where id=$1",
    [id],
  );

async function lockedTurn<T>(
  db: DbExecutor,
  a: TenantAgreement,
  run: () => Promise<T>,
) {
  await db.query("begin");
  try {
    if (!(await lockTenantEnvelope(db, a.workspaceId, a.envelopeId)))
      throw unavailable();
    await db.query("select dual_tenant_withdrawal_lock($1)", [a.envelopeId]);
    const result = await run();
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}
async function historicalAction(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
  id: string,
) {
  const write = (await readTenantWrites(db, a.envelopeId)).filter(
    (w) => w.settled === "confirmed" && w.resultId === id,
  );
  const entry = write[0];
  if (
    write.length !== 1 ||
    !entry?.snapshot ||
    !entry.facts?.state_change_id ||
    !isJournalStage(entry.step) ||
    !a.objectId ||
    !a.templateId ||
    entry.nonce === null
  )
    throw pending();
  const result = await readActionLog(c, id);
  if (result.state !== "ok" || result.data.length !== 1) throw pending();
  const log = result.data[0]!,
    obj = log.affected[0];
  if (
    log.status !== "completed" ||
    actionProblems(log, {
      actionId: id,
      nonce: entry.nonce,
      objectId: a.objectId,
      organizationId: a.organizationId,
      owner: a.ownerAddress,
      previousNextStateHash:
        typeof entry.facts.prev_state_hash === "string"
          ? entry.facts.prev_state_hash
          : null,
      snapshot: nativeSnapshotFor(a, entry.snapshot, workspaceNetwork(c.transport.bases)),
      stage: entry.step,
      templateId: a.templateId,
    }).length ||
    obj?.templateId !== a.templateId ||
    obj.nextStateHash !== entry.facts.next_state_hash ||
    obj.stateChangeId !== entry.facts.state_change_id
  )
    throw pending();
  return entry;
}
export async function checkInvitationTurn(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
  position: number,
  op?: Operation,
  overview?: {
    source: Awaited<ReturnType<typeof verifyInvitationSource>>;
    predecessors: Map<string, Awaited<ReturnType<typeof historicalAction>>>;
  },
) {
  const policy = tenantRecordOf(a);
  if (policy.version !== 2) throw unavailable();
  const held = op?.state === "held" ? op.old_hash : null;
  const target = (
    await listInvitationTargets(db, a.envelopeId, seconds(c), held)
  ).find((t) => t.position === position);
  if (
    !target ||
    !target.requiresCode ||
    (op &&
      (op.signer_id !== target.id ||
        target.token_sha256 !== (held ?? op.next_hash)))
  )
    throw unavailable();
  const problem = await tenantV2TurnProblem(db, {
    envelopeId: a.envelopeId,
    signerId: target.id,
    routing: policy.routing,
    now: seconds(c),
    ...(held ? { heldInvitationHash: held } : {}),
  });
  if (
    problem ||
    target.predecessor_step !== predecessorStepOf(position, policy.routing)
  )
    throw unavailable();
  const source = overview?.source ?? (await verifyInvitationSource(c, db, a));
  const predecessor =
    overview?.predecessors.get(target.predecessor_action_id) ??
    (await historicalAction(c, db, a, target.predecessor_action_id));
  overview?.predecessors.set(target.predecessor_action_id, predecessor);
  if (predecessor.step !== target.predecessor_step) throw pending();
  if (op?.scope) {
    const s = op.scope;
    if (
      s.grant_id !== op.id ||
      s.agreement_object_id !== a.objectId ||
      s.manifest_sha256 !== a.manifestSha256 ||
      s.source_sha256 !== a.sourceSha256 ||
      s.organization_id !== a.organizationId ||
      s.position !== position ||
      s.turn_action_id !== target.predecessor_action_id ||
      s.expires_at !== Number(target.expires) ||
      s.link_pair_sha256 !==
        digest([op.next_nonce, op.old_hash, op.next_hash]) ||
      s.record_version !== 2 ||
      s.schema !== schema ||
      s.scope !== "replace_pending_signing_link"
    )
      throw pending();
    const original = await historicalAction(c, db, a, s.agreement_action_id);
    if (original.facts?.next_state_hash !== s.agreement_state_hash)
      throw pending();
  }
  return { target, source, url: invitationSigningUrl(c, a.envelopeId, target) };
}
async function verifyReplacement(
  c: TenantContext,
  db: DbExecutor,
  a: TenantAgreement,
  op: Operation,
) {
  const event = await readEvent(db, op.id, "exercise", schema);
  if (
    !op.scope ||
    !event?.receipt ||
    event.actor !== a.ownerAddress ||
    digest(event.snapshot) !==
      digest({
        ...op.scope,
        event: "exercise",
        grant_action_id: "",
        grant_object_id: "",
      })
  )
    throw pending();
  await proveEvent(c, event, event.receipt);
}

export async function invitationControlView(
  c: TenantContext,
  p: SenderPresence,
  envelope: string,
) {
  const a = await invitationAgreementFor(c.database, p, envelope);
  if (tenantRecordOf(a).version !== 2)
    return { targets: [], operations: [], turnUnavailable: false };
  await proveInvitationOwner(c, p, a);
  const candidates = await listInvitationTargets(
    c.database,
    envelope,
    seconds(c),
  );
  const targets: { position: number; name: string }[] = [];
  let turnUnavailable = false;
  if (candidates.length) {
    try {
      const overview = {
        source: await verifyInvitationSource(c, c.database, a),
        predecessors: new Map<
          string,
          Awaited<ReturnType<typeof historicalAction>>
        >(),
      };
      for (const candidate of candidates) {
        const { target } = await checkInvitationTurn(
          c,
          c.database,
          a,
          candidate.position,
          undefined,
          overview,
        );
        targets.push({ position: target.position, name: target.name });
      }
    } catch (error) {
      if (!(error instanceof TenantError)) throw error;
      targets.length = 0;
      turnUnavailable = true;
    }
  }
  const operations = await queryMany<{
    id: string;
    position: number;
    purpose: string;
    state: string;
    objectId: string | null;
    actionId: string | null;
  }>(
    c.database,
    `
    select c.id,c.position,c.purpose,c.state,n.receipt->>'objectId' as "objectId",n.receipt->>'actionId' as "actionId"
    from dual_invitation_controls c left join dual_invitation_control_actions n on n.grant_id=c.id and n.kind='exercise'
    where c.workspace_id=$1 and c.envelope_id=$2 order by (c.state in ('held','ready')) desc,c.created_at desc limit 30`,
    [p.workspace.id, envelope],
  );
  return {
    targets,
    turnUnavailable,
    operations,
  };
}
export async function controlInvitation(
  c: TenantContext,
  p: SenderPresence,
  envelope: string,
  body: unknown,
) {
  const input = bodySchema.safeParse(body);
  if (!input.success)
    throw new TenantError(
      "invalid_request",
      "Confirm one signing invitation and recipient.",
      400,
    );
  const { action, position, requestId } = input.data;
  return withInvitationControlLock(c, envelope, async (db) => {
    const a = await invitationAgreementFor(db, p, envelope);
    await proveInvitationOwner(c, p, a);
    let mail: EmailService | undefined;
    let op = await opFor(db, requestId);
    if (
      op &&
      (op.workspace_id !== p.workspace.id ||
        op.envelope_id !== envelope ||
        op.purpose !== action ||
        op.position !== position)
    )
      throw unavailable();
    const network = workspaceNetwork(c.transport.bases);
    if (network === "mainnet" && op?.state !== "sent" && op?.state !== "unknown") {
      if (!(await mainnetDeliveryConfigured()))
        throw new TenantError("not_ready", "Connect the Mainnet signing invitation sender before changing an invitation.", 409);
      mail = await agreementEmailService({
        database: db, envelopeId: envelope, workspaceId: a.workspaceId, network, fallback: c.email,
      });
      if (action === "replace") {
        const target = op ? {id: op.signer_id, token_sha256: op.old_hash}
          : (await checkInvitationTurn(c, db, a, position)).target;
        const operation = "signing-invitation:replace";
        const intent = { envelope, position, requestId, signerId: target.id, previousTokenHash: target.token_sha256,
          agreementObject: a.objectId, manifest: a.manifestSha256, source: a.sourceSha256 };
        const digest = mainnetOperationDigest(a, operation, intent);
        if (!input.data.feeDigest) return { feeReview: { digest, position } };
        c = await authorizeMainnetOperation(c, a, operation, intent, {presence: p, digest: input.data.feeDigest});
      }
    }
    if (!op) {
      await lockedTurn(db, a, async () => {
        const { target, source } = await checkInvitationTurn(c, db, a, position);
        const existing = await db.query(
          "select 1 from dual_invitation_controls where envelope_id=$1 and position=$2 and state in ('held','ready')",
          [envelope, position],
        );
        if (existing.rowCount)
          throw new TenantError(
            "conflict",
            "Finish checking the existing invitation request first.",
            409,
          );
        const rotate = action === "replace",
          nonce = rotate ? randomBytes(32).toString("hex") : target.token_nonce;
        const hash = hashOpaqueToken(
          deriveInvitationToken(c.key, {
            nonce,
            envelopeId: envelope,
            position,
            signerId: target.id,
          }),
        );
        const scope: LinkScope | null = rotate
          ? {
              schema,
              record_version: 2,
              scope: "replace_pending_signing_link",
              grant_id: requestId,
              organization_id: a.organizationId,
              agreement_object_id: a.objectId!,
              manifest_sha256: a.manifestSha256,
              source_sha256: a.sourceSha256,
              ...source,
              turn_action_id: target.predecessor_action_id,
              position,
              expires_at: Number(target.expires),
              link_pair_sha256: digest([nonce, target.token_sha256, hash]),
            }
          : null;
        await db.query(
          `insert into dual_invitation_controls(id,workspace_id,envelope_id,position,signer_id,purpose,state,old_hash,next_nonce,next_hash,scope,created_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [
            requestId,
            p.workspace.id,
            envelope,
            position,
            target.id,
            action,
            rotate ? "held" : "ready",
            target.token_sha256,
            nonce,
            hash,
            scope,
            c.now(),
          ],
        );
        if (rotate) {
          const cleared = await db.query(
            `update signers set signing_token_hash=null,consented_at=null,email_code_hash=null,email_code_expires_at=null,email_code_attempts=0,email_code_sent_at=null
            where id=$1 and envelope_id=$2 and status='notified' and signing_token_hash=$3`,
            [target.id, envelope, target.token_sha256],
          );
          if (cleared.rowCount !== 1) throw unavailable();
        }
      });
      op = await opFor(db, requestId);
    }
    if (!op) throw pending();
    const operation = op;
    if (operation.state === "sent" || operation.state === "unknown") {
      if (operation.purpose === "replace")
        await verifyReplacement(c, db, a, operation);
      return { state: operation.state };
    }
    if (operation.state === "held") {
      if (!operation.scope) throw pending();
      const authorize = async () => {
        await proveInvitationOwner(c, p, a);
        await checkInvitationTurn(c, db, a, position, operation);
      };
      await publishEvent(c, db, p, {
        actor: a.ownerAddress,
        scope: operation.scope,
        kind: "exercise",
        authorize,
      });
      await lockedTurn(db, a, async () => {
        await authorize();
        await verifyReplacement(c, db, a, operation);
        const changed = await db.query(
          `update dual_tenant_invitations set token_nonce=$4,token_sha256=$5,updated_at=$6
          where envelope_id=$1 and position=$2 and signer_id=$3 and token_sha256=$7 and state='sent'`,
          [
            envelope,
            position,
            operation.signer_id,
            operation.next_nonce,
            operation.next_hash,
            c.now(),
            operation.old_hash,
          ],
        );
        const activated = await db.query(
          `update signers set signing_token_hash=$3,updated_at=$4 where id=$1 and envelope_id=$2
          and status='notified' and signed_at is null and signing_token_hash is null`,
          [operation.signer_id, envelope, operation.next_hash, seconds(c)],
        );
        if (changed.rowCount !== 1 || activated.rowCount !== 1)
          throw unavailable();
        await db.query(
          "update dual_invitation_controls set state='ready' where id=$1 and state='held'",
          [requestId],
        );
      });
      operation.state = "ready";
    }
    const branding = await getBranding(),
      sender = await readEnvelopeSender(
        workspaceOwnerRef(a.workspaceId),
        envelope,
        db,
      );
    mail ??= c.email();
    if (!sender) throw unavailable();
    const quoteVersion = await readQuoteVersion(db, envelope, c.storage);
    // Commit the handoff marker independently. A crash or unknown provider reply
    // can never cause the same operation to hand its email to the provider twice.
    const claimed = await db.query(
      "update dual_invitation_controls set state='unknown' where id=$1 and state='ready'",
      [requestId],
    );
    if (claimed.rowCount !== 1) throw pending();
    let handedOff = false;
    try {
      await lockedTurn(db, a, async () => {
        await proveInvitationOwner(c, p, a);
        const { target, url } = await checkInvitationTurn(c, db, a, position, operation);
        if (operation.scope) {
          await verifyReplacement(c, db, a, operation);
        }
        const msg = buildSigningInvitationEmail({
          branding,
          envelopeTitle: target.title,
          quoteVersion,
          expiresAt: target.expires,
          senderName: sender.name?.trim() || sender.email,
          signerEmail: target.email,
          signerName: target.name,
          signingUrl: url,
        });
        handedOff = true;
        const result = await mail.send(msg, {
          idempotencyKey: "signudoc-link-" + requestId,
        });
        if (
          !result.messageId ||
          result.rejected.length ||
          !result.accepted.includes(target.email)
        )
          throw pending();
        await db.query(
          "update dual_invitation_controls set state='sent',message_id=$2 where id=$1",
          [requestId, result.messageId],
        );
        await recordEmailSent(
          {
            envelopeId: envelope,
            signerId: target.id,
            recipient: target.email,
            messageId: result.messageId,
            template: "signing_invitation",
          },
          db,
        );
      });
    } catch (error) {
      if (handedOff)
        return {
          state:
            (await opFor(db, requestId))?.state === "sent" ? "sent" : "unknown",
        };
      await db.query(
        "update dual_invitation_controls set state='ready' where id=$1 and state='unknown'",
        [requestId],
      );
      throw error;
    }
    return { state: "sent" };
  });
}
