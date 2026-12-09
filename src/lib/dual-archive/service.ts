import {
  workspaceNetwork,
  workspaceNetworkOrigin,
} from "../dual-workspace/protocol.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
} from "../dual-tenant/mainnet-authority.ts";
import type { DbExecutor } from "../db/connection.ts";
import { proveSignedAgreement } from "../dual-contracts/proof.ts";
import {
  outcomeError,
  proveSender,
  sessionCredential,
  type SenderPresence,
  withSession,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseBalanceAmount,
  parseExecuted,
} from "../dual-tenant/contract.ts";
import { prepareExplicit } from "../dual-tenant/ledger.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readOwnTenantAgreement } from "../dual-tenant/store.ts";
import { openJson, sealJson } from "../dual-workspace/crypto.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { buildEnvelopeSignedPdfKey } from "../services/storage-keys.ts";
import { supportsDirectUploads } from "../services/storage/driver.ts";
import {
  archiveUploadPrefix,
  assertArchiveUploadTarget,
  readOwnerEncryptedUpload,
  type EncryptedUpload,
} from "./owner-upload.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { encryptArchivePdf } from "./crypto.ts";
import {
  readAgreementFilebaseCopy,
  registeredFilebaseCopy,
} from "./filebase.ts";
import {
  ARCHIVE_KIT_SCHEMA,
  ARCHIVE_MAX_PDF_BYTES,
  ARCHIVE_MAX_REVISION,
  ARCHIVE_SCHEMA,
  ARCHIVE_TERM_MS,
  archiveActionHash,
  archiveAnchorSchema,
  archiveCopiesSchema,
  archiveCopyCommitment,
  archiveDigest,
  archiveReceiptSchema,
  archiveRecoveryKitSchema,
  archiveRecoveryManifestSchema,
  archiveSnapshotSchema,
  archiveTemplate,
  archiveTemplateMatches,
  encodeArchiveAsset,
  proveArchiveReceipt,
  readArchiveActions,
  type ArchiveAnchor,
  type ArchiveCopies,
  type ArchiveReceipt,
  type ArchiveSnapshot,
} from "./proof.ts";
import {
  ArchiveStorageReadError,
  ArchiveUploadRefused,
  findDualArchiveAsset,
  opaqueArchiveAssetName,
  readRecordedDualArchiveCopy,
  uploadDualArchiveAsset,
  verifyDualArchiveAsset,
  type ArchiveProvider,
} from "./storage.ts";
import {
  archiveStorageConfirmationSchema,
  readArchiveStorageOperators,
  verifyArchiveStorageConfirmations,
  type ArchiveStorageConfirmation,
  type ArchiveStorageTarget,
} from "./storage-terms.ts";

type AssetIntent = {
  id: string | null;
  dispatched: boolean;
  name?: string;
  refused?: boolean;
};
type PendingAction = {
  actionId: string | null;
  nonce: number;
  snapshot: ArchiveSnapshot;
  beforeWei: string;
  storageConfirmations?: ArchiveStorageConfirmation[];
};
export type ArchiveFunding = {
  beforeWei: string;
  afterWei: string;
  feeWei: string | null;
  matched: boolean;
};
type ArchiveState = {
  keyCustody?: "workspace";
  opaqueNames?: true;
  feeIntent?: ArchiveFeeIntent;
  anchor: ArchiveAnchor;
  assetSha256: string;
  ciphertextSha256: string;
  gcs: AssetIntent;
  ipfs: AssetIntent;
  copies: ArchiveCopies | null;
  templateDispatched: boolean;
  opaqueTemplate?: true;
  templateId: string | null;
  pending: PendingAction | null;
  receipt: ArchiveReceipt | null;
  funding: ArchiveFunding | null;
  storageTerms?: Record<number, ArchiveStorageConfirmation[]>;
};
type ArchiveRow = {
  envelope_id: string;
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  agreement_record: Record<string, unknown>;
  state: ArchiveState;
  key_sealed: Buffer | null;
  has_staging: boolean;
};
export type ArchiveView = { network?: "mainnet" | "sandbox" } & (
  | {
      state: "available";
      ownerEncryption?: {
        uploadPrefix: string;
        sealedPdfSha256: string;
        maximumPdfBytes: number;
      };
    }
  | { state: "pending"; revision: number; keyCustody?: "workspace" }
  | {
      state: "confirmed";
      keyCustody?: "workspace";
      filebaseRecovery?: true;
      receipt: ArchiveReceipt;
      funding: ArchiveFunding | null;
      storageOperators: string[];
      renewal: { target: ArchiveStorageTarget; operatorIds: string[] } | null;
    }
);
type Command = {
  action: "archive" | "renew" | "check";
  retainedUntil?: number;
  mainnetReviewSha256?: string;
  revision: number;
  storageConfirmations?: unknown[];
  encryptedUpload?: EncryptedUpload;
};
type OwnerContext = {
  context: TenantContext;
  presence: SenderPresence;
  envelopeId: string;
};

