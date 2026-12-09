import { sha256Hex } from "./snapshot.ts";
import { envelopeAssurance, frozenAssurance } from "./assurance.ts";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { workspaceIdOfOwner } from "../envelope-owner.ts";
import {
  isTenantRouting,
  routingGroupsOf,
  routingPredecessor,
  signedStageOf,
  frozenRoutingOf,
  TENANT_V2_POLICY,
  type TenantRouting,
} from "./protocol.ts";
import {
  approvalClearSql,
  tenantRoutingColumnsExist,
  tenantV2TablesExist,
} from "./store.ts";

// What signing (src/lib/signing.ts) asks of an owner-update-v2 agreement:
// whether an envelope is one, and, inside the transaction that takes a
// guest's signature (the envelope's row already held), whether it is still
// exactly that guest's turn. Every other envelope answers "no" and is
// untouched.
//
// A parallel agreement (protocol.ts, TENANT_ROUTINGS) gave every guest their
// turn at Send: any of them may sign first, and none waits for another.

/**
 * Whether an envelope is a record version 2 workspace agreement. Asked
 * before a submission is taken: its next guest is then never activated by
 * the submission itself, and its completion emails wait, whatever the
 * enrollment row says (worker.ts releases both once Dual shows the stage).
 */
export async function isTenantV2Envelope(
  ownerRef: string,
  envelopeId: string,
  database: DbExecutor,
): Promise<boolean> {
  return (await tenantV2RoutingOf(ownerRef, envelopeId, database)) !== null;
}

/**
 * The routing of a record version 2 workspace agreement, as its draft is
 * marked ("ordered" until the column exists); null for every other envelope.
 * Asked before a submission is taken, to know which way it goes: inside its
 * transaction, tenantV2TurnProblem checks it again against the routing the
 * agreement was recorded with.
 */
export async function tenantV2RoutingOf(
  ownerRef: string,
  envelopeId: string,
  database: DbExecutor,
): Promise<TenantRouting | null> {
  if (
    workspaceIdOfOwner(ownerRef) === null ||
    !(await tenantV2TablesExist(database))
  ) {
    return null;
  }

  const routingColumn = await tenantRoutingColumnsExist(database);
  const row = await queryOne<{
    recordVersion: number | string;
    routing: string;
  }>(
    database,
    `SELECT tenant_record_version AS "recordVersion",
            ${routingColumn ? "tenant_routing" : "'ordered'::text"} AS routing
     FROM envelopes WHERE id = $1`,
    [envelopeId],
  );

  if (Number(row?.recordVersion) !== 2) {
    return null;
  }

  // A value this app does not know is taken the ordered way, and refused
  // under the lock, where it is not the routing recorded.
  return isTenantRouting(row?.routing) ? row.routing : "ordered";
}

/**
 * Inside the transaction that takes a guest's signature, with the envelope's
 * row already held: why it is not, right now, exactly this guest's turn of
 * this record version 2 agreement, or null when it is. The envelope inside
 * its deadline; the agreement recorded under owner-update-v2 with as many
 * guests as it has, and with `routing`, the way the submission was taken
 * (its frozen manifest's and its draft's); this guest's link inside its own
 * deadline; their turn given by this app (invitations.ts), with the link
 * they hold; and:
 *
 *   ordered   every guest before them signed and every one after still
 *             waiting;
 *   parallel  every guest given their turn at Send (none waiting, none
 *             declined, each marked as given it with the others,
 *             signers.parallel_turn), and theirs resting on the issued
 *             record confirmed on Dual. Whoever else has signed already does
 *             not matter.
 */
