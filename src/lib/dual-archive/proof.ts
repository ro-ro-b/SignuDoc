import {
  workspaceNetwork,
  type WorkspaceNetwork,
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
} from "../dual-workspace/protocol.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  callTenantDual,
  type TenantOperationName,
  type TenantTransport,
} from "../dual-tenant/client.ts";
import {
  parseActionLogs,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
} from "../dual-tenant/contract.ts";
import {
  ACTION_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  HEX64_PATTERN,
} from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { ARCHIVE_MAX_ASSET_BYTES } from "./limits.ts";
import {
  MAX_ARCHIVE_STORAGE_OPERATORS,
  archiveStorageConfirmationSchema,
  type ArchiveStorageConfirmation,
} from "./storage-terms.ts";

export const ARCHIVE_SCHEMA = "signudoc-agreement-archive-v1";
export const ARCHIVE_ASSET_SCHEMA = "signudoc-archive-ciphertext-v1";
export const ARCHIVE_KIT_SCHEMA = "signudoc-archive-recovery-v1";
export const ARCHIVE_TERM_MS = 365 * 24 * 60 * 60 * 1000;
export const ARCHIVE_MAX_REVISION = 24;
export { ARCHIVE_MAX_ASSET_BYTES, ARCHIVE_MAX_PDF_BYTES } from "./limits.ts";

export const archiveDigest = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const hashJson = (value: unknown) => archiveDigest(canonicalJson(value));
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

const dualId = z.string().regex(DUAL_ID_PATTERN);
const actionId = z.string().regex(ACTION_ID_PATTERN);
const hash = z.string().regex(HEX64_PATTERN);
const stateHash = z.string().regex(/^0x[0-9a-f]{64}$/);
export const archiveAnchorSchema = z.strictObject({
  schema: z.literal(ARCHIVE_SCHEMA),
  network: z.enum(["mainnet", "sandbox"]).optional(),
  organization_id: dualId,
  agreement_object_id: dualId,
  completion_action_id: actionId,
  sealed_pdf_sha256: hash,
});
export const archiveSnapshotSchema = archiveAnchorSchema.extend({
  ciphertext_sha256: hash,
  asset_sha256: hash,
  storage_receipt_sha256: hash,
  revision: z.number().int().min(1).max(ARCHIVE_MAX_REVISION),
  retained_until: z.number().int().positive().max(8_640_000_000_000_000),
});
export const archiveCopiesSchema = z.strictObject({
  dualStorageId: dualId,
  dualIpfsId: dualId,
  ipfsPath: z
    .string()
    .max(2054)
    .regex(
      /^\/ipfs\/(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{16,120})(?:\/[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,254})*$/,
    ),
});
export const archiveReceiptSchema = z.strictObject({
  templateId: dualId,
  objectId: dualId,
  actionId,
  nonce: z.number().int().nonnegative(),
  stateHash,
  previousStateHash: stateHash.nullable(),
  stateChangeId: dualId,
  feeWei: z
    .string()
    .regex(/^[0-9]{1,78}$/)
    .nullable(),
  snapshot: archiveSnapshotSchema,
});
export const archiveRecoveryKitSchema = z.strictObject({
  schema: z.literal(ARCHIVE_KIT_SCHEMA),
  ownerAddress: z.string().regex(DUAL_ADDRESS_PATTERN),
  agreementRecord: z.record(z.string(), z.unknown()),
  copies: archiveCopiesSchema,
  receipt: archiveReceiptSchema,
  recoveryKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  storageConfirmations: z
    .array(archiveStorageConfirmationSchema)
    .min(2)
    .max(MAX_ARCHIVE_STORAGE_OPERATORS)
    .optional(),
});

export const archiveRecoveryManifestSchema = archiveRecoveryKitSchema.omit({
  recoveryKey: true,
});
export type ArchiveRecoveryManifest = z.infer<
  typeof archiveRecoveryManifestSchema
>;

