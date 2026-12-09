import { getAddress } from "ethers";
import { z } from "zod";
import {
  outcomeError,
  sessionCredential,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual, type TenantOutcome } from "../dual-tenant/client.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseCreatedId,
  parseExecuted,
  parseTemplate,
  type ActionLogRead,
  type ObjectHistoryRead,
} from "../dual-tenant/contract.ts";
import {
  prepareExplicit,
  readObjectHistory,
  readPublicObject,
} from "../dual-tenant/ledger.ts";
import {
  DUAL_ID_PATTERN,
  OWNER_RULE_TEMPLATE_ACTIONS,
  TenantError,
} from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import type { DbExecutor } from "../db/connection.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { mainnetOperationDigest } from "../dual-tenant/mainnet-authority.ts";
import {
  MAINNET_DOCUMENT_ISSUANCE,
  mainnetDocumentIntent,
} from "./mainnet-fees.ts";
import {
  assertDocumentSourceCanDispatch,
  saveIssuanceProgress,
  type StatementAnchor,
  type IssuanceJournalRow,
} from "./journal.ts";

import { validSandboxWorkspaceBinding } from "../../../public/verify/statement/receipt.mjs";

const stateHash = /^0x[a-f0-9]{64}$/i;
const publicReceiptMetadata = { name: "Receipt" };

function scopedWrite(
  context: TenantContext,
  operation: "createTemplate" | "executeAction",
  body: Record<string, unknown>,
) {
  return {
    ...context.transport,
    mainnetDocumentWrite: { operation, body: canonicalJson(body) },
  };
}
const receiptObjects = z.object({
  objects: z
    .array(
      z.object({
        id: z.string().regex(DUAL_ID_PATTERN),
        template_id: z.string().regex(DUAL_ID_PATTERN),
      }),
    )
    .max(1),
  next: z.literal("").nullish(),
});
const exactActionEnvelope = z.object({
  action_logs: z.tuple([z.object({ id: z.string().regex(DUAL_ID_PATTERN) })]),
});
const actionDetail = z.object({
  action_logs: z.tuple([
    z.object({
      id: z.string().regex(DUAL_ID_PATTERN),
      when_created: z.iso.datetime(),
      affected_objects: z.tuple([
        z.object({ change_type: z.literal("create") }),
      ]),
    }),
  ]),
});

function pending(message: string): never {
  throw new TenantError("dual_uncertain", message, 503);
}

function ensureDispatchTime(context: TenantContext) {
  if (!hasTenantWorkTime(context, 20_000)) {
    pending("Retry this request to continue issuance.");
  }
}

export function issuanceTemplateDefinition(
  fingerprint: string,
  uploaded: boolean,
  tracksStatus: boolean,
  publicReceiptId: string | null,
) {
  const prefix = tracksStatus
    ? "document-lifecycle"
    : uploaded
      ? "document"
      : "statement";
  return {
    name: publicReceiptId
      ? `receipt-${publicReceiptId}`
      : `${prefix}-receipt-${fingerprint}`,
    actions: tracksStatus
      ? OWNER_RULE_TEMPLATE_ACTIONS
      : [{ name: "mint", access: { type: "private" } }],
    factory: { max_supply: 1 },
    object: {
      custom: tracksStatus
        ? { fingerprint: "", status_fingerprint: "" }
        : { fingerprint: "" },
      metadata: publicReceiptId
        ? publicReceiptMetadata
        : {
            name: uploaded
              ? "Issued document receipt"
              : "Fictional statement receipt",
          },
    },
    public_access: {
      custom: tracksStatus
        ? ["fingerprint", "status_fingerprint"]
        : ["fingerprint"],
    },
  };
}

function templateDefinition(row: IssuanceJournalRow) {
  return issuanceTemplateDefinition(
    row.fingerprint,
    row.document_type !== null,
    row.status_tracking,
    row.public_receipt_id,
  );
}

