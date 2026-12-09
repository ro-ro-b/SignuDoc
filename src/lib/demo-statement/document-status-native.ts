import { z } from "zod";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  type ActionLogRead,
} from "../dual-tenant/contract.ts";
import {
  historyProblems,
  readObjectHistory,
  readPublicObject,
  readPublicTemplate,
  type HistoryRow,
} from "../dual-tenant/ledger.ts";
import { DUAL_ID_PATTERN } from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import type { StatementAnchor } from "./journal.ts";
import {
  issuanceData,
  issuanceTemplateDefinition,
  matchesPublicReceiptMetadata,
} from "./native.ts";

export type DocumentStatusTarget = {
  workspace_id: string;
  reference: string;
  publishing_wallet: string;
  issuer: string;
  fingerprint: string;
  public_receipt_id: string | null;
  status_tracking: boolean;
  mint_nonce: number;
  anchor: StatementAnchor;
};

const hashPattern = /^0x[a-f0-9]{64}$/i;
const fingerprintPattern = /^[a-f0-9]{64}$/;
const actionDetail = z.object({
  action_logs: z.tuple([
    z.object({
      id: z.string().regex(DUAL_ID_PATTERN),
      when_created: z.iso.datetime(),
      affected_objects: z.tuple([
        z.object({ change_type: z.string().optional() }),
      ]),
    }),
  ]),
});

async function readExactAction(context: TenantContext, actionId: string) {
  const response = await callTenantDual(
    "publicActionLogs",
    { credential: { kind: "none" }, query: { id: actionId, limit: "1" } },
    context.transport,
  );
  if (response.kind !== "ok") return null;
  const details = actionDetail.safeParse(response.json);
  if (!details.success || details.data.action_logs[0].id !== actionId)
    return null;
  const [action] = parseActionLogs(response.json);
  if (!action || action.id !== actionId || action.status !== "completed")
    return null;
  const [detail] = details.data.action_logs;
  return {
    action,
    effectiveAt: detail.when_created,
    changeType: detail.affected_objects[0].change_type,
  };
}

export type DocumentHead =
  | { state: "minted" }
  | {
      state: "updated";
      actionId: string;
      actionNonce: number;
      effectiveAt: string;
      statusFingerprint: string;
    };

function historyRow(
  target: DocumentStatusTarget,
  action: ActionLogRead,
  name: "mint" | "update",
): HistoryRow | null {
  const [affected] = action.affected;
  if (
    !sameAddress(action.account, target.publishing_wallet) ||
    action.name !== name ||
    action.affected.length !== 1 ||
    affected?.id !== target.anchor.objectId ||
    affected.templateId !== target.anchor.templateId ||
    !affected.stateChangeId ||
    !DUAL_ID_PATTERN.test(affected.stateChangeId) ||
    !affected.nextStateHash ||
    !hashPattern.test(affected.nextStateHash)
  )
    return null;

  return {
    actionId: action.id,
    name,
    stateChangeId: affected.stateChangeId,
    prevStateHash: affected.prevStateHash,
    nextStateHash: affected.nextStateHash,
  };
}

export const updateCustom = (
  fingerprint: string,
  statusFingerprint: string,
) => ({
  fingerprint,
  status_fingerprint: statusFingerprint,
});

export async function readDocumentHead(
  context: TenantContext,
  target: DocumentStatusTarget,
): Promise<DocumentHead | null> {
  const { objectId, actionId, templateId, issuedAt, actor, owner } =
    target.anchor;
  const wallet = target.publishing_wallet;
  if (
    !target.status_tracking ||
    !DUAL_ID_PATTERN.test(objectId) ||
    !DUAL_ID_PATTERN.test(actionId) ||
    !DUAL_ID_PATTERN.test(templateId) ||
    !sameAddress(actor, wallet) ||
    !sameAddress(owner, wallet) ||
    !fingerprintPattern.test(target.fingerprint)
  )
    return null;

  const [object, history, template, mint] = await Promise.all([
    readPublicObject(context, objectId),
    readObjectHistory(context, objectId, 3),
    readPublicTemplate(context, templateId),
    readExactAction(context, actionId),
  ]);
  if (
    object.state !== "ok" ||
    history.state !== "ok" ||
    template.state !== "ok" ||
    !mint
  )
    return null;

  const definition = issuanceTemplateDefinition(
    target.fingerprint,
    true,
    true,
    target.public_receipt_id,
  );
  const { status_fingerprint: statusFingerprint } = object.data.custom ?? {};
  const mintRow = historyRow(target, mint.action, "mint");
  if (
    template.data.id !== templateId ||
    template.data.name !== definition.name ||
    template.data.maxSupply !== 1 ||
    template.data.mintedCount !== 1 ||
    canonicalJson(template.data.rawActions) !==
      canonicalJson(definition.actions) ||
    canonicalJson(template.data.custom) !==
      canonicalJson(definition.object.custom) ||
    canonicalJson(template.data.metadata) !==
      canonicalJson(definition.object.metadata) ||
    object.data.id !== objectId ||
    object.data.templateId !== templateId ||
    !sameAddress(object.data.owner, wallet) ||
    !object.data.stateHash ||
    !hashPattern.test(object.data.stateHash) ||
    !matchesPublicReceiptMetadata(
      target.public_receipt_id,
      object.data.metadata,
    ) ||
    typeof statusFingerprint !== "string" ||
    canonicalJson(object.data.custom) !==
      canonicalJson(updateCustom(target.fingerprint, statusFingerprint)) ||
    !mintRow ||
    mint.changeType !== "create" ||
    mint.effectiveAt !== issuedAt ||
    mint.action.nonce !== target.mint_nonce ||
    mint.action.params.templateId !== templateId ||
    mint.action.params.num !== 1 ||
    !sameAddress(mint.action.params.to ?? mint.action.account, wallet) ||
    !sameHash(
      mint.action.dataHash,
      tenantDataHash(issuanceData(target.fingerprint, true)),
    )
  )
    return null;

  const checkHistory = (rows: HistoryRow[]) => {
    const result = historyProblems(history.data, {
      objectId,
      owner: wallet,
      rows,
    });
    return (
      !result.lagging &&
      result.problems.length === 0 &&
      sameHash(rows.at(-1)?.nextStateHash, object.data.stateHash)
    );
  };

  if (
    object.data.nonce === 1 &&
    statusFingerprint === "" &&
    checkHistory([mintRow])
  ) {
    return { state: "minted" };
  }

  if (object.data.nonce !== 2 || !fingerprintPattern.test(statusFingerprint))
    return null;
  const updateId = history.data.changes.find(
    (change) => change.nextNonce === 2,
  )?.actionId;
  if (!updateId || !DUAL_ID_PATTERN.test(updateId)) return null;
  const update = await readExactAction(context, updateId);
  if (!update) return null;
  const updateRow = historyRow(target, update.action, "update");
  if (
    !updateRow ||
    (update.changeType !== undefined && update.changeType !== "update") ||
    update.action.nonce === null ||
    update.action.nonce <= target.mint_nonce ||
    Date.parse(update.effectiveAt) < Date.parse(issuedAt) ||
    update.action.params.id !== objectId ||
    !sameHash(
      update.action.dataHash,
      tenantDataHash(updateCustom(target.fingerprint, statusFingerprint)),
    ) ||
    !checkHistory([mintRow, updateRow])
  )
    return null;

  return {
    state: "updated",
    actionId: updateId,
    actionNonce: update.action.nonce,
    effectiveAt: update.effectiveAt,
    statusFingerprint,
  };
}