export type ArchiveAnchor = z.infer<typeof archiveAnchorSchema>;
export type ArchiveSnapshot = z.infer<typeof archiveSnapshotSchema>;
export type ArchiveCopies = z.infer<typeof archiveCopiesSchema>;
export type ArchiveReceipt = z.infer<typeof archiveReceiptSchema>;
export type ArchiveRecoveryKit = z.infer<typeof archiveRecoveryKitSchema>;
export function archiveCopyCommitment(
  copies: ArchiveCopies,
  confirmations?: readonly ArchiveStorageConfirmation[],
): string {
  if (!confirmations) return hashJson(copies);
  return hashJson({
    schema: "signudoc-archive-storage-commitment-v1",
    copies,
    confirmations: [...confirmations].sort((a, b) =>
      a.operatorId < b.operatorId ? -1 : a.operatorId > b.operatorId ? 1 : 0,
    ),
  });
}
export const archiveActionHash = (snapshot: ArchiveSnapshot) =>
  `0x${hashJson({ custom: snapshot })}`;

export function encodeArchiveAsset(ciphertext: Uint8Array): Buffer {
  const asset = Buffer.from(
    JSON.stringify({
      schema: ARCHIVE_ASSET_SCHEMA,
      ciphertext: Buffer.from(ciphertext).toString("base64"),
    }),
  );
  if (asset.byteLength > ARCHIVE_MAX_ASSET_BYTES)
    throw new Error("Archive asset is too large");
  return asset;
}

export function decodeArchiveAsset(
  asset: Uint8Array,
  expectedHash: string,
): Buffer {
  if (
    asset.byteLength > ARCHIVE_MAX_ASSET_BYTES ||
    archiveDigest(asset) !== expectedHash
  )
    throw new Error("Archive asset SHA-256 mismatch");
  const parsed = z
    .strictObject({
      schema: z.literal(ARCHIVE_ASSET_SCHEMA),
      ciphertext: z.string(),
    })
    .parse(JSON.parse(Buffer.from(asset).toString("utf8")));
  const ciphertext = Buffer.from(parsed.ciphertext, "base64");
  if (ciphertext.toString("base64") !== parsed.ciphertext)
    throw new Error("Archive ciphertext encoding mismatch");
  return ciphertext;
}

export function archiveNetwork(
  snapshot: Pick<ArchiveSnapshot, "network">,
): WorkspaceNetwork {
  return snapshot.network ?? "sandbox";
}

export function archiveRecoveryOrigin(kit: ArchiveRecoveryManifest): string {
  const origin =
    archiveNetwork(kit.receipt.snapshot) === "mainnet"
      ? DUAL_MAINNET_ORIGIN
      : DUAL_SANDBOX_ORIGIN;
  if (
    (archiveNetwork(kit.receipt.snapshot) === "mainnet" ||
      kit.agreementRecord.dual_origin !== undefined) &&
    kit.agreementRecord.dual_origin !== origin
  )
    throw new Error("Archive and agreement networks differ.");
  return origin;
}

export function archiveAnchor(snapshot: ArchiveSnapshot): ArchiveAnchor {
  const {
    schema,
    organization_id,
    agreement_object_id,
    completion_action_id,
    sealed_pdf_sha256,
  } = snapshot;
  return {
    ...(snapshot.network ? { network: snapshot.network } : {}),
    schema,
    organization_id,
    agreement_object_id,
    completion_action_id,
    sealed_pdf_sha256,
  };
}

const receiptLabel = "Receipt";

function receiptMetadataMatches(metadata: Record<string, unknown> | null) {
  return (
    metadata?.name === receiptLabel &&
    (metadata.category ?? "") === "" &&
    (metadata.description ?? "") === ""
  );
}