export function issuanceWriteDefinitelyNotApplied(outcome: TenantOutcome) {
  return (
    outcome.kind === "unauthenticated" ||
    outcome.kind === "rate_limited" ||
    outcome.kind === "refused" ||
    // The write transport documents only this 503 as a definite no-dispatch.
    (outcome.kind === "unavailable" &&
      outcome.status === 503 &&
      outcome.code === 14)
  );
}

async function ensureTemplate(
  context: TenantContext,
  presence: SenderPresence,
  db: DbExecutor,
  row: IssuanceJournalRow,
) {
  if (row.template_id !== null) return row.template_id;
  const definition = templateDefinition(row);
  const lookup = await readNativeTemplateMatches(
    context,
    presence,
    definition.name,
  );
  if (!lookup.matches || lookup.matches.length > 1) {
    return pending("The issuance template readback is pending.");
  }

  const found = lookup.matches[0];
  if (found) {
    if (!row.template_dispatched) {
      return pending(
        "The issuance template does not match its issuance journal.",
      );
    }
    row.template_id = found.id;
  } else {
    if (row.template_dispatched) {
      return pending(
        "The original issuance template is still being reconciled.",
      );
    }
    ensureDispatchTime(context);
    row.template_dispatched = true;
    await saveIssuanceProgress(db, row);
    const created = await withSession(
      {
        ...context,
        transport: scopedWrite(context, "createTemplate", definition),
      },
      presence,
      "createTemplate",
      { body: definition },
      { read: false },
    );
    if (created.kind !== "ok") {
      if (issuanceWriteDefinitelyNotApplied(created)) {
        row.template_dispatched = false;
        await saveIssuanceProgress(db, row);
        throw outcomeError(created, "creating the issuance template");
      }
      return pending(
        "The original issuance template is still being reconciled.",
      );
    }
    try {
      row.template_id = parseCreatedId(created.json, "issuance template");
    } catch {
      return pending(
        "The original issuance template is still being reconciled.",
      );
    }
  }
  await saveIssuanceProgress(db, row);
  return row.template_id;
}

async function checkTemplate(
  context: TenantContext,
  presence: SenderPresence,
  row: IssuanceJournalRow,
  templateId: string,
  minted: number,
) {
  const read = await withSession(
    context,
    presence,
    "readTemplate",
    { params: { templateId } },
    { read: true },
  );
  if (read.kind !== "ok") {
    return pending("The issuance template readback is pending.");
  }
  let actual;
  try {
    actual = parseTemplate(read.json);
  } catch {
    return pending("The issuance template readback is pending.");
  }
  const definition = templateDefinition(row);
  if (
    actual.id !== templateId ||
    actual.name !== definition.name ||
    !sameAddress(actual.owner, row.publishing_wallet) ||
    actual.maxSupply !== 1 ||
    actual.mintedCount !== minted ||
    canonicalJson(actual.metadata) !==
      canonicalJson(definition.object.metadata) ||
    canonicalJson(actual.rawActions) !== canonicalJson(definition.actions) ||
    canonicalJson(actual.custom) !== canonicalJson(definition.object.custom) ||
    canonicalJson(actual.publicCustom) !==
      canonicalJson(definition.public_access.custom)
  ) {
    return pending(
      "The issuance template does not match the issuance journal.",
    );
  }
}

export function matchesPublicReceiptMetadata(
  publicReceiptId: string | null,
  metadata: Record<string, unknown> | null,
) {
  return (
    publicReceiptId === null ||
    canonicalJson(metadata) === canonicalJson(publicReceiptMetadata)
  );
}

export function issuanceData(fingerprint: string, tracksStatus: boolean) {
  return tracksStatus
    ? { fingerprint, status_fingerprint: "" }
    : { fingerprint };
}

function matchesMint(row: IssuanceJournalRow, action: ActionLogRead) {
  return (
    sameAddress(action.account, row.publishing_wallet) &&
    row.mint_nonce !== null &&
    action.nonce === row.mint_nonce &&
    action.name === "mint" &&
    action.params.templateId === row.template_id &&
    sameAddress(action.params.to ?? action.account, row.publishing_wallet) &&
    action.params.num === 1 &&
    sameHash(
      action.dataHash,
      tenantDataHash(issuanceData(row.fingerprint, row.status_tracking)),
    )
  );
}

