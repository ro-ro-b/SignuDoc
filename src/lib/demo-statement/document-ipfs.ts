import { createHash } from "node:crypto";
import { type z } from "zod";
import { type DbExecutor, queryOne } from "../db/connection.ts";
import { archiveEnvelopePlaintextLength } from "../dual-archive/envelope.ts";
import { archiveRpcEndpoint, createArchiveIpfs } from "../dual-archive/ipfs.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  DOCUMENT_BACKUP_MAX_BYTES,
  type documentBackupCommand,
  type DocumentBackupHealth,
  type DocumentBackupIdentity,
} from "./document-backup-contract.ts";
import { DOCUMENT_REFERENCE } from "./policy.ts";
import { requireSandboxDocumentWorkspace } from "./service.ts";

type Command = z.infer<typeof documentBackupCommand>;
type Archive = ReturnType<typeof createArchiveIpfs>;
type Backup = { cid: string; ciphertext_sha256: string; verified: boolean };
type BackupKey = [workspaceId: string, reference: string];
type Copy = DocumentBackupHealth["copies"][number];
type CopyCheck = {
  role: Copy["role"];
  endpoint_fingerprint: string;
  status: Exclude<Copy["status"], "unchecked">;
  checked_at: Date;
};
type StorageNode = Pick<Copy, "role" | "provider"> & {
  archive: Archive;
  fingerprint: string;
};

