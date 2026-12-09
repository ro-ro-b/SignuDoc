import { createHash } from "node:crypto";
import { z } from "zod";
import { TenantError } from "../dual-tenant/protocol.ts";
import type { DbExecutor } from "../db/connection.ts";
import { MAX_ARCHIVE_EVIDENCE_BYTES } from "../dual-archive/evidence.ts";

// The same complete-file digest accompanies every range so a client can
// detect a change between requests before assembling a file.
export const byteRange = {
  offset: z.number().int().nonnegative().default(0),
  length: z
    .number()
    .int()
    .min(1)
    .max(48 * 1024)
    .default(12 * 1024),
};

export function fileChunk(bytes: Uint8Array, offset: number, length: number) {
  if (offset > bytes.byteLength)
    throw new TenantError(
      "invalid_request",
      "The offset is beyond the end of this file.",
      400,
    );
  const end = Math.min(offset + length, bytes.byteLength);
  return {
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    offset,
    nextOffset: end < bytes.byteLength ? end : null,
    base64: Buffer.from(bytes.subarray(offset, end)).toString("base64"),
  };
}

type ArchiveTarget = {
  workspaceId: string;
  envelopeId: string;
  revision: number;
  actionId: string;
};

/** Archive readbacks include a fresh observation timestamp. Later ranges must
 * come from exactly the observation returned on the first request. */
export async function archiveEvidenceChunk(
  db: DbExecutor,
  target: ArchiveTarget,
  offset: number,
  length: number,
  expectedSha256: string | undefined,
  capture: () => Promise<Buffer>,
) {
  if (offset > MAX_ARCHIVE_EVIDENCE_BYTES)
    throw new TenantError(
      "invalid_request",
      "The offset exceeds the maximum archive evidence size.",
      400,
    );
  const key = [
    target.workspaceId,
    target.envelopeId,
    target.revision,
    target.actionId,
  ];
  if (offset > 0 && !expectedSha256)
    throw new TenantError(
      "invalid_request",
      "Use the SHA-256 from the first evidence chunk.",
      400,
    );
  const read = async () =>
    (
      await db.query<{ size: number; sha256: string; chunk: Buffer }>(
        `SELECT octet_length(evidence) AS size, sha256, substring(evidence FROM $5 FOR $6) AS chunk
       FROM signudoc_mcp_archive_snapshots WHERE workspace_id=$1 AND envelope_id=$2 AND revision=$3
         AND action_id=$4 AND expires_at > now()`,
        [...key, offset + 1, length],
      )
    ).rows[0];
  const changed = () =>
    new TenantError(
      "conflict",
      "The evidence snapshot expired or changed. Restart at offset zero.",
      409,
    );
  let snapshot = await read();
  if (!snapshot) {
    if (expectedSha256) throw changed();
    const bytes = await capture();
    await db.query(
      "DELETE FROM signudoc_mcp_archive_snapshots WHERE workspace_id=$1 AND expires_at <= now()",
      [target.workspaceId],
    );
    // Simultaneous first requests share whichever verified snapshot committed
    // first. An old revision cannot overwrite a more recent archive action.
    await db.query(
      `INSERT INTO signudoc_mcp_archive_snapshots(workspace_id,envelope_id,revision,action_id,sha256,evidence,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')
       ON CONFLICT (workspace_id,envelope_id) DO UPDATE SET
         revision=excluded.revision,action_id=excluded.action_id,sha256=excluded.sha256,
         evidence=excluded.evidence,expires_at=excluded.expires_at
       WHERE signudoc_mcp_archive_snapshots.revision < excluded.revision`,
      [...key, createHash("sha256").update(bytes).digest("hex"), bytes],
    );
    snapshot = await read();
  }
  if (!snapshot || (expectedSha256 && expectedSha256 !== snapshot.sha256))
    throw changed();
  if (offset > snapshot.size)
    throw new TenantError(
      "invalid_request",
      "The offset is beyond the end of this evidence export.",
      400,
    );
  const next = offset + snapshot.chunk.length;
  return {
    offset,
    nextOffset: next < snapshot.size ? next : null,
    sizeBytes: snapshot.size,
    sha256: snapshot.sha256,
    base64: snapshot.chunk.toString("base64"),
  };
}
