import { constants } from "node:fs";
import {
  link,
  mkdtemp,
  open,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

import { VERDICT } from "../public/verify/dual/lib/seal-check.js";
import {
  checkAgainstDual,
  checkTenantFileSeal,
  recordProblems,
} from "../public/verify/tenant/record-check.js";
import { decryptArchivePdf } from "../src/lib/dual-archive/crypto.ts";
import {
  archiveEvidenceTransport,
  captureArchiveEvidence,
  MAX_ARCHIVE_EVIDENCE_BYTES,
  openArchiveEvidence,
  readArchivePublicJson,
} from "../src/lib/dual-archive/evidence.ts";
import {
  archiveAssetPathIsValid,
  readArchiveIpfsAsset,
} from "../src/lib/dual-archive/ipfs.ts";
import {
  ARCHIVE_MAX_ASSET_BYTES,
  archiveCopyCommitment,
  archiveDigest,
  archiveNetwork,
  archiveRecoveryOrigin,
  archiveRecoveryKitSchema,
  decodeArchiveAsset,
  proveArchiveReceipt,
  type ArchiveRecoveryKit,
} from "../src/lib/dual-archive/proof.ts";

type Source = { asset: string } | { rpc: string } | { gateway: string };
type EvidenceInput = { path: string; expectedSha256: string };
type Destination =
  | { kind: "pdf"; path: string; evidence?: EvidenceInput }
  | { kind: "evidence"; path: string };
const USAGE = `node scripts/recover-dual-archive.ts --kit <kit.json>
  (--asset <encrypted asset> | --rpc <Kubo API URL> | --gateway <gateway origin>)
  (--out <new.pdf> | --export-evidence <new.json>)
  [--evidence <saved.json> --evidence-sha256 <independently retained SHA-256>]`;
const MAX_KIT_BYTES = 512 * 1024;

// A stage message can safely be printed regardless of the error from a parser,
// file path, transport, or user-supplied recovery kit.
class RecoveryError extends Error {}
async function stage<T>(
  message: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new RecoveryError(message);
  }
}

async function readFileBounded(path: string, maxBytes: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > maxBytes) throw new Error();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
      );
      if (bytesRead === 0) throw new Error();
      offset += bytesRead;
    }
    if ((await file.read(Buffer.alloc(1))).bytesRead) throw new Error();
    return bytes;
  } finally {
    await file.close();
  }
}