const actions = [
  { access: { type: "private" }, name: "mint" },
  { name: "update" },
];
export function archiveTemplate(anchor: ArchiveAnchor, assetSha256?: string) {
  // The encrypted asset is unique to an archive and keeps the public name
  // independent of its document fingerprint or agreement identity alone.
  const opaque = assetSha256 !== undefined;
  const name = opaque
    ? `receipt-${archiveDigest(`receipt/${assetSha256}`).slice(0, 32)}`
    : `sd-archive-${hashJson(anchor).slice(0, 32)}`;
  const custom = {
    ...anchor,
    ciphertext_sha256: "",
    asset_sha256: "",
    storage_receipt_sha256: "",
    revision: 0,
    retained_until: 0,
  };
  return {
    name,
    actions,
    factory: { max_supply: 1 },
    object: {
      custom,
      metadata: opaque
        ? { name: receiptLabel }
        : {
            category: "signudoc-archive",
            name,
            description: "Encrypted agreement archive and retained term",
          },
    },
    public_access: { custom: Object.keys(custom) },
  };
}

export function archiveTemplateMatches(
  template: ReturnType<typeof parsePublicTemplate>,
  anchor: ArchiveAnchor,
  mintedCount: number,
  owner?: string,
  assetSha256?: string,
): boolean {
  const expected = archiveTemplate(anchor, assetSha256);
  return (
    template.name === expected.name &&
    template.maxSupply === 1 &&
    template.mintedCount === mintedCount &&
    equal(
      [...template.rawActions].sort((a, b) =>
        String((a as { name?: string }).name).localeCompare(
          String((b as { name?: string }).name),
        ),
      ),
      expected.actions,
    ) &&
    equal(template.custom, expected.object.custom) &&
    (expected.object.metadata.name === receiptLabel
      ? receiptMetadataMatches(template.metadata)
      : Object.entries(expected.object.metadata).every(
          ([key, value]) => template.metadata?.[key] === value,
        )) &&
    (owner === undefined ||
      (template.owner?.toLowerCase() === owner.toLowerCase() &&
        equal(
          [...(template.publicCustom ?? [])].sort(),
          [...expected.public_access.custom].sort(),
        )))
  );
}

async function read(
  transport: TenantTransport,
  operation: TenantOperationName,
  params?: { objectId?: string; templateId?: string },
  query?: Record<string, string>,
) {
  const outcome = await callTenantDual(
    operation,
    { credential: { kind: "none" }, params, query },
    transport,
  );
  if (outcome.kind !== "ok")
    throw new Error("Dual archive readback unavailable");
  return outcome.json;
}

export async function readArchiveActions(
  transport: TenantTransport,
  query: Record<string, string>,
) {
  return parseActionLogs(
    await read(transport, "publicActionLogs", undefined, query),
  );
}

