import { randomBytes } from "node:crypto";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";

import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
} from "../db/connection.ts";
import {
  proveSender,
  sessionCredential,
  withSession,
  type ProvedSender,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual, type TenantOutcome } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseBalanceAmount,
  parseExecuted,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
  type ActionLogRead,
  type TenantTemplateRead,
} from "../dual-tenant/contract.ts";
import {
  requireTenantEnvelope,
  type TenantEnvelopeRow,
} from "../dual-tenant/draft.ts";
import {
  historyProblems,
  prepareExplicit,
  type HistoryRow,
} from "../dual-tenant/ledger.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import {
  OWNER_RULE_TEMPLATE_ACTIONS,
  TenantError,
} from "../dual-tenant/protocol.ts";
import { isPublishedRegistration } from "../dual-tenant/publish.ts";
import { sameAddress, sameHash } from "../dual-tenant/snapshot.ts";
import {
  readOwnTenantAgreement,
  tenantTablesExist,
  type TenantAgreement,
} from "../dual-tenant/store.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { lockContractRegister } from "./lock.ts";
import {
  proveSignedAgreement,
  rememberProof,
  type AgreementProof,
} from "./proof.ts";
import {
  blankItemSnapshot,
  ITEM_ID_PATTERN,
  itemDataHash,
  itemSnapshot,
  itemTemplateMetadata,
  MAX_ITEM_REVISION,
  MAX_ITEMS_PER_AGREEMENT,
  parseDueOn,
  parseItemKind,
  parseItemTitle,
  REQUEST_ID_PATTERN,
  termsDigest,
  type ItemBinding,
  type ItemKind,
  type ItemSnapshot,
  type ItemStatus,
  type ItemTransition,
} from "./protocol.ts";

// Obligations and renewals of a signed agreement, kept on Dual
// (db/migrations/…_dual_contract_register.sql).
//
// Every change is the workspace owner's, with their own session, after Dual
// proves at that moment that they own the organization that recorded the
// agreement, and after the agreement itself proves exactly: its published
// record, its sealed PDF's SHA-256 and its object, template, actions and
// history read afresh. An item is one object on a one-supply template of its
// own: minted when opened, then updated by the owner's account under Dual's
// owner rule when rescheduled or closed. Each revision commits to the
// agreement's object, completing action and PDF digest, the item, the
// transition, a salted digest of its private terms and the action and state
// it continues from.
//
// A revision's intent is committed before its one execute, and only one
// revision of an item can be open at a time (its lock, its pending revision
// and a unique live attempt). An answer that is lost is only ever read back:
// the original is found by its explicit action number, proved exactly with
// the item's whole chain, and kept. A new attempt is possible only after a
// definite refusal, or once Dual shows another action of the owner's account
// settled at that number. Nothing here is sent twice.

export type ItemReceipt = {
  actionId: string;
  nonce: number;
  objectId: string;
  /** The state the revision continued from; null for the opening mint. */
  previousStateHash: string | null;
  snapshot: ItemSnapshot;
  stateChangeId: string;
  stateHash: string;
  templateId: string;
};

type ItemIntent = {
  action: Record<string, unknown>;
  nonce: number;
  objectId: string | null;
  previousStateHash: string | null;
  snapshot: ItemSnapshot;
};

export type ItemRow = {
  agreement_action_id: string;
  agreement_final_sha256: string;
  agreement_object_id: string;
  business_ref: string;
  created_at: string;
  current_receipt: ItemReceipt | null;
  due_on: string | null;
  envelope_id: string;
  id: string;
  kind: ItemKind;
  object_id: string | null;
  organization_id: string;
  owner_address: string;
  pending_revision: number | null;
  request_id: string;
  revision: number;
  status: ItemStatus | null;
  template_dispatched: boolean;
  template_id: string | null;
  template_name: string;
  terms_salt: string;
  title: string | null;
  updated_at: string;
  workspace_id: string;
};

export type ItemWriteRow = {
  action_id: string | null;
  attempt: number;
  created_at: string;
  due_on: string;
  intent: ItemIntent;
  item_id: string;
  last_problem: string | null;
  receipt: ItemReceipt | null;
  revision: number;
  state: "confirmed" | "intent" | "not_applied" | "pending";
  status: ItemStatus;
  title: string;
  transition: ItemTransition;
  updated_at: string;
};

export type ItemSettlement =
  | { revision: number; state: "confirmed" }
  | { reason: string; state: "pending" }
  | { reason: string; removed: boolean; state: "not_applied" }
  | { state: "idle" };

export type ItemProof = {
  checkedAt: number;
  problems: string[];
  state: "behind" | "mismatch" | "unavailable" | "verified";
};

const held = (
  code: TenantError["code"],
  message: string,
  status = 409,
): TenantError => new TenantError(code, message, status);

const same = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);

// ---------------------------------------------------------------- rows

const ITEM_COLUMNS = `
  id, envelope_id, workspace_id, organization_id, owner_address, business_ref,
  agreement_object_id, agreement_action_id, agreement_final_sha256,
  request_id, kind, terms_salt, template_name, template_id,
  template_dispatched, object_id, title, due_on, status, revision,
  current_receipt, pending_revision, created_at, updated_at
`;

export async function readItemRow(
  database: DbExecutor,
  itemId: string,
): Promise<ItemRow | null> {
  return ITEM_ID_PATTERN.test(itemId)
    ? queryOne<ItemRow>(
        database,
        `SELECT ${ITEM_COLUMNS} FROM dual_contract_items WHERE id = $1`,
        [itemId],
      )
    : null;
}