function displayName(value: string | undefined, fallback: string) {
  const name = value?.trim();
  return name &&
    /^[\p{L}\p{N}][\p{L}\p{N} ()'&-]{0,79}$/u.test(name) &&
    !/^(Basic|Bearer) /i.test(name)
    ? name
    : fallback;
}

function configuredNodes() {
  const nodes: StorageNode[] = [];
  const origins = new Set<string>();
  const configs = [
    {
      role: "primary",
      apiUrl: process.env.SIGNUDOC_DOCUMENT_IPFS_RPC_URL,
      authorization: process.env.SIGNUDOC_DOCUMENT_IPFS_RPC_AUTHORIZATION,
      provider: process.env.SIGNUDOC_DOCUMENT_IPFS_PRIMARY_NAME,
      fallbackName: "Primary IPFS node",
    },
    {
      role: "replica",
      apiUrl: process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL,
      authorization:
        process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_AUTHORIZATION,
      provider: process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_NAME,
      fallbackName: "Replica IPFS node",
    },
  ] as const;
  for (const config of configs) {
    const apiUrl = config.apiUrl?.trim();
    if (!apiUrl) continue;
    try {
      const { origin } = archiveRpcEndpoint(apiUrl);
      if (origins.has(origin)) continue;
      const authorization = config.authorization?.trim();
      const archive = createArchiveIpfs({
        apiUrl,
        authorization,
        offline: true,
      });
      origins.add(origin);
      nodes.push({
        role: config.role,
        provider: displayName(config.provider, config.fallbackName),
        archive,
        fingerprint: createHash("sha256")
          .update(JSON.stringify([origin, authorization ?? ""]))
          .digest("hex"),
      });
    } catch {
      // A broken node configuration cannot be used to verify or recover a copy.
    }
  }
  return nodes;
}

export function documentIpfsConfigured() {
  return configuredNodes().length > 0;
}

function unavailable() {
  return new TenantError(
    "not_ready",
    "Encrypted IPFS backup is unavailable in this workspace.",
    503,
  );
}

function backupConflict() {
  return new TenantError(
    "conflict",
    "This document already has a backup or a save in progress. Use its recovery kit.",
    409,
  );
}

function sha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeCiphertext(base64: string, expectedSha256: string) {
  const bytes = Buffer.from(base64, "base64");
  if (
    bytes.byteLength > DOCUMENT_BACKUP_MAX_BYTES ||
    bytes.toString("base64") !== base64 ||
    archiveEnvelopePlaintextLength(bytes) === null ||
    sha256(bytes) !== expectedSha256
  ) {
    throw new TenantError(
      "invalid_request",
      "The encrypted copy does not match its format or fingerprint.",
      400,
    );
  }
  return bytes;
}

async function identify(archive: Archive, ciphertext: Uint8Array) {
  try {
    return await archive.identify(ciphertext);
  } catch {
    throw unavailable();
  }
}

async function exactRead(
  archive: Archive,
  backup: DocumentBackupIdentity,
  expected?: Buffer,
) {
  const readback = await archive.get(backup.cid, DOCUMENT_BACKUP_MAX_BYTES);
  if (
    sha256(readback) !== backup.ciphertextSha256 ||
    (expected && !readback.equals(expected))
  ) {
    throw new Error("Encrypted copy does not match storage evidence.");
  }
  return readback;
}

async function exactCopy(
  archive: Archive,
  backup: DocumentBackupIdentity,
  expected?: Buffer,
) {
  const [pin, read] = await Promise.allSettled([
    archive.isPinned(backup.cid),
    exactRead(archive, backup, expected),
  ]);
  if (pin.status !== "fulfilled" || !pin.value || read.status !== "fulfilled") {
    throw new Error("The encrypted copy could not be verified.");
  }
}

async function requireIssuedDocument(
  context: TenantContext,
  presence: SenderPresence,
  reference: string,
) {
  const workspaceId = requireSandboxDocumentWorkspace(context, presence);
  const issuance = DOCUMENT_REFERENCE.test(reference)
    ? await queryOne<{ file_sha256: string }>(
        context.database,
        `select upload_sha256 as file_sha256 from public.signudoc_demo_statements
         where workspace_id=$1 and reference=$2 and document_type is not null
           and issuer_held and pdf_bytes is null and anchor is not null and publishing_wallet=$3
           and proof->>'reference' = reference and proof->>'fileSha256' = upload_sha256`,
        [
          workspaceId,
          reference,
          presence.workspace.walletAddress?.toLowerCase(),
        ],
      )
    : null;
  if (!issuance) {
    throw new TenantError(
      "not_found",
      "This issuer-held document could not be found.",
      404,
    );
  }
  return {
    key: [workspaceId, reference] satisfies BackupKey,
    fileSha256: issuance.file_sha256,
  };
}

function readBinding(db: DbExecutor, key: BackupKey) {
  return queryOne<Backup>(
    db,
    `select cid, ciphertext_sha256, verified
     from public.signudoc_document_encrypted_backups where workspace_id=$1 and reference=$2`,
    key,
  );
}

async function confirmBinding(
  db: DbExecutor,
  key: BackupKey,
  backup: DocumentBackupIdentity,
) {
  const result = await db.query(
    `update public.signudoc_document_encrypted_backups set verified=true
     where workspace_id=$1 and reference=$2 and cid=$3 and ciphertext_sha256=$4`,
    [...key, backup.cid, backup.ciphertextSha256],
  );
  if (result.rowCount !== 1) throw backupConflict();
}

async function checkNodes(
  context: TenantContext,
  key: BackupKey,
  nodes: StorageNode[],
  verify: (archive: Archive) => Promise<void>,
) {
  const results = await Promise.all(
    nodes.map(async ({ archive, role, fingerprint }) => {
      const status = await verify(archive).then(
        () => "verified",
        () => "unavailable",
      );
      await context.database.query(
        `insert into public.signudoc_document_backup_checks as previous
           (workspace_id, reference, role, endpoint_fingerprint, status, checked_at)
         values ($1,$2,$3,$4,$5,$6)
         on conflict (workspace_id, reference, role, endpoint_fingerprint) do update
           set status=excluded.status, checked_at=excluded.checked_at
           where previous.checked_at <= excluded.checked_at`,
        [...key, role, fingerprint, status, new Date(context.now())],
      );
      return status;
    }),
  );
  return results.includes("verified");
}

async function backupHealth(
  db: DbExecutor,
  key: BackupKey,
  binding: Backup | null,
  nodes: StorageNode[],
): Promise<{ backup: DocumentBackupHealth | null }> {
  if (!binding) return { backup: null };
  const checks = nodes.length
    ? (
        await db.query<CopyCheck>(
          `select role, endpoint_fingerprint, status, checked_at
         from public.signudoc_document_backup_checks
         where workspace_id=$1 and reference=$2 and endpoint_fingerprint=any($3::text[])`,
          [...key, nodes.map(({ fingerprint }) => fingerprint)],
        )
      ).rows
    : [];
  const copies: Copy[] = nodes.map(({ role, provider, fingerprint }) => {
    const check = checks.find(
      (entry) =>
        entry.role === role && entry.endpoint_fingerprint === fingerprint,
    );
    return {
      role,
      provider,
      status: check?.status ?? "unchecked",
      checkedAt: check?.checked_at.toISOString() ?? null,
    };
  });
  return {
    backup: {
      cid: binding.cid,
      verifiedCopies: copies.filter((copy) => copy.status === "verified")
        .length,
      copies,
      retentionOwner: displayName(
        process.env.SIGNUDOC_DOCUMENT_IPFS_RETENTION_OWNER,
        "Workspace storage operator",
      ),
    },
  };
}

export async function readDocumentBackupHealth(
  context: TenantContext,
  presence: SenderPresence,
  reference: string,
) {
  const { key } = await requireIssuedDocument(context, presence, reference);
  const binding = await readBinding(context.database, key);
  return backupHealth(context.database, key, binding, configuredNodes());
}

export async function runDocumentBackup(
  context: TenantContext,
  presence: SenderPresence,
  reference: string,
  command: Command,
) {
  const { key, fileSha256 } = await requireIssuedDocument(
    context,
    presence,
    reference,
  );
  if (fileSha256 !== command.fileSha256) {
    throw new TenantError(
      "mismatch",
      "The backup does not match the issued receipt’s fingerprint.",
      409,
    );
  }
  const db = context.database;
  const nodes = configuredNodes();
  let binding = await readBinding(db, key);
  if (command.action === "check") {
    if (binding) {
      const backup = {
        cid: binding.cid,
        ciphertextSha256: binding.ciphertext_sha256,
        fileSha256,
      };
      const verified = await checkNodes(context, key, nodes, (archive) =>
        exactCopy(archive, backup),
      );
      if (!binding.verified && verified) await confirmBinding(db, key, backup);
    }
    return backupHealth(db, key, binding, nodes);
  }

  if (!nodes.length) throw unavailable();
  let resuming = binding !== null;
  const { ciphertextSha256 } = command;
  if (command.action === "recover") {
    if (
      binding?.cid !== command.cid ||
      binding.ciphertext_sha256 !== ciphertextSha256
    ) {
      throw new TenantError(
        "not_found",
        "This recovery kit does not match a saved backup for this document.",
        404,
      );
    }
    for (const { archive } of nodes) {
      const readback = await exactRead(archive, command).catch(() => null);
      if (!readback) continue;
      if (!binding.verified) await confirmBinding(db, key, command);
      return { fileSha256, readback };
    }
    throw new TenantError(
      "not_ready",
      "The encrypted backup could not be retrieved and verified. Keep your recovery kit and try again.",
      503,
    );
  }

  const ciphertext = decodeCiphertext(command.ciphertext, ciphertextSha256);
  if (command.action === "prepare") {
    if (binding) throw backupConflict();
    return {
      cid: await identify(nodes[0].archive, ciphertext),
      ciphertextSha256,
      fileSha256,
    };
  }

  const backup = { cid: command.cid, ciphertextSha256, fileSha256 };
  if (!binding) {
    if ((await identify(nodes[0].archive, ciphertext)) !== backup.cid) {
      throw new TenantError(
        "mismatch",
        "The encrypted copy does not match the recovery kit’s IPFS address.",
        409,
      );
    }
    // Reserve the exact copy before pinning so a retry or competing tab cannot
    // replace the kit or store a second encrypted copy for the same document.
    const inserted = await queryOne<Backup>(
      db,
      `insert into public.signudoc_document_encrypted_backups (workspace_id, reference, cid, ciphertext_sha256)
       values ($1,$2,$3,$4) on conflict (workspace_id, reference) do nothing
       returning cid, ciphertext_sha256, verified`,
      [...key, backup.cid, ciphertextSha256],
    );
    binding = inserted ?? (await readBinding(db, key));
    resuming = !inserted;
  }
  if (
    binding?.cid !== backup.cid ||
    binding.ciphertext_sha256 !== ciphertextSha256
  ) {
    throw backupConflict();
  }

  const saved = await checkNodes(context, key, nodes, async (archive) => {
    // A save retry can reconcile a pinned copy whose previous response was lost.
    const alreadyPinned =
      resuming &&
      (await exactCopy(archive, backup, ciphertext).then(
        () => true,
        () => false,
      ));
    if (alreadyPinned) return;
    if ((await archive.put(ciphertext)) !== backup.cid) throw new Error();
    await exactCopy(archive, backup, ciphertext);
  });
  if (!saved) {
    throw new TenantError(
      "not_ready",
      "The encrypted backup could not be confirmed. Keep your recovery kit to retry the same backup.",
      503,
    );
  }
  if (!binding.verified) await confirmBinding(db, key, backup);
  return backup;
}