const notFound = () =>
  new TenantError("not_found", "Agreement not found.", 404);
const notReady = (message: string) =>
  new TenantError("not_ready", message, 409);
const unavailable = (message: string) =>
  new TenantError("dual_unavailable", message, 503);
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const recoveryPurpose = (org: string) => `dual-archive-recovery|${org}`;

async function readRow(
  db: DbExecutor,
  input: OwnerContext,
): Promise<ArchiveRow | null> {
  const result = await db.query<ArchiveRow>(
    `select envelope_id, workspace_id, organization_id, owner_address, agreement_record, state,
            key_sealed, staging_ciphertext is not null as has_staging
       from dual_agreement_archives where envelope_id=$1 and workspace_id=$2`,
    [input.envelopeId, input.presence.workspace.id],
  );
  const row = result.rows[0];
  if (row && row.organization_id !== input.presence.workspace.organizationId)
    throw notFound();
  if (
    row &&
    (row.state.anchor.network ?? "sandbox") !==
      workspaceNetwork(input.context.transport.bases)
  )
    throw notReady("This archive belongs to a different network.");
  return row ?? null;
}

async function save(db: DbExecutor, row: ArchiveRow, clearStaging = false) {
  const result = await db.query(
    `update dual_agreement_archives set state=$3,
        staging_ciphertext=case when $4 then null else staging_ciphertext end
      where envelope_id=$1 and workspace_id=$2`,
    [
      row.envelope_id,
      row.workspace_id,
      JSON.stringify(row.state),
      clearStaging,
    ],
  );
  if (result.rowCount !== 1) throw notFound();
  if (clearStaging) row.has_staging = false;
}

async function requireOwner(input: OwnerContext) {
  const owner = await proveSender(input.context, input.presence);
  if (owner.roleName !== "owner")
    throw new TenantError(
      "identity_unproved",
      "A workspace owner is required.",
      403,
    );
  return owner;
}

async function requireAgreement(input: OwnerContext, ownerAddress: string) {
  const a = await readOwnTenantAgreement(
    input.context.database,
    input.presence.workspace.id,
    input.envelopeId,
  );
  if (!a) throw notFound();
  if (
    a.ownerAddress.toLowerCase() !== ownerAddress.toLowerCase() ||
    a.organizationId !== input.presence.workspace.organizationId
  )
    throw notFound();
  if (!a.completionReleasedAt || !a.objectId || !a.registration)
    throw notReady(
      "The sealed agreement must be confirmed before it can be archived.",
    );
  return a;
}

async function proveArchiveSource(input: OwnerContext, ownerAddress: string) {
  const agreement = await requireAgreement(input, ownerAddress);
  const storage = input.context.storage();
  const signedPdfKey = buildEnvelopeSignedPdfKey({
    envelopeId: input.envelopeId,
    userId: workspaceOwnerRef(agreement.workspaceId),
  });
  const head = await storage.headObject(signedPdfKey);
  if (!head.exists)
    throw notReady("The original sealed PDF could not be read.");
  if (
    head.contentLength !== undefined &&
    head.contentLength > ARCHIVE_MAX_PDF_BYTES
  )
    throw new TenantError(
      "invalid_request",
      "This sealed PDF is too large for Dual Storage.",
      413,
    );
  const proof = await proveSignedAgreement(input.context, storage, {
    agreement,
    envelopeId: agreement.envelopeId,
    signedPdfKey,
    workspaceId: agreement.workspaceId,
  });
  if (proof.outcome !== "pass" || !proof.completion)
    throw notReady(
      "The sealed PDF and its original Dual record could not be confirmed.",
    );
  return { agreement, storage, signedPdfKey, completion: proof.completion };
}