/** One of an agreement's items, only for the workspace that owns it. */
async function requireOwnItem(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
  itemId: string,
): Promise<ItemRow> {
  const item = await readItemRow(database, itemId);

  if (!item || item.workspace_id !== workspaceId || item.envelope_id !== envelopeId) {
    throw held("not_found", "No such obligation or renewal.", 404);
  }

  return item;
}

export async function listItemRows(
  database: DbExecutor,
  envelopeId: string,
): Promise<ItemRow[]> {
  return queryMany<ItemRow>(
    database,
    `SELECT ${ITEM_COLUMNS} FROM dual_contract_items
     WHERE envelope_id = $1 AND (revision > 0 OR pending_revision IS NOT NULL)
     ORDER BY created_at ASC, id ASC LIMIT $2`,
    [envelopeId, MAX_ITEMS_PER_AGREEMENT],
  );
}

/** The live (not refused) attempt of each revision, oldest first. */
export async function listItemWrites(
  database: DbExecutor,
  itemIds: readonly string[],
): Promise<ItemWriteRow[]> {
  if (itemIds.length === 0) {
    return [];
  }

  return queryMany<ItemWriteRow>(
    database,
    `SELECT item_id, revision, attempt, transition, title, due_on, status,
            intent, action_id, receipt, state, last_problem, created_at, updated_at
     FROM dual_contract_item_writes
     WHERE item_id = ANY($1::text[]) AND state <> 'not_applied'
     ORDER BY item_id ASC, revision ASC`,
    [[...itemIds]],
  );
}

type ItemRevision = Pick<
  ItemWriteRow, "due_on" | "revision" | "status" | "title" | "transition"
> & { receipt: ItemReceipt };

export function isConfirmedItemWrite(
  write: ItemWriteRow,
): write is ItemWriteRow & ItemRevision {
  return write.state === "confirmed" && write.receipt !== null;
}

async function confirmedWrites(
  database: DbExecutor,
  itemId: string,
): Promise<ItemRevision[]> {
  return (await listItemWrites(database, [itemId])).filter(isConfirmedItemWrite);
}

export function bindingOf(item: ItemRow): ItemBinding {
  return {
    agreementCompletionActionId: item.agreement_action_id,
    agreementFinalSha256: item.agreement_final_sha256,
    agreementObjectId: item.agreement_object_id,
    businessRef: item.business_ref,
    itemId: item.id,
    kind: item.kind,
    organizationId: item.organization_id,
    ownerAddress: item.owner_address,
  };
}

// ---------------------------------------------------------------- the agreement

/**
 * A workspace agreement the register holds: signed, its completion released
 * and its record published. Anything else, or another workspace's, reads as
 * not found.
 */