function actionLogs(json: unknown) {
  try {
    return parseActionLogs(json);
  } catch {
    return pending("The original mint readback is pending.");
  }
}

async function readExactAction(context: TenantContext, actionId: string) {
  const response = await callTenantDual(
    "publicActionLogs",
    { credential: { kind: "none" }, query: { id: actionId, limit: "1" } },
    context.transport,
  );
  if (response.kind !== "ok")
    return pending("The original mint readback is pending.");
  const envelope = exactActionEnvelope.safeParse(response.json);
  if (!envelope.success || envelope.data.action_logs[0].id !== actionId) {
    return pending("The original mint readback is pending.");
  }
  return { action: actionLogs(response.json)[0]!, json: response.json };
}

async function reconcileMint(
  context: TenantContext,
  row: IssuanceJournalRow,
  templateId: string,
): Promise<StatementAnchor | null> {
  // The private template has exactly one mint slot. Its object's creation
  // history points to the original action independently of wallet traffic.
  const listed = await callTenantDual(
    "publicObjectsForTemplate",
    {
      credential: { kind: "none" },
      query: { template_id: templateId, limit: "2" },
    },
    context.transport,
  );
  if (listed.kind !== "ok")
    return pending("The original mint readback is pending.");
  const objects = receiptObjects.safeParse(listed.json);
  if (!objects.success)
    return pending("The original mint readback is pending.");
  const [object] = objects.data.objects;
  if (object) {
    if (object.template_id !== templateId) {
      return pending(
        "The issued document record does not match its Dual mint.",
      );
    }
    const history = await readObjectHistory(context, object.id, 2);
    const origin = history.state === "ok" ? history.data.changes[0] : undefined;
    if (
      history.state !== "ok" ||
      history.data.more ||
      history.data.changes.length !== 1 ||
      origin?.objectId !== object.id ||
      origin.actionName !== "mint" ||
      !origin.actionId ||
      !DUAL_ID_PATTERN.test(origin.actionId)
    ) {
      return pending("The issued document record is still being read back.");
    }
    const receipt = await readExactAction(context, origin.actionId);
    return confirmMint(context, row, templateId, receipt, history.data);
  }

  // An empty object list can mean indexing is delayed. Only an independently
  // read, different completed action at the exact nonce can clear the hold.
  const result = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: {
        account: getAddress(row.publishing_wallet.toLowerCase()),
        limit: "25",
        order: "desc",
      },
    },
    context.transport,
  );
  if (result.kind !== "ok")
    return pending("The original mint readback is pending.");
  const atNonce = (action: ActionLogRead) =>
    sameAddress(action.account, row.publishing_wallet) &&
    action.nonce === row.mint_nonce;
  const matches = actionLogs(result.json).filter(atNonce);
  const [match] = matches;
  if (matches.length !== 1 || !match || !DUAL_ID_PATTERN.test(match.id)) {
    return pending("The original mint is still being reconciled.");
  }
  const receipt = await readExactAction(context, match.id);
  const { action } = receipt;
  if (!atNonce(action) || action.status !== "completed") {
    return pending("The original mint is still being reconciled.");
  }
  if (matchesMint(row, action)) {
    return confirmMint(context, row, templateId, receipt);
  }
  if (
    (action.name &&
      /^[a-z][a-z0-9_-]*$/.test(action.name) &&
      action.name !== "mint") ||
    (action.params.templateId &&
      DUAL_ID_PATTERN.test(action.params.templateId) &&
      action.params.templateId !== templateId) ||
    (action.dataHash &&
      stateHash.test(action.dataHash) &&
      !sameHash(
        action.dataHash,
        tenantDataHash(issuanceData(row.fingerprint, row.status_tracking)),
      ))
  ) {
    // Re-preparation still requires the original single-supply template to
    // read back as unminted.
    return null;
  }
  return pending("The original mint is still being reconciled.");
}