export async function proveArchiveReceipt(
  transport: TenantTransport,
  ownerAddress: string,
  receipt: ArchiveReceipt,
  allowLaterRenewal = false,
) {
  const { actionId, templateId, objectId, snapshot } = receipt;
  if (archiveNetwork(snapshot) !== workspaceNetwork(transport.bases))
    throw new Error("Archive receipt belongs to a different network.");
  const [object, template, history, matchingActions] = await Promise.all([
    read(transport, "publicObject", { objectId }).then(parsePublicObject),
    read(transport, "publicTemplate", { templateId }).then(parsePublicTemplate),
    read(
      transport,
      "publicObjectHistory",
      { objectId },
      {
        limit: String(allowLaterRenewal ? ARCHIVE_MAX_REVISION + 1 : 1),
      },
    ).then(parseObjectHistory),
    readArchiveActions(transport, { id: actionId, limit: "1" }),
  ]);
  const action = matchingActions[0];
  const affected = action?.affected[0];
  const current = archiveSnapshotSchema.parse(object.custom);
  const {
    revision,
    retained_until: retainedUntil,
    storage_receipt_sha256: recordedStorageCommitment,
    ...immutable
  } = snapshot;
  const {
    revision: currentRevision,
    retained_until: currentTerm,
    storage_receipt_sha256: currentStorageCommitment,
    ...currentImmutable
  } = current;
  const change = history.changes.find((row) => row.actionId === actionId);
  const kind = revision === 1 ? "mint" : "update";
  const owner = ownerAddress.toLowerCase();
  const anchor = archiveAnchor(snapshot);
  const expectedTemplate =
    archiveTemplateMatches(template, anchor, 1) ||
    (archiveTemplateMatches(template, anchor, 1, undefined, snapshot.asset_sha256) &&
      receiptMetadataMatches(object.metadata));
  if (
    object.id !== objectId ||
    object.templateId !== templateId ||
    object.owner.toLowerCase() !== owner ||
    object.nonce !== currentRevision ||
    template.id !== templateId ||
    !expectedTemplate ||
    !equal(immutable, currentImmutable) ||
    currentRevision < revision ||
    currentTerm < retainedUntil ||
    (currentRevision === revision
      ? currentTerm !== retainedUntil ||
        currentStorageCommitment !== recordedStorageCommitment ||
        object.stateHash !== receipt.stateHash
      : !allowLaterRenewal ||
        currentTerm <= retainedUntil ||
        history.changes.length !== currentRevision ||
        history.more ||
        history.changes[0]?.nextStateHash !== object.stateHash ||
        history.changes.some((entry, index) => {
          const nonce = currentRevision - index;
          return (
            entry.objectId !== objectId ||
            !entry.actionId ||
            !ACTION_ID_PATTERN.test(entry.actionId) ||
            !stateHash.safeParse(entry.nextStateHash).success ||
            entry.currentOwner?.toLowerCase() !== owner ||
            entry.nextNonce !== nonce ||
            entry.prevNonce !== nonce - 1 ||
            entry.actionName !== (nonce === 1 ? "mint" : "update") ||
            (nonce > 1 &&
              (!stateHash.safeParse(entry.prevStateHash).success ||
                entry.prevStateHash !==
                  history.changes[index + 1]?.nextStateHash))
          );
        })) ||
    matchingActions.length !== 1 ||
    !action ||
    action.id !== actionId ||
    action.status !== "completed" ||
    action.name !== kind ||
    action.nonce !== receipt.nonce ||
    action.account?.toLowerCase() !== owner ||
    action.dataHash !== archiveActionHash(snapshot) ||
    action.totalFeeWei !== receipt.feeWei ||
    action.affected.length !== 1 ||
    !affected ||
    affected.id !== objectId ||
    affected.templateId !== templateId ||
    affected.nextStateHash !== receipt.stateHash ||
    affected.stateChangeId !== receipt.stateChangeId ||
    (kind === "mint"
      ? action.params.templateId !== templateId || action.params.num !== 1
      : action.params.id !== objectId ||
        affected.prevStateHash !== receipt.previousStateHash) ||
    !change ||
    change.objectId !== objectId ||
    change.id !== receipt.stateChangeId ||
    change.actionName !== kind ||
    change.currentOwner?.toLowerCase() !== owner ||
    change.prevNonce !== revision - 1 ||
    change.nextNonce !== revision ||
    change.nextStateHash !== receipt.stateHash ||
    (kind === "update" && change.prevStateHash !== receipt.previousStateHash)
  )
    throw new Error("Dual archive receipt does not match the archive");

  if (currentRevision > revision) {
    // Earlier recovery kits keep working when only the term has advanced.
    // Confirm the current head separately against the signed action and change.
    const head = history.changes[0]!;
    if (!head.actionId) throw new Error("Dual archive renewal has no action");
    const actions = await readArchiveActions(transport, {
      id: head.actionId,
      limit: "1",
    });
    const latest = actions[0];
    if (
      actions.length !== 1 ||
      latest?.id !== head.actionId ||
      latest.account?.toLowerCase() !== owner ||
      latest.status !== "completed" ||
      latest.name !== "update" ||
      latest.params.id !== objectId ||
      latest.dataHash !== archiveActionHash(current) ||
      latest.affected.length !== 1 ||
      latest.affected[0]?.id !== objectId ||
      latest.affected[0]?.templateId !== templateId ||
      latest.affected[0]?.stateChangeId !== head.id ||
      latest.affected[0]?.prevStateHash !== head.prevStateHash ||
      latest.affected[0]?.nextStateHash !== object.stateHash
    ) {
      throw new Error("Dual archive renewal does not match the current term");
    }
  }
  return current;
}