export async function requireRegisterAgreement(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<{ agreement: TenantAgreement; envelope: TenantEnvelopeRow }> {
  const envelope = await requireTenantEnvelope(database, workspaceId, envelopeId);
  const agreement = (await tenantTablesExist(database))
    ? await readOwnTenantAgreement(database, workspaceId, envelopeId)
    : null;

  if (
    envelope.status !== "completed" ||
    !agreement ||
    agreement.completionReleasedAt === null ||
    !agreement.objectId ||
    !agreement.templateId ||
    !isPublishedRegistration(agreement.registration, agreement.businessRef)
  ) {
    throw held(
      "not_found",
      "This agreement is not in the signed agreement register: it is not signed, or its record is not published yet.",
      404,
    );
  }

  return { agreement, envelope };
}

type Proven = {
  agreement: TenantAgreement;
  completion: { actionId: string; finalSha256: string };
  envelope: TenantEnvelopeRow;
  proof: AgreementProof;
  proved: ProvedSender;
};

const PROOF_WORDS: Record<AgreementProof["outcome"], string> = {
  behind: "Dual has not settled its last action yet",
  fail: "something about it differs",
  pass: "it holds",
  unavailable: "the sealed PDF or Dual could not be read",
};

/**
 * Before any change: the owner is the organization's real owner, proved by
 * Dual now, and the agreement proves exactly, now. Throws otherwise, with
 * nothing written anywhere.
 */
export async function proveOwnerAndAgreement(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
): Promise<Proven> {
  const { database } = context;
  const { agreement, envelope } = await requireRegisterAgreement(
    database,
    presence.workspace.id,
    envelopeId,
  );
  const proved = await proveSender(context, presence);

  return {
    ...await proveRegisterEvidence(context, agreement, envelope, proved),
    proved,
  };
}

/** A frozen agreement can recheck its predecessor under the same proved owner binding. */
export async function proveAgreementForBoundOwner(
  context: TenantContext,
  owner: Pick<TenantAgreement, "workspaceId" | "organizationId" | "ownerAddress" | "walletId">,
  envelopeId: string,
) {
  const { agreement, envelope } = await requireRegisterAgreement(context.database, owner.workspaceId, envelopeId);
  return proveRegisterEvidence(context, agreement, envelope, {
    organizationId: owner.organizationId,
    address: owner.ownerAddress,
    walletId: owner.walletId,
  });
}

async function proveRegisterEvidence(
  context: TenantContext,
  agreement: TenantAgreement,
  envelope: TenantEnvelopeRow,
  owner: Pick<ProvedSender, "organizationId" | "address" | "walletId">,
): Promise<Omit<Proven, "proved">> {
  if (
    agreement.organizationId !== owner.organizationId ||
    !sameAddress(agreement.ownerAddress, owner.address) ||
    agreement.walletId !== owner.walletId
  ) {
    throw held(
      "mismatch",
      "Only the owner of the organization that recorded this agreement can change its obligations and renewals. Nothing was written.",
    );
  }

  const envelopeId = agreement.envelopeId;
  const workspaceId = agreement.workspaceId;
  const proof = await proveSignedAgreement(context, context.storage(), {
    agreement,
    envelopeId,
    signedPdfKey: envelope.signedPdfKey,
    workspaceId,
  });

  await rememberProof(context.database, { envelopeId, proof, workspaceId });

  if (proof.outcome !== "pass" || !proof.completion) {
    throw held(
      proof.outcome === "fail" ? "mismatch" : "not_ready",
      `This signed agreement does not prove exactly on Dual right now (${PROOF_WORDS[proof.outcome]}). Nothing was written.`,
    );
  }

  return { agreement, completion: proof.completion, envelope, proof };
}

// ---------------------------------------------------------------- reads of Dual

async function publicJson(
  context: Pick<TenantContext, "transport">,
  operation:
    | "publicActionLogs"
    | "publicObject"
    | "publicObjectHistory"
    | "publicTemplate",
  params?: { objectId?: string; templateId?: string },
  query?: Record<string, string>,
): Promise<unknown> {
  const outcome = await callTenantDual(
    operation,
    {
      credential: { kind: "none" },
      ...(params ? { params } : {}),
      ...(query ? { query } : {}),
    },
    context.transport,
  );

  if (outcome.kind !== "ok") {
    throw new Error("Dual public read unavailable");
  }

  return outcome.json;
}

function nameOf(action: unknown): string {
  return action !== null &&
    typeof action === "object" &&
    typeof (action as { name?: unknown }).name === "string"
    ? (action as { name: string }).name
    : "";
}

/** Everything wrong with an item's template as read back. */
function templateProblems(
  read: TenantTemplateRead,
  item: ItemRow,
  minted: 0 | 1,
  privateView: boolean,
): string[] {
  const problems: string[] = [];
  const blank = blankItemSnapshot(bindingOf(item));
  const actions = [...read.rawActions].sort((left, right) =>
    nameOf(left).localeCompare(nameOf(right)),
  );

  if (read.name !== item.template_name) {
    problems.push("its name is not this item's");
  }

  if (read.maxSupply !== 1 || read.mintedCount !== minted) {
    problems.push(
      minted === 0
        ? "it does not allow exactly one object, none made yet"
        : "it does not allow exactly one object, already made",
    );
  }

  if (!same(actions, OWNER_RULE_TEMPLATE_ACTIONS)) {
    problems.push(
      "its actions are not exactly a private mint and an update under Dual's owner rule",
    );
  }

  if (!same(read.custom, blank)) {
    problems.push("its starting custom data is not this item's binding");
  }

  if (
    !Object.entries(itemTemplateMetadata(item.template_name)).every(
      ([key, value]) => read.metadata?.[key] === value,
    )
  ) {
    problems.push("its metadata is not this item's");
  }

  if (privateView) {
    if (!sameAddress(read.owner, item.owner_address)) {
      problems.push("it was not created by the owner's own account");
    }

    if (!same([...(read.publicCustom ?? [])].sort(), Object.keys(blank).sort())) {
      problems.push("it does not publish exactly the item's fields");
    }
  }

  return problems;
}

/** The chain the receipts must make on their own, before Dual is read. */
function chainProblems(item: ItemRow, writes: readonly ItemRevision[]): string[] {
  const problems: string[] = [];
  const blank = blankItemSnapshot(bindingOf(item));
  const latest = writes.at(-1);

  if (
    !latest ||
    writes.length !== item.revision ||
    !same(latest.receipt, item.current_receipt) ||
    latest.title !== item.title ||
    latest.due_on !== item.due_on ||
    latest.status !== item.status
  ) {
    problems.push("the current terms do not match the confirmed journal");
  }

  writes.forEach((write, index) => {
    const { receipt } = write;
    const revision = index + 1;
    const before = writes[index - 1]?.receipt;
    const snapshot = receipt.snapshot;
    const at = `revision ${String(revision)}`;
    const fixed = Object.fromEntries(
      Object.keys(blank).map((key) => [key, snapshot[key as keyof ItemSnapshot]]),
    );

    if (
      !same(Object.keys(snapshot).sort(), Object.keys(blank).sort()) ||
      !same(
        { ...fixed, revision: 0, transition: "", status: "", terms_sha256: "", previous_action_id: "", previous_state_hash: "" },
        blank,
      )
    ) {
      problems.push(`${at} is not bound to this item`);
    }

    if (
      snapshot.revision !== revision ||
      receipt.templateId !== item.template_id ||
      receipt.objectId !== item.object_id ||
      snapshot.previous_action_id !== (before?.actionId ?? "") ||
      snapshot.previous_state_hash !== (before?.stateHash ?? "") ||
      receipt.previousStateHash !== (before?.stateHash ?? null) ||
      (before && !(receipt.nonce > before.nonce))
    ) {
      problems.push(`${at} does not follow on from the one before`);
    }

    if (
      write.revision !== revision ||
      write.transition !== snapshot.transition ||
      write.status !== snapshot.status ||
      snapshot.terms_sha256 !== termsDigest({
        dueOn: write.due_on,
        itemId: item.id,
        revision,
        salt: item.terms_salt,
        title: write.title,
      })
    ) {
      problems.push(`${at} does not match the committed terms`);
    }

    const opening = revision === 1;
    const valid =
      (opening && snapshot.transition === "opened" && snapshot.status === "open") ||
      (!opening && snapshot.transition === "rescheduled" && snapshot.status === "open") ||
      (!opening && snapshot.transition === "closed" && snapshot.status === "closed");

    if (!valid || before?.snapshot.status === "closed") {
      problems.push(`${at} is not a transition this item could make`);
    }
  });

  return problems;
}

/**
 * Fresh public reads only: the item's object holds exactly its latest
 * revision, held by the owner's account at one nonce per revision; its
 * template is exactly its own, one object made; its latest action is that
 * revision's, settled, by that account, at its number and digest; and the
 * object's whole public history is exactly every revision, in order, each
 * continuing from the one before. Never writes.
 */
export async function proveItemChain(
  context: Pick<TenantContext, "now" | "transport">,
  item: ItemRow,
  writes: readonly ItemRevision[],
): Promise<ItemProof> {
  const checkedAt = context.now();
  const receipts = writes.map((write) => write.receipt);
  const latest = receipts.at(-1);

  if (!latest || !item.template_id) {
    return { checkedAt, problems: ["nothing is confirmed for it yet"], state: "mismatch" };
  }

  const local = chainProblems(item, writes);

  if (local.length > 0) {
    return { checkedAt, problems: local, state: "mismatch" };
  }

  let objectJson: unknown, templateJson: unknown, actionJson: unknown, historyJson: unknown;

  try {
    [objectJson, templateJson, actionJson, historyJson] = await Promise.all([
      publicJson(context, "publicObject", { objectId: latest.objectId }),
      publicJson(context, "publicTemplate", { templateId: latest.templateId }),
      publicJson(context, "publicActionLogs", undefined, {
        id: latest.actionId,
        limit: "1",
      }),
      publicJson(
        context,
        "publicObjectHistory",
        { objectId: latest.objectId },
        { limit: String(Math.min(25, receipts.length + 1)) },
      ),
    ]);
  } catch {
    return {
      checkedAt,
      problems: ["The public Dual record could not be read just now"],
      state: "unavailable",
    };
  }

  const problems: string[] = [];
  let behind = false;

  try {
    const object = parsePublicObject(objectJson);
    const template = parsePublicTemplate(templateJson);
    const actions = parseActionLogs(actionJson);
    const history = parseObjectHistory(historyJson);
    const mint = receipts.length === 1;
    const action = actions[0];
    const affected = action?.affected[0];

    if (
      object.id !== latest.objectId ||
      object.templateId !== latest.templateId ||
      !sameAddress(object.owner, item.owner_address)
    ) {
      problems.push("object: it is not this item's, held by the owner's account");
    } else if (!same(object.custom, latest.snapshot)) {
      // An earlier revision still showing is Dual catching up; anything
      // else differs.
      if (receipts.slice(0, -1).some((receipt) => same(object.custom, receipt.snapshot))) {
        behind = true;
      } else {
        problems.push("object: its custom data is not the latest revision");
      }
    } else if (object.nonce !== receipts.length || !sameHash(object.stateHash, latest.stateHash)) {
      problems.push("object: it is not in exactly the state its latest revision left it in");
    }

    problems.push(
      ...templateProblems(template, item, 1, false).map((problem) => `template: ${problem}`),
    );

    if (template.id !== latest.templateId) {
      problems.push("template: it is a different template");
    }

    if (actions.length === 0) {
      behind = true;
    } else if (
      actions.length !== 1 ||
      !action ||
      action.id !== latest.actionId ||
      action.name !== (mint ? "mint" : "update") ||
      action.nonce !== latest.nonce ||
      !sameAddress(action.account, item.owner_address) ||
      !sameHash(action.dataHash, itemDataHash(latest.snapshot)) ||
      action.affected.length !== 1 ||
      !affected ||
      affected.id !== latest.objectId ||
      (affected.templateId !== null && affected.templateId !== latest.templateId) ||
      !sameHash(affected.nextStateHash, latest.stateHash) ||
      affected.stateChangeId !== latest.stateChangeId ||
      (mint
        ? (action.params.templateId !== null && action.params.templateId !== latest.templateId) ||
          (action.params.num !== null && action.params.num !== 1)
        : (action.params.id !== null && action.params.id !== latest.objectId) ||
          !sameHash(affected.prevStateHash, latest.previousStateHash))
    ) {
      problems.push("action: the latest revision's action is not exactly the one kept");
    } else if (action.status !== "completed") {
      if (action.status === "failed") {
        problems.push("action: Dual reports the latest revision's action failed");
      } else {
        behind = true;
      }
    }

    const rows: HistoryRow[] = receipts.map((receipt, index) => ({
      actionId: receipt.actionId,
      name: index === 0 ? "mint" : "update",
      nextStateHash: receipt.stateHash,
      prevStateHash: receipt.previousStateHash,
      stateChangeId: receipt.stateChangeId,
    }));
    const chain = historyProblems(history, {
      objectId: latest.objectId,
      owner: item.owner_address,
      rows,
    });

    problems.push(...chain.problems.map((problem) => `history: ${problem}`));
    behind ||= chain.lagging;
  } catch {
    problems.push("Dual answered with something this app does not recognise");
  }

  return {
    checkedAt,
    problems,
    state: problems.length > 0 ? "mismatch" : behind ? "behind" : "verified",
  };
}

// ---------------------------------------------------------------- locking

// Keep the lock in a separate transaction so the write intent can commit before
// dispatch and remain available for reconciliation even if this request fails.
async function withContractLock<T>(
  context: TenantContext,
  envelopeId: string,
  work: () => Promise<T>,
): Promise<T> {
  return withTransaction(async (tx) => {
    if (!(await lockContractRegister(tx, envelopeId))) {
      throw held(
        "conflict",
        "Another change to this agreement's register is in progress. Try again in a moment.",
      );
    }

    return work();
  }, context.database);
}

// ---------------------------------------------------------------- settling

/** Reads a live attempt back by its number. Never sends anything. */
async function reconcileItem(
  context: TenantContext,
  itemId: string,
): Promise<ItemSettlement> {
  const { database } = context;
  const item = await readItemRow(database, itemId);

  if (!item || item.pending_revision === null) {
    return { state: "idle" };
  }

  const write = await queryOne<ItemWriteRow>(
    database,
    `SELECT item_id, revision, attempt, transition, title, due_on, status,
            intent, action_id, receipt, state, last_problem, created_at, updated_at
     FROM dual_contract_item_writes
     WHERE item_id = $1 AND revision = $2 AND state IN ('intent', 'pending')`,
    [itemId, item.pending_revision],
  );

  if (!write) {
    return {
      reason: "The change's intent could not be read here; nothing is sent until it is.",
      state: "pending",
    };
  }

  const { intent } = write;
  const mint = write.revision === 1;
  const kind = mint ? "mint" : "update";
  const digest = itemDataHash(intent.snapshot);
  let listed: ActionLogRead[];

  try {
    listed = parseActionLogs(
      await publicJson(
        context,
        "publicActionLogs",
        undefined,
        write.action_id
          ? { id: write.action_id, limit: "1" }
          : {
              account: item.owner_address,
              limit: "25",
              order: "desc",
              ...(item.object_id ? { object_id: item.object_id } : {}),
            },
      ),
    );
  } catch {
    return {
      reason: "Dual's action log could not be read just now. The change is never sent again; check again in a moment.",
      state: "pending",
    };
  }

  const atNumber = listed.filter(
    (entry) =>
      entry.nonce === intent.nonce && sameAddress(entry.account, item.owner_address),
  );
  const entry = atNumber[0];

  if (atNumber.length !== 1 || !entry) {
    return {
      reason: "Dual does not list the change at its number yet. It is never sent again; check again in a moment.",
      state: "pending",
    };
  }

  const ours =
    entry.name === kind &&
    sameHash(entry.dataHash, digest) &&
    (mint
      ? entry.params.templateId === null || entry.params.templateId === item.template_id
      : entry.affected.some((object) => object.id === item.object_id)) &&
    (write.action_id === null || entry.id === write.action_id);

  if (!ours) {
    // Another action of the owner's account took the number and settled:
    // this change can never run. Anything less is not proof of that.
    const statesOther =
      (entry.name !== null && entry.name !== kind) ||
      (entry.dataHash !== null && !sameHash(entry.dataHash, digest));

    if (statesOther && entry.status === "completed" && write.action_id === null) {
      return settleNotApplied(
        context,
        item,
        write,
        "Another action of your account settled at this change's number, so it never ran.",
      );
    }

    return {
      reason: "Dual lists an action at the change's number that cannot be told apart from it yet. Nothing is sent again.",
      state: "pending",
    };
  }

  if (entry.status === "failed") {
    return settleNotApplied(context, item, write, "Dual reports the change failed to settle.");
  }

  const affected = entry.affected[0];

  if (
    entry.status !== "completed" ||
    entry.affected.length !== 1 ||
    !affected?.nextStateHash ||
    !affected.stateChangeId ||
    !item.template_id ||
    (!mint && affected.id !== item.object_id)
  ) {
    return {
      reason: "Dual has not settled the change yet. It is never sent again; check again in a moment.",
      state: "pending",
    };
  }

  const receipt: ItemReceipt = {
    actionId: entry.id,
    nonce: intent.nonce,
    objectId: affected.id,
    previousStateHash: intent.previousStateHash,
    snapshot: intent.snapshot,
    stateChangeId: affected.stateChangeId,
    stateHash: affected.nextStateHash,
    templateId: item.template_id,
  };
  const confirmed = await confirmedWrites(database, itemId);
  const proof = await proveItemChain(
    context,
    {
      ...item,
      current_receipt: receipt,
      due_on: write.due_on,
      object_id: item.object_id ?? receipt.objectId,
      revision: write.revision,
      status: write.status,
      title: write.title,
    },
    [...confirmed, { ...write, receipt }],
  );

  if (proof.state !== "verified") {
    return {
      reason:
        proof.state === "mismatch"
          ? `Dual's record of the change does not match what was sent (${proof.problems.join("; ")}). It is held; nothing is sent again.`
          : "Dual has not shown every part of the change yet. Check again in a moment.",
      state: "pending",
    };
  }

  const kept = await withTransaction(async (tx) => {
    const done = await tx.query(
      `UPDATE dual_contract_item_writes
       SET state = 'confirmed', receipt = $4, action_id = $5, last_problem = NULL, updated_at = $6
       WHERE item_id = $1 AND revision = $2 AND attempt = $3 AND state IN ('intent', 'pending')`,
      [itemId, write.revision, write.attempt, JSON.stringify(receipt), receipt.actionId, context.now()],
    );
    const moved = await tx.query(
      `UPDATE dual_contract_items
       SET revision = $2, title = $3, due_on = $4, status = $5,
           current_receipt = $6, object_id = COALESCE(object_id, $7),
           pending_revision = NULL, updated_at = $8
       WHERE id = $1 AND pending_revision = $2 AND revision = $2 - 1
         AND (object_id IS NULL OR object_id = $7)`,
      [
        itemId,
        write.revision,
        write.title,
        write.due_on,
        write.status,
        JSON.stringify(receipt),
        receipt.objectId,
        context.now(),
      ],
    );

    if (done.rowCount !== 1 || moved.rowCount !== 1) {
      throw held("conflict", "The item changed while its change was being confirmed.");
    }

    return true;
  }, context.database).catch((error: unknown) => {
    if (error instanceof TenantError) {
      return false;
    }

    throw error;
  });

  return kept
    ? { revision: write.revision, state: "confirmed" }
    : { reason: "The confirmation could not be kept here; check again.", state: "pending" };
}

/**
 * A change proven never to have run: its attempt is closed, and the item
 * stays as last confirmed. An opening that never ran leaves nothing, so the
 * item itself goes; whatever template was made for it stays unused on Dual.
 */
async function settleNotApplied(
  context: TenantContext,
  item: ItemRow,
  write: ItemWriteRow,
  reason: string,
): Promise<ItemSettlement> {
  const removed = await withTransaction(async (tx) => {
    await tx.query(
      `UPDATE dual_contract_item_writes
       SET state = 'not_applied', last_problem = $4, updated_at = $5
       WHERE item_id = $1 AND revision = $2 AND attempt = $3 AND state IN ('intent', 'pending')`,
      [item.id, write.revision, write.attempt, reason, context.now()],
    );

    if (write.revision === 1) {
      const gone = await tx.query(
        `DELETE FROM dual_contract_items WHERE id = $1 AND revision = 0 AND pending_revision = 1`,
        [item.id],
      );

      return gone.rowCount === 1;
    }

    await tx.query(
      `UPDATE dual_contract_items SET pending_revision = NULL, updated_at = $3
       WHERE id = $1 AND pending_revision = $2`,
      [item.id, write.revision, context.now()],
    );

    return false;
  }, context.database);

  return { reason, removed, state: "not_applied" };
}

async function settle(context: TenantContext, itemId: string): Promise<ItemSettlement> {
  let result = await reconcileItem(context, itemId);

  // Public action, object and history views can catch up at different times.
  for (const delay of context.settleDelaysMs.slice(0, 3)) {
    if (result.state !== "pending") {
      break;
    }

    await context.sleep(delay);
    result = await reconcileItem(context, itemId);
  }

  return result;
}

// ---------------------------------------------------------------- writing

const REFUSAL_WORDS: Partial<Record<string, string>> = {
  action_number:
    "another write of your account took its action number first; submit it again",
  balance:
    "the organization’s balance on this network is too low to cover the fee",
  credential: "your session was not accepted; sign in again",
  permission: "your role does not allow it",
};

function refusalWords(outcome: TenantOutcome): string {
  return (
    (outcome.reason && REFUSAL_WORDS[outcome.reason]) ??
    `HTTP ${String(outcome.status ?? "none")}`
  );
}

/** The item's template, found by its exact name or made once, read back exactly. */
async function ensureTemplate(
  context: TenantContext,
  presence: SenderPresence,
  item: ItemRow,
): Promise<ItemRow> {
  if (item.template_id) {
    return item;
  }

  const { database } = context;
  const lookup = () =>
    readNativeTemplateMatches(context, presence, item.template_name);
  let found = await lookup();

  if (!found.matches) {
    throw held("dual_unavailable", `${found.detail}. Nothing was written; try again.`, 503);
  }

  if (found.matches.length === 0 && !item.template_dispatched) {
    const claimed = await database.query(
      `UPDATE dual_contract_items SET template_dispatched = true, updated_at = $2
       WHERE id = $1 AND template_dispatched = false AND template_id IS NULL`,
      [item.id, context.now()],
    );

    if (claimed.rowCount === 1) {
      const blank = blankItemSnapshot(bindingOf(item));

      // Exactly one request; whatever it answers is settled by reading.
      await withSession(
        context,
        presence,
        "createTemplate",
        {
          body: {
            actions: JSON.parse(JSON.stringify(OWNER_RULE_TEMPLATE_ACTIONS)) as unknown[],
            factory: { max_supply: 1 },
            name: item.template_name,
            object: {
              custom: blank,
              metadata: itemTemplateMetadata(item.template_name),
            },
            public_access: { custom: Object.keys(blank) },
          },
        },
        { read: false },
      );
    }

    found = await lookup();

    if (!found.matches) {
      throw held("dual_unavailable", `${found.detail}. Nothing was minted; try again.`, 503);
    }
  }

  const template = found.matches[0];

  if (
    found.matches.length !== 1 ||
    !template ||
    templateProblems(template, item, 0, true).length > 0
  ) {
    throw held(
      "not_ready",
      "Dual does not show this item's template exactly yet; it is never made twice. Check again in a moment.",
    );
  }

  await database.query(
    `UPDATE dual_contract_items SET template_id = $2, updated_at = $3
     WHERE id = $1 AND template_id IS NULL`,
    [item.id, template.id, context.now()],
  );

  const stored = await readItemRow(database, item.id);

  if (!stored || stored.template_id !== template.id) {
    throw held("mismatch", "This item's template changed. Nothing was written.");
  }

  return stored;
}

/**
 * One revision, sent once: its intent committed first, then its single
 * execute, then reading back. A definite refusal is settled at once; any
 * other answer is only read back.
 */
async function writeRevision(
  context: TenantContext,
  presence: SenderPresence,
  proven: Proven,
  current: ItemRow,
  change: {
    dueOn: string;
    status: ItemStatus;
    title: string;
    transition: ItemTransition;
  },
): Promise<ItemSettlement> {
  const { database } = context;
  const revision = current.revision + 1;
  const opening = revision === 1;

  if (!opening && (!current.object_id || !current.current_receipt)) {
    throw held("mismatch", "This item's object is not recorded here. Nothing was written.");
  }

  // Before anything is made on Dual, a template included.
  const balance = await withSession(
    context,
    presence,
    "readBalance",
    { params: { organizationId: presence.workspace.organizationId } },
    { read: true },
  );

  if (balance.kind !== "ok")
    throw held("not_ready", "The workspace balance could not be read. Check Funding and try again.");
  if (parseBalanceAmount(balance.json) <= BigInt(0))
    throw held("not_ready", "This organization needs a positive balance on the selected network. Open Funding to check its balance.");

  const item = await ensureTemplate(context, presence, current);
  const previous = item.current_receipt;
  const snapshot = itemSnapshot(bindingOf(item), {
    previousActionId: previous?.actionId ?? null,
    previousStateHash: previous?.stateHash ?? null,
    revision,
    status: change.status,
    termsSha256: termsDigest({
      dueOn: change.dueOn,
      itemId: item.id,
      revision,
      salt: item.terms_salt,
      title: change.title,
    }),
    transition: change.transition,
  });
  const action: Record<string, unknown> = opening
    ? { mint: { data: { custom: snapshot }, num: 1, template_id: item.template_id } }
    : { update: { data: { custom: snapshot }, id: item.object_id } };
  const credential = sessionCredential(presence);
  const prepared = await prepareExplicit(context, credential, action, proven.proved.address);
  const intent: ItemIntent = {
    action: prepared.action,
    nonce: prepared.nonce,
    objectId: item.object_id,
    previousStateHash: previous?.stateHash ?? null,
    snapshot,
  };

  // Committed before the one execute: whoever commits first changes it.
  const attempt = await withTransaction(async (tx) => {
    const next = await tx.query<{ attempt: number }>(
      `SELECT COALESCE(max(attempt), 0) + 1 AS attempt FROM dual_contract_item_writes
       WHERE item_id = $1 AND revision = $2`,
      [item.id, revision],
    );
    const number = Number(next.rows[0]?.attempt ?? 1);
    const claimed = await tx.query(
      `UPDATE dual_contract_items SET pending_revision = $2, updated_at = $3
       WHERE id = $1 AND pending_revision IS NULL AND revision = $2 - 1`,
      [item.id, revision, context.now()],
    );

    if (claimed.rowCount !== 1) {
      throw held(
        "conflict",
        "This item changed while it was being prepared. Nothing was sent; review it and try again.",
      );
    }

    await tx.query(
      `INSERT INTO dual_contract_item_writes (
         item_id, revision, attempt, transition, title, due_on, status,
         intent, state, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'intent', $9, $9)`,
      [
        item.id,
        revision,
        number,
        change.transition,
        change.title,
        change.dueOn,
        change.status,
        JSON.stringify(intent),
        context.now(),
      ],
    );

    return number;
  }, database);

  const outcome = await callTenantDual(
    "executeAction",
    { body: { action: prepared.action, nonce: prepared.nonce }, credential },
    context.transport,
  );

  if (outcome.kind === "ok" || outcome.kind === "uncertain") {
    let actionId: string | null = null;

    if (outcome.kind === "ok") {
      try {
        actionId = parseExecuted(outcome.json).actionId;
      } catch {
        /* the committed intent remains, and is read back by its number */
      }
    }

    await database.query(
      `UPDATE dual_contract_item_writes
       SET state = 'pending', action_id = COALESCE(action_id, $4), last_problem = $5, updated_at = $6
       WHERE item_id = $1 AND revision = $2 AND attempt = $3 AND state = 'intent'`,
      [
        item.id,
        revision,
        attempt,
        actionId,
        outcome.kind === "uncertain"
          ? "Dual's answer was lost. It is read back by its number, never sent again."
          : null,
        context.now(),
      ],
    );

    return settle(context, item.id);
  }

  // A definite no (refused, unauthenticated, rate limited, not taken):
  // nothing ran, and its explicit number would refuse a repeat anyway.
  const write = await queryOne<ItemWriteRow>(
    database,
    `SELECT item_id, revision, attempt, transition, title, due_on, status,
            intent, action_id, receipt, state, last_problem, created_at, updated_at
     FROM dual_contract_item_writes WHERE item_id = $1 AND revision = $2 AND attempt = $3`,
    [item.id, revision, attempt],
  );
  const words = refusalWords(outcome);

  if (write) {
    await settleNotApplied(context, item, write, `Dual refused it: ${words}.`);
  }

  throw held(
    "dual_refused",
    `Dual refused ${opening ? "recording this item" : "this change"} (${words}). Nothing was recorded on Dual${opening ? "; you can submit it again" : ""}.`,
  );
}

// ---------------------------------------------------------------- the owner's actions

function requireConfirm(value: unknown, what: string): void {
  if (value !== true) {
    throw held("invalid_request", `Confirm that you want to ${what}.`, 400);
  }
}

function requireRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw held("invalid_request", "Say which revision of the item you are changing.", 400);
  }

  return value;
}