// A short or failed write stays private. link() publishes the complete file
// atomically and refuses an existing destination, including a symlink.
async function publishVerifiedFile(path: string, bytes: Buffer) {
  const dir = await mkdtemp(join(dirname(path), ".signudoc-recovery-"));
  const temp = join(dir, "verified");
  try {
    await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
    await link(temp, path);
  } finally {
    try {
      await unlink(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      await rmdir(dir);
    }
  }
}

function checkKit(kit: ArchiveRecoveryKit) {
  const record = kit.agreementRecord;
  const snapshot = kit.receipt.snapshot;
  const stages = record.stages;
  const last = Array.isArray(stages) ? stages.at(-1) : undefined;
  if (
    !archiveAssetPathIsValid(kit.copies.ipfsPath) ||
    archiveCopyCommitment(kit.copies, kit.storageConfirmations) !==
      snapshot.storage_receipt_sha256 ||
    kit.storageConfirmations?.some(
      ({ target }) =>
        (target.network ?? "sandbox") !== archiveNetwork(snapshot) ||
        target.organizationId !== snapshot.organization_id ||
        target.archiveObjectId !== kit.receipt.objectId ||
        target.revision !== snapshot.revision ||
        target.ipfsPath !== kit.copies.ipfsPath ||
        target.assetSha256 !== snapshot.asset_sha256 ||
        target.retainedUntil !== snapshot.retained_until,
    ) ||
    recordProblems(record).length > 0 ||
    record.dual_origin !== archiveRecoveryOrigin(kit) ||
    typeof record.owner !== "string" ||
    record.owner.toLowerCase() !== kit.ownerAddress.toLowerCase() ||
    record.organization_id !== snapshot.organization_id ||
    record.object_id !== snapshot.agreement_object_id ||
    last?.stage !== "completed" ||
    last.action_id !== snapshot.completion_action_id ||
    record.final_sha256 !== snapshot.sealed_pdf_sha256 ||
    last.snapshot?.final_sha256 !== snapshot.sealed_pdf_sha256
  )
    throw new Error();
}

async function verifyArchive(
  kitPath: string,
  source: Source,
  destination: Destination,
) {
  const kit = await stage(
    "The recovery kit could not be read or its commitments do not match.",
    async () => {
      const parsed = archiveRecoveryKitSchema.parse(
        JSON.parse(
          (await readFileBounded(kitPath, MAX_KIT_BYTES)).toString("utf8"),
        ),
      );
      checkKit(parsed);
      return parsed;
    },
  );
  const evidenceInput =
    destination.kind === "pdf" ? destination.evidence : undefined;
  const historical = evidenceInput
    ? await stage(
        "The saved evidence fingerprint or recovery-kit commitment did not match.",
        async () =>
          openArchiveEvidence(
            await readFileBounded(
              evidenceInput.path,
              MAX_ARCHIVE_EVIDENCE_BYTES,
            ),
            evidenceInput.expectedSha256,
            kit,
          ),
      )
    : undefined;
  const capture =
    destination.kind === "evidence"
      ? captureArchiveEvidence(
          readArchivePublicJson,
          archiveNetwork(kit.receipt.snapshot),
        )
      : undefined;
  const getJson = historical?.read ?? capture?.read ?? readArchivePublicJson;
  const evidenceLabel = historical
    ? "The saved Dual evidence"
    : `Dual ${archiveNetwork(kit.receipt.snapshot)}`;
  await stage(
    `${evidenceLabel} could not confirm the archive receipt and owner.`,
    () =>
      proveArchiveReceipt(
        archiveEvidenceTransport(getJson, archiveNetwork(kit.receipt.snapshot)),
        kit.ownerAddress,
        kit.receipt,
        true,
      ),
  );
  const asset = await stage(
    "The encrypted archive asset could not be read.",
    () =>
      "asset" in source
        ? readFileBounded(source.asset, ARCHIVE_MAX_ASSET_BYTES)
        : readArchiveIpfsAsset(
            source,
            kit.copies.ipfsPath,
            ARCHIVE_MAX_ASSET_BYTES,
            archiveNetwork(kit.receipt.snapshot),
          ),
  );
  const { snapshot } = kit.receipt;
  const pdf = await stage(
    "The encrypted asset, recovery key or PDF digest did not verify.",
    () =>
      decryptArchivePdf(
        decodeArchiveAsset(asset, snapshot.asset_sha256),
        kit.recoveryKey,
        {
          sealedPdfSha256: snapshot.sealed_pdf_sha256,
          ciphertextSha256: snapshot.ciphertext_sha256,
        },
      ),
  );
  const record = kit.agreementRecord;
  try {
    await stage(
      "The installation certificate and whole-file PDF seal did not verify.",
      async () => {
        const result = await checkTenantFileSeal(
          record,
          pdf,
          "the recovery kit's agreement record",
        );
        z.object({
          verdict: z.literal(VERDICT.VALID_PINNED),
          pin: z.object({ matches: z.literal(true) }),
          coverage: z.object({ covers_whole_file: z.literal(true) }),
        }).parse(result);
      },
    );
    await stage(
      `${evidenceLabel} could not confirm the completed agreement.`,
      async () => {
        const result = await checkAgainstDual({
          record,
          fileSha256: snapshot.sealed_pdf_sha256,
          sealHolds: true,
          getJson,
        });
        if (result.outcome !== "pass") throw new Error();
      },
    );
    if (capture) {
      const bytes = await stage(
        "The verified evidence could not be packaged.",
        () => capture.bytes(kit),
      );
      await stage(
        "The evidence could not be saved. Choose a new output file in a writable directory.",
        () => publishVerifiedFile(destination.path, bytes),
      );
      return {
        kind: "capture" as const,
        sha256: archiveDigest(bytes),
      };
    }
    await stage(
      "The saved evidence contains responses outside this verification.",
      () => historical?.assertComplete(),
    );
    await stage(
      "The verified PDF could not be saved. Choose a new output file in a writable directory.",
      () => publishVerifiedFile(destination.path, pdf),
    );
    return historical
      ? { kind: "historical" as const, observedAt: historical.observedAt }
      : { kind: "live" as const };
  } finally {
    pdf.fill(0);
  }
}

export async function recoverArchive(
  kitPath: string,
  outputPath: string,
  source: Source,
  evidence?: EvidenceInput,
) {
  await verifyArchive(kitPath, source, {
    kind: "pdf",
    path: outputPath,
    evidence,
  });
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === "--help") {
    console.log(USAGE);
    return;
  }
  const { values } = await stage(USAGE, () =>
    parseArgs({
      options: {
        kit: { type: "string" },
        out: { type: "string" },
        rpc: { type: "string" },
        gateway: { type: "string" },
        asset: { type: "string" },
        "export-evidence": { type: "string" },
        evidence: { type: "string" },
        "evidence-sha256": { type: "string" },
      },
    }),
  );
  const capture = values["export-evidence"];
  const evidencePath = values.evidence;
  const expectedSha256 = values["evidence-sha256"];
  if (
    !values.kit ||
    Boolean(values.out) === Boolean(capture) ||
    Boolean(evidencePath) !== Boolean(expectedSha256) ||
    (capture && evidencePath) ||
    [values.rpc, values.gateway, values.asset].filter(Boolean).length !== 1
  )
    throw new RecoveryError(USAGE);
  const source = values.rpc
    ? { rpc: values.rpc }
    : values.gateway
      ? { gateway: values.gateway }
      : { asset: values.asset! };
  const result = await verifyArchive(
    values.kit,
    source,
    capture
      ? { kind: "evidence", path: capture }
      : {
          kind: "pdf",
          path: values.out!,
          evidence:
            evidencePath && expectedSha256
              ? { path: evidencePath, expectedSha256 }
              : undefined,
        },
  );
  if (result.kind === "capture") {
    console.log(
      "Verified the archive, completed agreement and seal against the archive’s live Dual network. Saved public responses without the PDF or recovery key.",
    );
    console.log(`Save this evidence fingerprint separately: ${result.sha256}`);
  } else if (result.kind === "historical") {
    console.log(
      `Recovered the sealed PDF and verified it against the trusted network-bound Dual capture from ${result.observedAt}. No live Dual lookup was made. Current Dual status was not checked.`,
    );
  } else {
    console.log(
      "Verified the network-bound Dual archive, completed agreement and whole-file PDF seal. Saved the recovered PDF.",
    );
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(
      error instanceof RecoveryError
        ? error.message
        : "Archive recovery failed.",
    );
    process.exitCode = 1;
  });
}