export async function tenantV2TurnProblem(
  tx: DbExecutor,
  input: {
    envelopeId: string;
    now: number;
    routing: TenantRouting;
    signerId: string;
    /** Control transaction validating an invitation whose bearer is disabled. */
    heldInvitationHash?: string;
  },
): Promise<string | null> {
  const routingColumn = await tenantRoutingColumnsExist(tx);
  const envelope = await queryOne<{
    approvalClear: boolean;
    signatureLevel: string;
    signatureProvider: string | null;
    manifestHash: string;
    draftRouting: string;
    expiresAt: number | string | null;
    manifest: Buffer | null;
    policy: string | null;
    signerCount: number | string | null;
    status: string;
  }>(
    tx,
    `
      SELECT e.signature_level AS "signatureLevel", e.signature_provider AS "signatureProvider", a.manifest_sha256 AS "manifestHash", e.status, e.expires_at AS "expiresAt", a.policy,
             a.signer_count AS "signerCount", a.manifest,
             ${routingColumn ? "e.tenant_routing" : "'ordered'::text"} AS "draftRouting",
             ${approvalClearSql("e.id")} AS "approvalClear"
      FROM envelopes e
      LEFT JOIN dual_tenant_agreements a ON a.envelope_id = e.id
      WHERE e.id = $1
    `,
    [input.envelopeId],
  );

  if (!envelope || envelope.status !== "sent") {
    return "the agreement is no longer out for signature";
  }

  if (
    envelope.expiresAt !== null &&
    Number(envelope.expiresAt) <= input.now
  ) {
    return "the agreement's deadline has passed";
  }

  if (envelope.policy !== TENANT_V2_POLICY || !envelope.manifest) {
    return "the agreement is not recorded as this app records it";
  }

  if (envelope.approvalClear !== true) {
    return "the agreement has not been approved by its owner on Dual";
  }

  if (
    frozenRoutingOf(envelope.manifest) !== input.routing ||
    envelope.draftRouting !== input.routing
  ) {
    return "the way its guests are invited is not the one it was recorded with";
  }

  if (sha256Hex(envelope.manifest) !== envelope.manifestHash) return "the recorded agreement manifest has changed";
  const assurance = frozenAssurance(envelope.manifest);
  if (assurance !== envelopeAssurance(envelope.signatureLevel, envelope.signatureProvider)) {
    return "the guest certificate policy differs from the recorded agreement";
  }

  const signers = await queryMany<{
    name: string;
    email: string;
    id: string;
    parallelTurn: boolean;
    signOrder: number | string;
    signingTokenExpiresAt: number | string | null;
    signingTokenHash: string | null;
    status: string;
  }>(
    tx,
    `
      SELECT id, name, email, sign_order AS "signOrder", status,
             signing_token_hash AS "signingTokenHash",
             signing_token_expires_at AS "signingTokenExpiresAt",
             ${routingColumn ? "parallel_turn" : "false"} AS "parallelTurn"
      FROM signers
      WHERE envelope_id = $1 AND role = 'signer'
      ORDER BY sign_order ASC, id ASC
    `,
    [input.envelopeId],
  );
  const index = signers.findIndex((signer) => signer.id === input.signerId);
  const signer = signers[index];

  if (
    !signer ||
    signers.length !== Number(envelope.signerCount) ||
    signers.some((candidate, at) => Number(candidate.signOrder) !== at + 1)
  ) {
    return "the guests are not the ones recorded, in their order";
  }

  if (assurance) {
    const manifest = JSON.parse(envelope.manifest.toString("utf8"));
    const recorded = manifest.signers[index];
    const issued = await queryOne<{ snapshot: { manifest_sha256?: string; signer_assurance?: string } }>(
      tx, "SELECT snapshot FROM dual_tenant_writes WHERE envelope_id=$1 AND step='issued' AND settled='confirmed'", [input.envelopeId],
    );
    if (!issued || issued.snapshot?.signer_assurance !== assurance ||
        issued.snapshot.manifest_sha256 !== envelope.manifestHash ||
        recorded?.name !== signer.name || recorded?.email !== signer.email || input.routing !== "ordered") {
      return "the invited certificate holder differs from the confirmed issuance";
    }
  }

  if (signer.status !== "notified") {
    return "it is not this guest's turn";
  }

  if (
    signer.signingTokenExpiresAt !== null &&
    Number(signer.signingTokenExpiresAt) < input.now
  ) {
    return "this guest's link has expired";
  }

  const groups = routingGroupsOf(input.routing, signers.length);
  const group = groups[index]!;
  if (input.routing !== "ordered") {
    if (
      signers.some(
        (other, i) => groups[i]! < group ? other.status !== "signed" :
          groups[i]! > group ? other.status !== "pending" :
          (other.status !== "notified" && other.status !== "signed") || other.parallelTurn !== true,
      )
    ) {
      return "not every guest of this agreement has their turn";
    }
  } else if (
    signers.slice(0, index).some((before) => before.status !== "signed") ||
    signers.slice(index + 1).some((after) => after.status !== "pending")
  ) {
    return "the guests before this one have not all signed, or one after already has a turn";
  }

  const invitation = await queryOne<{
    predecessorActionId: string;
    predecessorStep: string;
    routing: string;
    signerId: string;
    tokenSha256: string;
  }>(
    tx,
    `
      SELECT signer_id AS "signerId", token_sha256 AS "tokenSha256",
             predecessor_step AS "predecessorStep",
             predecessor_action_id AS "predecessorActionId",
             ${routingColumn ? "routing" : "'ordered'::text AS routing"}
      FROM dual_tenant_invitations
      WHERE envelope_id = $1 AND position = $2
    `,
    [input.envelopeId, index + 1],
  );

  if (
    !invitation ||
    invitation.signerId !== signer.id ||
    invitation.tokenSha256 !== (signer.signingTokenHash ?? input.heldInvitationHash) ||
    invitation.routing !== input.routing
  ) {
    return "this guest's turn was not given by this app";
  }

  if (input.routing !== "ordered") {
    const predecessor = routingPredecessor(index + 1, input.routing);
    const step = predecessor === 0 ? "issued" : signedStageOf(predecessor);
    // Their turn rests on exactly the issued record confirmed on Dual.
    const issued = await queryMany<{ resultId: string | null }>(
      tx,
      `
        SELECT result_id AS "resultId"
        FROM dual_tenant_writes
        WHERE envelope_id = $1 AND step = $2 AND settled = 'confirmed'
      `,
      [input.envelopeId, step],
    );

    if (
      invitation.predecessorStep !== step ||
      issued.length !== 1 ||
      !issued[0]!.resultId ||
      invitation.predecessorActionId !== issued[0]!.resultId
    ) {
      return "this guest's turn does not rest on the issued record confirmed on Dual";
    }
  }

  return null;
}