/**
 * Opens an obligation or renewal on a signed agreement: proved owner, proved
 * agreement, then its template and its mint, once. The same form submitted
 * again (its requestId) only reads back the item it opened.
 */
export async function openContractItem(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: { confirm: unknown; dueOn: unknown; kind: unknown; requestId: unknown; title: unknown },
): Promise<{ itemId: string | null; settlement: ItemSettlement }> {
  requireConfirm(input.confirm, "record this item on Dual");

  const kind = parseItemKind(input.kind);
  const title = parseItemTitle(input.title);
  const dueOn = parseDueOn(input.dueOn);
  const requestId = typeof input.requestId === "string" ? input.requestId : "";

  if (!REQUEST_ID_PATTERN.test(requestId)) {
    throw held("invalid_request", "This form has no request id; reload the page.", 400);
  }

  const { database } = context;

  return withContractLock(context, envelopeId, async () => {
    const proven = await proveOwnerAndAgreement(context, presence, envelopeId);
    const existing = await queryOne<ItemRow>(
      database,
      `SELECT ${ITEM_COLUMNS} FROM dual_contract_items WHERE envelope_id = $1 AND request_id = $2`,
      [envelopeId, requestId],
    );

    if (existing) {
      // The same submission again: never a second item. One already sent is
      // only read back; one that stopped before its intent (no funds, Dual
      // busy) goes on, under its own template and kind.
      return {
        itemId: existing.id,
        settlement:
          existing.revision === 0 && existing.pending_revision === null
            ? await writeRevision(context, presence, proven, existing, {
                dueOn,
                status: "open",
                title,
                transition: "opened",
              })
            : await settle(context, existing.id),
      };
    }

    // Rows that stopped before their intent hold nothing and do not count.
    const count = await queryOne<{ count: number }>(
      database,
      `SELECT count(*)::int AS count FROM dual_contract_items
       WHERE envelope_id = $1 AND (revision > 0 OR pending_revision IS NOT NULL)`,
      [envelopeId],
    );

    if ((count?.count ?? 0) >= MAX_ITEMS_PER_AGREEMENT) {
      throw held(
        "conflict",
        `This agreement already has ${String(MAX_ITEMS_PER_AGREEMENT)} obligations and renewals, the most it can have.`,
      );
    }

    const { agreement, completion } = proven;
    const itemId = randomBytes(16).toString("hex");
    const templateName = newPublicReceiptName();

    await database.query(
      `INSERT INTO dual_contract_items (
         id, envelope_id, workspace_id, organization_id, owner_address,
         business_ref, agreement_object_id, agreement_action_id,
         agreement_final_sha256, request_id, kind, terms_salt, template_name,
         created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
      [
        itemId,
        envelopeId,
        presence.workspace.id,
        agreement.organizationId,
        agreement.ownerAddress.toLowerCase(),
        agreement.businessRef,
        agreement.objectId,
        completion.actionId,
        completion.finalSha256,
        requestId,
        kind,
        randomBytes(32).toString("hex"),
        templateName,
        context.now(),
      ],
    );

    const item = (await readItemRow(database, itemId))!;

    return {
      itemId,
      settlement: await writeRevision(context, presence, proven, item, {
        dueOn,
        status: "open",
        title,
        transition: "opened",
      }),
    };
  });
}

/**
 * Reschedules or closes an open item, at the revision the owner saw: proved
 * owner, proved agreement, the item's whole chain proved on Dual, then one
 * update from exactly its latest state.
 */
export async function changeContractItem(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  itemId: string,
  input:
    | { confirm: unknown; dueOn: unknown; expectedRevision: unknown; transition: "rescheduled" }
    | { confirm: unknown; expectedRevision: unknown; transition: "closed" },
): Promise<ItemSettlement> {
  const rescheduling = input.transition === "rescheduled";

  requireConfirm(input.confirm, rescheduling ? "record the new due date on Dual" : "close this item on Dual");

  const expectedRevision = requireRevision(input.expectedRevision);
  const dueOn = rescheduling ? parseDueOn(input.dueOn) : null;
  const { database } = context;

  await requireOwnItem(database, presence.workspace.id, envelopeId, itemId);

  return withContractLock(context, envelopeId, async () => {
    const proven = await proveOwnerAndAgreement(context, presence, envelopeId);
    let item = await requireOwnItem(database, presence.workspace.id, envelopeId, itemId);

    if (item.pending_revision !== null) {
      const settled = await settle(context, itemId);

      if (settled.state === "pending") {
        throw held(
          "conflict",
          "This item's last change is still being confirmed on Dual. Check it before changing it again; nothing was sent.",
        );
      }

      item = await requireOwnItem(database, presence.workspace.id, envelopeId, itemId);
    }

    if (item.revision !== expectedRevision) {
      throw held(
        "conflict",
        "This item changed since you looked at it. Review it and try again; nothing was sent.",
      );
    }

    if (item.status !== "open" || !item.title || !item.due_on) {
      throw held("conflict", "This item is closed, and stays closed.");
    }

    if (item.revision >= MAX_ITEM_REVISION) {
      throw held("conflict", "This item has reached its revision limit.");
    }

    if (rescheduling && item.revision === MAX_ITEM_REVISION - 1) {
      throw held("conflict", "Close this item before opening a new one with the new date.");
    }

    if (rescheduling && dueOn === item.due_on) {
      throw held("invalid_request", "That is already its due date.", 400);
    }

    const { agreement, completion, proved } = proven;

    if (
      item.organization_id !== agreement.organizationId ||
      !sameAddress(item.owner_address, proved.address) ||
      item.agreement_object_id !== agreement.objectId ||
      item.agreement_action_id !== completion.actionId ||
      item.agreement_final_sha256 !== completion.finalSha256
    ) {
      throw held(
        "mismatch",
        "This item is not bound to the agreement as it proves now. Nothing was written; stop and investigate.",
      );
    }

    const proof = await proveItemChain(
      context,
      item,
      await confirmedWrites(database, itemId),
    );

    if (proof.state !== "verified") {
      throw held(
        proof.state === "mismatch" ? "mismatch" : "not_ready",
        proof.state === "mismatch"
          ? `Dual does not show this item exactly as recorded (${proof.problems.join("; ")}). Nothing was written.`
          : "Dual does not show this item's latest state right now. Nothing was written; check again in a moment.",
      );
    }

    return writeRevision(context, presence, proven, item, {
      dueOn: dueOn ?? item.due_on,
      status: rescheduling ? "open" : "closed",
      title: item.title,
      transition: input.transition,
    });
  });
}

/** Check now: reads a change already sent back from Dual. Sends nothing. */
export async function checkContractItem(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  itemId: string,
): Promise<ItemSettlement> {
  return withContractLock(context, envelopeId, async () => {
    await requireOwnItem(context.database, presence.workspace.id, envelopeId, itemId);
    return settle(context, itemId);
  });
}