async function confirmMint(
  context: TenantContext,
  row: IssuanceJournalRow,
  templateId: string,
  { action, json }: Awaited<ReturnType<typeof readExactAction>>,
  discoveredHistory?: ObjectHistoryRead,
): Promise<StatementAnchor> {
  const actionId = action.id;
  const detail = actionDetail.safeParse(json);
  const affected = action.affected[0];
  if (
    !detail.success ||
    detail.data.action_logs[0].id !== actionId ||
    action.status !== "completed" ||
    !matchesMint(row, action) ||
    action.affected.length !== 1 ||
    !affected ||
    !DUAL_ID_PATTERN.test(affected.id) ||
    !affected.stateChangeId ||
    !DUAL_ID_PATTERN.test(affected.stateChangeId) ||
    affected.templateId !== templateId ||
    (discoveredHistory &&
      discoveredHistory.changes[0]?.objectId !== affected.id)
  ) {
    return pending("The original mint has no matching completed receipt yet.");
  }

  const [object, history] = await Promise.all([
    readPublicObject(context, affected.id),
    discoveredHistory
      ? { state: "ok" as const, data: discoveredHistory }
      : readObjectHistory(context, affected.id, 2),
  ]);
  if (object.state !== "ok" || history.state !== "ok") {
    return pending("The issued document record is still being read back.");
  }

  const entry = history.data.changes[0];
  if (
    object.data.id !== affected.id ||
    object.data.templateId !== templateId ||
    !sameAddress(object.data.owner, row.publishing_wallet) ||
    object.data.nonce !== 1 ||
    !object.data.stateHash ||
    !stateHash.test(object.data.stateHash) ||
    !sameHash(affected.nextStateHash, object.data.stateHash) ||
    !matchesPublicReceiptMetadata(
      row.public_receipt_id,
      object.data.metadata,
    ) ||
    canonicalJson(object.data.custom) !==
      canonicalJson(issuanceData(row.fingerprint, row.status_tracking)) ||
    history.data.more ||
    history.data.changes.length !== 1 ||
    !entry ||
    entry.id !== affected.stateChangeId ||
    entry.objectId !== object.data.id ||
    entry.actionId !== actionId ||
    entry.actionName !== "mint" ||
    !sameAddress(entry.currentOwner, row.publishing_wallet) ||
    entry.prevNonce !== 0 ||
    entry.nextNonce !== 1 ||
    !sameHash(entry.nextStateHash, object.data.stateHash)
  ) {
    return pending("The issued document record does not match its Dual mint.");
  }

  return {
    objectId: affected.id,
    actionId,
    templateId,
    owner: row.publishing_wallet,
    actor: row.publishing_wallet,
    issuedAt: detail.data.action_logs[0].when_created,
    ...(row.document_type !== null && row.proof.sandboxWorkspace && {
      network: "dual-sandbox" as const,
      organizationId: row.proof.sandboxWorkspace.organizationId,
    }),
    ...(row.network === "mainnet" && {
      network: "dual-mainnet" as const,
      organizationId: row.mainnet_organization_id!,
      ...(action.totalFeeWei !== null && { mintFeeWei: action.totalFeeWei }),
    }),
  };
}