async function begin(
  db: DbExecutor,
  input: OwnerContext,
  ownerAddress: string,
  upload?: EncryptedUpload,
): Promise<ArchiveRow> {
  if (supportsDirectUploads() !== Boolean(upload))
    throw notReady(
      "This workspace requires its configured archive encryption method.",
    );
  const { agreement, storage, signedPdfKey, completion } =
    await proveArchiveSource(input, ownerAddress);
  const { body } = await storage.getObject(signedPdfKey);
  if (body.byteLength < 1 || body.byteLength > ARCHIVE_MAX_PDF_BYTES)
    throw new TenantError(
      "invalid_request",
      "This sealed PDF is too large for Dual Storage.",
      413,
    );
  const sealedPdfSha256 = archiveDigest(body);
  if (completion.finalSha256 !== sealedPdfSha256)
    throw notReady("The sealed PDF changed before it could be archived.");
  const anchor = archiveAnchorSchema.parse({
    schema: ARCHIVE_SCHEMA,
    ...(workspaceNetwork(input.context.transport.bases) === "mainnet"
      ? { network: "mainnet" }
      : {}),
    organization_id: agreement.organizationId,
    agreement_object_id: agreement.objectId,
    completion_action_id: completion.actionId,
    sealed_pdf_sha256: sealedPdfSha256,
  });
  let asset: Buffer;
  let ciphertextSha256: string;
  let sealed: Buffer | null = null;
  if (upload) {
    ({ asset, ciphertextSha256 } = await readOwnerEncryptedUpload(
      storage,
      upload,
      archiveUploadPrefix(agreement.workspaceId, input.envelopeId),
      { sha256: sealedPdfSha256, length: body.byteLength },
    ));
  } else {
    const encrypted = encryptArchivePdf(body);
    asset = encodeArchiveAsset(encrypted.ciphertext);
    ciphertextSha256 = encrypted.ciphertextSha256;
    sealed = sealJson(
      input.context.key.key,
      { recoveryKey: encrypted.recoveryKey },
      input.envelopeId,
      recoveryPurpose(agreement.organizationId),
    );
  }
  const state: ArchiveState = {
    ...(upload ? { keyCustody: "workspace" as const } : {}),
    opaqueNames: true,
    anchor,
    assetSha256: archiveDigest(asset),
    ciphertextSha256,
    gcs: { id: null, dispatched: false },
    ipfs: { id: null, dispatched: false },
    copies: null,
    templateDispatched: false,
    templateId: null,
    pending: null,
    receipt: null,
    funding: null,
  };
  await db.query(
    `insert into dual_agreement_archives
      (envelope_id,workspace_id,organization_id,owner_address,agreement_record,state,key_sealed,staging_ciphertext)
      values($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      input.envelopeId,
      agreement.workspaceId,
      agreement.organizationId,
      ownerAddress,
      JSON.stringify(JSON.parse(agreement.registration!).record),
      JSON.stringify(state),
      sealed,
      asset,
    ],
  );
  // The database now owns the validated ciphertext. Blob also expires any
  // abandoned staging file after one day if cleanup cannot finish.
  if (upload)
    await storage.deleteObject(upload.uploadKey).catch(() => undefined);
  const row = await readRow(db, input);
  if (!row) throw notFound();
  return row;
}

function assetName(row: ArchiveRow, provider: ArchiveProvider) {
  return (
    row.state[provider].name ??
    `sd-archive-${row.state.assetSha256}-${provider}.json`
  );
}

async function confirmAsset(
  db: DbExecutor,
  input: OwnerContext,
  row: ArchiveRow,
  provider: ArchiveProvider,
) {
  const intent = row.state[provider];
  const sandbox = row.state.anchor.network !== "mainnet";
  let name = assetName(row, provider);
  let id = intent.id;
  let fromList = false;
  if (!id && intent.dispatched) {
    id =
      (
        await findDualArchiveAsset(
          input.context,
          input.presence,
          { provider, name },
          {
            scanSandboxFolder: sandbox,
            allowUnknownVisibility: sandbox && provider === "ipfs",
          },
        )
      )?.id ?? null;
    fromList = sandbox && id !== null;
    if (!id && !intent.refused) return null;
  }
  if (!id) {
    const staging = await db.query<{ staging_ciphertext: Buffer | null }>(
      `select staging_ciphertext from dual_agreement_archives where envelope_id=$1 and workspace_id=$2`,
      [row.envelope_id, row.workspace_id],
    );
    const bytes = staging.rows[0]?.staging_ciphertext;
    if (!bytes || archiveDigest(bytes) !== row.state.assetSha256)
      throw notReady("The encrypted archive stage could not be recovered.");
    if (!intent.dispatched && row.state.opaqueNames) {
      name = opaqueArchiveAssetName(row.state.assetSha256, provider);
      intent.name = name;
    }
    intent.dispatched = true;
    intent.refused = false;
    await save(db, row);
    try {
      id = (
        await uploadDualArchiveAsset(input.context, input.presence, {
          provider,
          name,
          bytes,
        })
      ).id;
    } catch (error) {
      if (!(error instanceof ArchiveUploadRefused)) throw error;
      intent.refused = true;
      await save(db, row);
      throw notReady(error.message);
    }
  }
  if (!fromList && id !== intent.id) {
    intent.id = id;
    await save(db, row);
  }
  let evidence: Awaited<ReturnType<typeof verifyDualArchiveAsset>>;
  try {
    evidence = await verifyDualArchiveAsset(input.context, input.presence, {
      provider,
      name,
      id,
      sha256: row.state.assetSha256,
    });
  } catch (error) {
    const detail =
      error instanceof ArchiveStorageReadError ||
      (error instanceof Error &&
        /^(Archive provider returned HTTP \d{3}|(?:Invalid archive|Archive privacy|GCS archive privacy|Archive bytes|IPFS download)[ a-zA-Z0-9().-]+)$/.test(
          error.message,
        ))
        ? ` ${error.message}`
        : "";
    const label =
      provider === "gcs" ? "private Dual Storage copy" : "IPFS copy";
    throw unavailable(`The ${label} could not be read back.${detail}`);
  }
  if (fromList) {
    intent.id = id;
    await save(db, row);
  }
  return evidence;
}

async function confirmCopies(
  db: DbExecutor,
  input: OwnerContext,
  row: ArchiveRow,
) {
  const gcs = await confirmAsset(db, input, row, "gcs");
  if (!gcs) return false;
  const ipfs = await confirmAsset(db, input, row, "ipfs");
  if (!ipfs) return false;
  const copies = archiveCopiesSchema.parse({
    dualStorageId: gcs.id,
    dualIpfsId: ipfs.id,
    ipfsPath: `/ipfs/${ipfs.ipfsPath ?? ""}`,
  });
  if (row.state.copies && !same(row.state.copies, copies))
    throw notReady(
      "Dual Storage returned a different copy from the confirmed archive.",
    );
  if (!row.state.copies) {
    row.state.copies = copies;
    await save(db, row, true);
  }
  return true;
}

async function confirmTemplate(
  db: DbExecutor,
  input: OwnerContext,
  row: ArchiveRow,
) {
  if (row.state.templateId) return row.state.templateId;
  const {
    anchor,
    assetSha256,
    opaqueNames,
    opaqueTemplate,
    templateDispatched,
  } = row.state;
  const useOpaqueName = templateDispatched ? opaqueTemplate : opaqueNames;
  const namingSeed = useOpaqueName ? assetSha256 : undefined;
  const definition = archiveTemplate(anchor, namingSeed);
  const lookup = () =>
    readNativeTemplateMatches(input.context, input.presence, definition.name);
  let result = await lookup();
  if (result.matches?.length === 0 && !row.state.templateDispatched) {
    if (useOpaqueName) row.state.opaqueTemplate = true;
    row.state.templateDispatched = true;
    await save(db, row);
    await withSession(
      input.context,
      input.presence,
      "createTemplate",
      { body: definition },
      { read: false },
    );
    result = await lookup();
  }
  if (
    result.matches?.length !== 1 ||
    !archiveTemplateMatches(
      result.matches[0]!,
      anchor,
      0,
      row.owner_address,
      namingSeed,
    )
  ) {
    return null;
  }
  row.state.templateId = result.matches[0]!.id;
  await save(db, row);
  return row.state.templateId;
}

async function balance({ context, presence }: OwnerContext): Promise<string> {
  const result = await withSession(
    context,
    presence,
    "readBalance",
    { params: { organizationId: presence.workspace.organizationId } },
    { read: true },
  );
  if (result.kind !== "ok")
    throw outcomeError(result, "the archive workspace balance");
  return parseBalanceAmount(result.json).toString();
}

function storageOperators() {
  try {
    return readArchiveStorageOperators();
  } catch {
    // A broken renewal configuration must leave the existing archive readable.
    return [];
  }
}

function renewalTarget(
  copies: ArchiveCopies,
  receipt: ArchiveReceipt,
  retainedUntil: number,
): ArchiveStorageTarget {
  return {
    ...(receipt.snapshot.network ? { network: receipt.snapshot.network } : {}),
    organizationId: receipt.snapshot.organization_id,
    archiveObjectId: receipt.objectId,
    previousActionId: receipt.actionId,
    revision: receipt.snapshot.revision + 1,
    ipfsPath: copies.ipfsPath,
    assetSha256: receipt.snapshot.asset_sha256,
    retainedUntil,
  };
}

function confirmedArchive(
  context: TenantContext,
  row: ArchiveRow,
  receipt: ArchiveReceipt,
): ArchiveView {
  const { copies, funding, storageTerms } = row.state;
  const { revision, retained_until: term } = receipt.snapshot;
  const confirmations = storageTerms?.[revision];
  if (
    !copies ||
    archiveCopyCommitment(copies, confirmations) !==
      receipt.snapshot.storage_receipt_sha256
  )
    throw unavailable(
      "The recorded archive storage proof could not be opened.",
    );
  return {
    state: "confirmed",
    ...(row.state.keyCustody && { keyCustody: row.state.keyCustody }),
    ...(registeredFilebaseCopy(
      workspaceNetworkOrigin(context.transport.bases),
      row,
      receipt,
      copies,
    ) && {
      filebaseRecovery: true as const,
    }),
    receipt,
    funding,
    storageOperators: confirmations?.map(({ operatorId }) => operatorId) ?? [],
    renewal:
      revision < ARCHIVE_MAX_REVISION
        ? {
            target: renewalTarget(
              copies,
              receipt,
              Math.max(context.now(), term) + ARCHIVE_TERM_MS,
            ),
            operatorIds: storageOperators().map(({ id }) => id),
          }
        : null,
  };
}

function confirmedRenewal(
  row: ArchiveRow,
  previous: ArchiveReceipt,
  submitted: unknown[] | undefined,
  now: number,
) {
  const operators = storageOperators();
  if (operators.length === 0)
    throw notReady("Renewal requires configured archive storage operators.");
  const first = archiveStorageConfirmationSchema.safeParse(submitted?.[0]);
  if (!first.success || !row.state.copies)
    throw notReady("Each storage operator must confirm this renewal term.");
  const { retainedUntil } = first.data.target;
  const oldTerm = previous.snapshot.retained_until;
  const start = retainedUntil - ARCHIVE_TERM_MS;
  if (start < oldTerm || start > Math.max(oldTerm, now) || retainedUntil <= now)
    throw notReady("The confirmed date does not match this archive renewal.");
  try {
    const target = renewalTarget(row.state.copies, previous, retainedUntil);
    return {
      retainedUntil,
      storageConfirmations: verifyArchiveStorageConfirmations(
        target,
        submitted,
        operators,
        now,
      ),
    };
  } catch {
    throw notReady(
      "Every configured operator must sign the exact archive renewal request.",
    );
  }
}

async function prepareAndDispatch(
  db: DbExecutor,
  input: OwnerContext,
  row: ArchiveRow,
  renewal?: ReturnType<typeof confirmedRenewal>,
) {
  const { anchor, assetSha256, ciphertextSha256, copies, receipt, templateId } =
    row.state;
  if (!templateId || !copies || (receipt && !renewal))
    throw notReady("Archive copies and template must be confirmed.");
  const revision = (receipt?.snapshot.revision ?? 0) + 1;
  if (revision > ARCHIVE_MAX_REVISION)
    throw notReady("This archive has reached its supported revision limit.");
  const snapshot = archiveSnapshotSchema.parse({
    ...anchor,
    asset_sha256: assetSha256,
    ciphertext_sha256: ciphertextSha256,
    storage_receipt_sha256: archiveCopyCommitment(
      copies,
      renewal?.storageConfirmations,
    ),
    revision,
    retained_until:
      renewal?.retainedUntil ??
      row.state.feeIntent?.retainedUntil ??
      input.context.now() + ARCHIVE_TERM_MS,
  });
  const beforeWei = await balance(input);
  if (BigInt(beforeWei) <= BigInt(0))
    throw notReady(
      "Fund the workspace's selected Dual network balance before recording the archive.",
    );
  const credential = sessionCredential(input.presence);
  const { action, nonce } = await prepareExplicit(
    input.context,
    credential,
    receipt
      ? { update: { id: receipt.objectId, data: { custom: snapshot } } }
      : {
          mint: { template_id: templateId, num: 1, data: { custom: snapshot } },
        },
    row.owner_address,
  );
  const pending: PendingAction = {
    actionId: null,
    beforeWei,
    nonce,
    snapshot,
    ...(renewal ? { storageConfirmations: renewal.storageConfirmations } : {}),
  };
  row.state.pending = pending;
  await save(db, row);
  const executed = await callTenantDual(
    "executeAction",
    { body: { action, nonce }, credential },
    input.context.transport,
  );
  if (executed.kind === "ok") {
    try {
      pending.actionId = parseExecuted(executed.json).actionId;
    } catch {
      /* The exact nonce and intent are already committed. */
    }
    if (pending.actionId) await save(db, row);
  } else if (
    executed.kind === "refused" ||
    executed.kind === "unauthenticated"
  ) {
    // The provider explicitly declined this request. Confirm the intent is
    // absent before accepting another attempt at the same revision.
    try {
      const publicActions = await readArchiveActions(input.context.transport, {
        account: row.owner_address,
        limit: "25",
        order: "desc",
      });
      if (
        publicActions.some(
          (entry) =>
            entry.nonce === nonce &&
            entry.dataHash === archiveActionHash(snapshot),
        )
      )
        return;
    } catch {
      return;
    }
    row.state.pending = null;
    await save(db, row);
    throw outcomeError(executed, "the archive action");
  }
}

async function reconcile(
  db: DbExecutor,
  input: OwnerContext,
  row: ArchiveRow,
): Promise<ArchiveView> {
  const { pending, receipt: previous, templateId } = row.state;
  if (!pending || !templateId) return view(input, row);
  if (
    !row.state.copies ||
    archiveCopyCommitment(row.state.copies, pending.storageConfirmations) !==
      pending.snapshot.storage_receipt_sha256
  )
    return held(row);
  try {
    const actions = await readArchiveActions(
      input.context.transport,
      pending.actionId
        ? { id: pending.actionId, limit: "1" }
        : { account: row.owner_address, limit: "25", order: "desc" },
    );
    const exact = actions.filter(
      (a) =>
        a.nonce === pending.nonce &&
        a.account?.toLowerCase() === row.owner_address &&
        a.dataHash === archiveActionHash(pending.snapshot),
    );
    const action = exact[0];
    const obj = action?.affected[0];
    if (
      exact.length !== 1 ||
      !action ||
      !obj ||
      (pending.actionId && pending.actionId !== action.id) ||
      (previous && obj.id !== previous.objectId)
    )
      return held(row);
    const receipt = archiveReceiptSchema.parse({
      templateId,
      objectId: obj.id,
      actionId: action.id,
      nonce: pending.nonce,
      stateHash: obj.nextStateHash,
      previousStateHash: previous?.stateHash ?? null,
      stateChangeId: obj.stateChangeId,
      feeWei: action.totalFeeWei,
      snapshot: pending.snapshot,
    });
    await proveArchiveReceipt(
      input.context.transport,
      row.owner_address,
      receipt,
    );
    // The authenticated organisation action and independent public action must
    // describe the same fee and state change before calculating a balance delta.
    const result = await withSession(
      input.context,
      input.presence,
      "organizationActionLogs",
      { query: { id: action.id, limit: "1" } },
      { read: true },
    );
    if (result.kind !== "ok") return held(row);
    const orgActions = parseActionLogs(result.json);
    if (orgActions.length !== 1 || !same(action, orgActions[0]))
      return held(row);
    const afterWei = await balance(input);
    if (
      afterWei === pending.beforeWei &&
      action.totalFeeWei !== null &&
      BigInt(action.totalFeeWei) > BigInt(0)
    )
      return held(row);
    const funding = {
      beforeWei: pending.beforeWei,
      afterWei,
      feeWei: action.totalFeeWei,
      matched:
        action.totalFeeWei !== null &&
        BigInt(pending.beforeWei) - BigInt(afterWei) ===
          BigInt(action.totalFeeWei),
    };
    row.state.receipt = receipt;
    row.state.funding = funding;
    if (pending.storageConfirmations) {
      row.state.storageTerms = {
        ...row.state.storageTerms,
        [receipt.snapshot.revision]: pending.storageConfirmations,
      };
    }
    row.state.pending = null;
    await save(db, row, true);
    return confirmedArchive(input.context, row, receipt);
  } catch {
    return held(row);
  }
}

function held(row: ArchiveRow): ArchiveView {
  return {
    state: "pending",
    ...(row.state.keyCustody && { keyCustody: row.state.keyCustody }),
    revision: row.state.receipt?.snapshot.revision ?? 0,
  };
}

async function view(
  input: OwnerContext,
  row: ArchiveRow,
): Promise<ArchiveView> {
  if (row.state.pending || !row.state.receipt) return held(row);
  try {
    await proveArchiveReceipt(
      input.context.transport,
      row.owner_address,
      row.state.receipt,
    );
  } catch {
    throw unavailable(
      "The current archive could not be confirmed on its Dual network.",
    );
  }
  return confirmedArchive(input.context, row, row.state.receipt);
}

export async function readAgreementArchive(
  input: OwnerContext,
): Promise<ArchiveView> {
  const owner = await requireOwner(input);
  const row = await readRow(input.context.database, input);
  if (row) {
    if (row.owner_address !== owner.address) throw notFound();
    return view(input, row);
  }
  if (supportsDirectUploads()) {
    const { agreement, completion } = await proveArchiveSource(
      input,
      owner.address,
    );
    return {
      state: "available",
      ownerEncryption: {
        uploadPrefix: archiveUploadPrefix(
          agreement.workspaceId,
          agreement.envelopeId,
        ),
        sealedPdfSha256: completion.finalSha256,
        maximumPdfBytes: ARCHIVE_MAX_PDF_BYTES,
      },
    };
  }
  await requireAgreement(input, owner.address);
  return { state: "available" };
}

export type ArchiveFeeIntent = {
  envelopeId: string;
  agreementObjectId: string;
  manifestSha256: string;
  completionActionId: string;
  sealedPdfSha256: string;
  action: "archive" | "renew";
  revision: number;
  previousActionId: string | null;
  keyCustody: "workspace" | "service";
  assetSha256: string | null;
  retainedUntil: number;
  providers: string[];
  storageConfirmations: unknown[];
  maximumNativeActions: 1;
  maximumNativeTemplates: number;
  maximumStorageUploads: number;
  maximumStagingUploads: number;
};
export type ArchiveFeeReview = {
  digest: string;
  intent: ArchiveFeeIntent;
  notice: string;
};

async function feeReview(
  input: OwnerContext,
  command: Command,
  row: ArchiveRow | null,
) {
  const owner = await requireOwner(input);
  const { agreement, completion } = await proveArchiveSource(
    input,
    owner.address,
  );
  const scope = {
    workspaceId: agreement.workspaceId,
    organizationId: agreement.organizationId,
    ownerAddress: agreement.ownerAddress,
    walletId: agreement.walletId,
  };
  const previous = row?.state.receipt;
  if (
    command.action === "check" ||
    (previous &&
      row?.state.feeIntent?.action === command.action &&
      row.state.feeIntent.revision === command.revision)
  ) {
    if (!row?.state.feeIntent)
      throw notReady("This archive has no saved owner fee review.");
    return { scope, intent: row.state.feeIntent };
  }
  if (
    command.revision !== (previous?.snapshot.revision ?? 0) ||
    command.action !== (previous ? "renew" : "archive")
  )
    throw notReady("Reload the archive before reviewing this revision.");
  const renewal =
    previous && row
      ? confirmedRenewal(
          row,
          previous,
          command.storageConfirmations,
          input.context.now(),
        )
      : null;
  const retainedUntil =
    renewal?.retainedUntil ??
    command.retainedUntil ??
    row?.state.feeIntent?.retainedUntil ??
    input.context.now() + ARCHIVE_TERM_MS;
  if (
    !row?.state.feeIntent &&
    !renewal &&
    (retainedUntil < input.context.now() + ARCHIVE_TERM_MS - 10 * 60_000 ||
      retainedUntil > input.context.now() + ARCHIVE_TERM_MS)
  )
    throw notReady("The archive term review expired. Review it again.");
  const custody = row
    ? (row.state.keyCustody ?? "service")
    : supportsDirectUploads()
      ? "workspace"
      : "service";
  if (custody === "workspace" && !previous && !row) {
    if (!command.encryptedUpload)
      throw notReady("Choose the saved owner key before reviewing fees.");
    assertArchiveUploadTarget(
      command.encryptedUpload,
      archiveUploadPrefix(agreement.workspaceId, input.envelopeId),
      completion.finalSha256,
    );
  }
  const intent: ArchiveFeeIntent = {
    envelopeId: input.envelopeId,
    agreementObjectId: agreement.objectId!,
    manifestSha256: agreement.manifestSha256,
    completionActionId: completion.actionId,
    sealedPdfSha256: completion.finalSha256,
    action: command.action,
    revision: command.revision,
    previousActionId: previous?.actionId ?? null,
    keyCustody: custody,
    assetSha256:
      custody === "workspace"
        ? (row?.state.assetSha256 ?? command.encryptedUpload!.assetSha256)
        : (previous?.snapshot.asset_sha256 ?? null),
    retainedUntil,
    providers: [
      "Dual private GCS",
      "Dual public encrypted IPFS",
      ...(custody === "workspace" && !previous
        ? ["Vercel Blob encrypted staging"]
        : []),
    ],
    storageConfirmations: renewal?.storageConfirmations ?? [],
    maximumNativeActions: 1,
    maximumNativeTemplates: previous ? 0 : 1,
    maximumStorageUploads: previous ? 0 : 2,
    maximumStagingUploads: custody === "workspace" && !previous ? 1 : 0,
  };
  return { scope, intent };
}

export async function reviewAgreementArchiveFees(
  input: OwnerContext,
  command: Command,
): Promise<ArchiveFeeReview> {
  const row = await readRow(input.context.database, input);
  const { scope, intent } = await feeReview(input, command, row);
  return {
    digest: mainnetOperationDigest(scope, "archive", intent),
    intent,
    notice:
      "Authorize real Mainnet fees for this exact archive revision, storage copies and retention term. Fees are set by the providers; no price quote is available. The archive publishes file hashes, identifiers and the term; the PDF stays encrypted. Reconciliation only resumes this approved intent.",
  };
}

/** Called before issuing any paid staging-provider upload authorization. */
export async function authorizeArchiveUpload(
  input: OwnerContext,
  command: Command,
) {
  if (workspaceNetwork(input.context.transport.bases) !== "mainnet") return;
  const { scope, intent } = await feeReview(input, command, null);
  await authorizeMainnetOperation(
    input.context,
    scope,
    "archive",
    intent,
    command.mainnetReviewSha256
      ? { presence: input.presence, digest: command.mainnetReviewSha256 }
      : undefined,
  );
}

export async function changeAgreementArchive(
  input: OwnerContext,
  command: Command,
): Promise<ArchiveView> {
  const owner = await requireOwner(input);
  const db = await input.context.database.connect();
  const lock = `dual-archive:${input.envelopeId}`;
  let locked = false;
  try {
    locked =
      (
        await db.query<{ locked: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1,0)) as locked",
          [lock],
        )
      ).rows[0]?.locked === true;
    if (!locked) throw notReady("An archive operation is already in progress.");
    let row = await readRow(db, input);
    let approvedIntent: ArchiveFeeIntent | undefined;
    if (workspaceNetwork(input.context.transport.bases) === "mainnet") {
      // Exact saved consent is needed even to resume an interrupted provider dispatch.
      const reviewed = await feeReview(
        input,
        command.action === "check" || row?.state.pending
          ? { ...command, action: "check" }
          : command,
        row,
      );
      input = {
        ...input,
        context: await authorizeMainnetOperation(
          input.context,
          reviewed.scope,
          "archive",
          reviewed.intent,
          command.mainnetReviewSha256
            ? { presence: input.presence, digest: command.mainnetReviewSha256 }
            : undefined,
        ),
      };
      approvedIntent = reviewed.intent;
    }
    if (
      command.encryptedUpload &&
      (command.action !== "archive" || command.revision !== 0)
    )
      throw notReady("An encrypted upload is only valid for a new archive.");
    if (!row) {
      if (command.action !== "archive" || command.revision !== 0)
        throw notFound();
      row = await begin(db, input, owner.address, command.encryptedUpload);
    }
    if (row.owner_address !== owner.address) throw notFound();
    if (approvedIntent) {
      row.state.feeIntent = approvedIntent;
      await save(db, row);
    }
    if (command.action === "archive" && command.revision === 0) {
      if (
        Boolean(command.encryptedUpload) !==
        (row.state.keyCustody === "workspace")
      )
        throw notReady(
          "The archive was created with a different key custody method.",
        );
      if (command.encryptedUpload) {
        assertArchiveUploadTarget(
          command.encryptedUpload,
          archiveUploadPrefix(row.workspace_id, row.envelope_id),
          row.state.anchor.sealed_pdf_sha256,
          row.state.assetSha256,
        );
        // Retry after staging cleanup or a later renewal without another upload or charge.
        if (row.state.receipt) return view(input, row);
      }
    }
    if (row.state.pending) return reconcile(db, input, row);

    const previous = row.state.receipt;
    const revision = previous?.snapshot.revision ?? 0;
    if (
      command.revision === revision - 1 &&
      command.action === (revision === 1 ? "archive" : "renew")
    )
      return view(input, row);
    if (command.revision !== revision)
      throw notReady(
        "This archive has a different revision. Reload before continuing.",
      );
    if (previous && command.action === "check") return view(input, row);
    if (previous && command.action !== "renew")
      throw notReady("This agreement already has an archive.");
    if (!previous && command.action === "renew")
      throw notReady("Create the archive before renewing.");
    // Confirm the term before preparing or charging a Dual action. A pending
    // action above still reconciles its original authorised intent.
    const renewal = previous
      ? confirmedRenewal(
          row,
          previous,
          command.storageConfirmations,
          input.context.now(),
        )
      : undefined;
    if (previous)
      await proveArchiveReceipt(
        input.context.transport,
        row.owner_address,
        previous,
      );

    if (
      !(await confirmCopies(db, input, row)) ||
      !(await confirmTemplate(db, input, row))
    )
      return held(row);
    await prepareAndDispatch(db, input, row, renewal);
    let result = await reconcile(db, input, row);
    for (const delay of input.context.settleDelaysMs.slice(0, 3)) {
      if (result.state !== "pending") break;
      await input.context.sleep(delay);
      result = await reconcile(db, input, row);
    }
    return result;
  } finally {
    try {
      if (locked)
        await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
          lock,
        ]);
    } finally {
      db.release();
    }
  }
}

export async function agreementArchiveRecoveryExport(
  input: OwnerContext,
  includeLegacyKey = true,
) {
  const owner = await requireOwner(input);
  const row = await readRow(input.context.database, input);
  if (!row || row.owner_address !== owner.address) throw notFound();
  const status = await view(input, row);
  const copies = row.state.copies;
  if (status.state !== "confirmed" || !copies)
    throw notReady(
      "The archive must be confirmed before exporting a recovery kit.",
    );
  const manifest = archiveRecoveryManifestSchema.parse({
    schema: ARCHIVE_KIT_SCHEMA,
    ownerAddress: row.owner_address,
    copies,
    agreementRecord: row.agreement_record,
    receipt: status.receipt,
    storageConfirmations:
      row.state.storageTerms?.[status.receipt.snapshot.revision],
  });
  if (!includeLegacyKey || row.state.keyCustody === "workspace")
    return { manifest };
  if (!row.key_sealed)
    throw notReady("The archive recovery key could not be opened.");
  const sealed = openJson(
    input.context.key.key,
    row.key_sealed,
    row.envelope_id,
    recoveryPurpose(row.organization_id),
  );
  if (
    typeof sealed !== "object" ||
    sealed === null ||
    !("recoveryKey" in sealed)
  )
    throw notReady("The archive recovery key could not be opened.");
  return {
    kit: archiveRecoveryKitSchema.parse({
      ...manifest,
      recoveryKey: sealed.recoveryKey,
    }),
  };
}

/** Owner export of the exact encrypted asset from the requested source. */
export async function agreementArchiveEncryptedCopy(
  input: OwnerContext,
  source: "encrypted" | "filebase" | ArchiveProvider = "encrypted",
) {
  const owner = await requireOwner(input);
  if (
    (source === "gcs" || source === "ipfs") &&
    workspaceNetwork(input.context.transport.bases) !== "sandbox"
  )
    throw notFound();
  const row = await readRow(input.context.database, input);
  if (!row || row.owner_address !== owner.address) throw notFound();
  const status = await view(input, row);
  const copies = row.state.copies;
  if (status.state !== "confirmed" || !copies)
    throw notReady(
      "The archive must be confirmed before exporting its encrypted copy.",
    );
  if (source === "filebase")
    return readAgreementFilebaseCopy(
      workspaceNetworkOrigin(input.context.transport.bases),
      row,
      status.receipt,
      copies,
    );
  const provider = source === "gcs" ? "gcs" : "ipfs";
  try {
    return await readRecordedDualArchiveCopy(input.context, input.presence, {
      provider,
      name: assetName(row, provider),
      copies,
      sha256: status.receipt.snapshot.asset_sha256,
    });
  } catch {
    const label = provider === "gcs" ? "Google Cloud Storage" : "IPFS";
    throw unavailable(`The exact encrypted ${label} copy could not be read.`);
  }
}