export async function settleNativeIssuance(
  context: TenantContext,
  presence: SenderPresence,
  db: DbExecutor,
  row: IssuanceJournalRow,
): Promise<void> {
  const network = workspaceNetwork(context.transport.bases);
  const refused = () =>
    new TenantError(
      "forbidden",
      "This request is missing its issuing authority for the selected network.",
      403,
    );
  if (row.network !== network) throw refused();
  if (
    network === "sandbox" &&
    (row.workspace_id !== presence.workspace.id ||
      !sameAddress(row.publishing_wallet, presence.workspace.walletAddress) ||
      (row.document_type !== null &&
        row.proof.sandboxWorkspace &&
        (!validSandboxWorkspaceBinding(row.proof) ||
          row.proof.sandboxWorkspace.organizationId !==
            presence.workspace.organizationId ||
          !sameAddress(row.proof.sandboxWorkspace.wallet, row.publishing_wallet))))
  )
    throw refused();
  if (network === "mainnet") {
    const grant = context.transport.mainnetOperationWrites;
    if (
      row.document_type === null ||
      !row.issuer_held ||
      Object.hasOwn(row.proof, "sandboxWorkspace") ||
      row.status_tracking ||
      !row.mainnet_fee_rate ||
      !row.mainnet_organization_id ||
      row.mainnet_organization_id !== presence.workspace.organizationId ||
      row.workspace_id !== presence.workspace.id ||
      !sameAddress(row.publishing_wallet, presence.workspace.walletAddress) ||
      grant?.operation !== MAINNET_DOCUMENT_ISSUANCE ||
      grant.organizationId !== row.mainnet_organization_id
    )
      throw refused();
    const digest = mainnetOperationDigest(
      {
        workspaceId: row.workspace_id,
        organizationId: row.mainnet_organization_id,
        ownerAddress: row.publishing_wallet,
        walletId: presence.workspace.walletId,
      },
      MAINNET_DOCUMENT_ISSUANCE,
      mainnetDocumentIntent({
        requestId: row.request_id,
        documentType: row.document_type,
        fileSha256: row.upload_sha256,
        privateTitle: row.private_title ?? undefined,
        issuer: row.proof.issuer,
        rate: row.mainnet_fee_rate,
      }),
    );
    if (grant.digest !== digest) throw refused();
  }
  const templateId = await ensureTemplate(context, presence, db, row);
  const heldNonce = row.mint_nonce;
  let anchor: StatementAnchor | null = null;
  let mayDispatch = heldNonce === null && row.action_id === null;
  if (heldNonce !== null && row.action_id === null) {
    anchor = await reconcileMint(context, row, templateId);
    mayDispatch = anchor === null;
  }
  if (mayDispatch) {
    await checkTemplate(context, presence, row, templateId, 0);
    const credential = sessionCredential(presence);
    const prepared = await prepareExplicit(
      context,
      credential,
      {
        mint: {
          template_id: templateId,
          num: 1,
          data: { custom: issuanceData(row.fingerprint, row.status_tracking) },
        },
      },
      row.publishing_wallet,
    );
    if (heldNonce !== null) {
      if (prepared.nonce <= heldNonce)
        return pending("The original mint is still being reconciled.");
      // The old nonce belongs to another action. A legacy request may only
      // dispatch again if it is still the workspace's request for this PDF.
      await assertDocumentSourceCanDispatch(db, { ...row, mint_nonce: null });
    }
    ensureDispatchTime(context);
    row.mint_nonce = prepared.nonce;
    await saveIssuanceProgress(db, row);
    const response = await callTenantDual(
      "executeAction",
      { credential, body: prepared },
      scopedWrite(context, "executeAction", prepared),
    );
    if (response.kind !== "ok") {
      if (issuanceWriteDefinitelyNotApplied(response)) {
        row.mint_nonce = null;
        await saveIssuanceProgress(db, row);
        throw outcomeError(response, "minting the issuance receipt");
      }
      return pending("The original mint is still being reconciled.");
    }

    try {
      const { actionId } = parseExecuted(response.json);
      if (!DUAL_ID_PATTERN.test(actionId))
        return pending("The statement mint readback is pending.");
      row.action_id = actionId;
    } catch {
      return pending("The statement mint readback is pending.");
    }
    await saveIssuanceProgress(db, row);
  }
  if (!anchor) {
    if (row.action_id === null)
      return pending("The statement mint readback is pending.");
    const receipt = await readExactAction(context, row.action_id);
    anchor = await confirmMint(context, row, templateId, receipt);
  }
  await checkTemplate(context, presence, row, templateId, 1);
  row.action_id = anchor.actionId;
  row.anchor = anchor;
  await saveIssuanceProgress(db, row);
}
