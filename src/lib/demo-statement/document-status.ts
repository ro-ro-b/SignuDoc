import { z } from "zod";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  outcomeError,
  proveSender,
  sessionCredential,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { parseActionLogs } from "../dual-tenant/contract.ts";
import { prepareExplicit } from "../dual-tenant/ledger.ts";
import { DUAL_ID_PATTERN, TenantError } from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  sha256Hex,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  readDocumentHead,
  updateCustom,
  type DocumentHead,
  type DocumentStatusTarget,
} from "./document-status-native.ts";
import { withIssuerLock } from "./journal.ts";
import { issuanceWriteDefinitelyNotApplied } from "./native.ts";
import { DOCUMENT_REFERENCE } from "./policy.ts";
import {
  documentRegistration,
  isDocumentSandbox,
  proveDocumentDomainAuthority,
} from "./service.ts";

const baseInput = z.strictObject({
  requestId: z.uuidv4(),
  reference: z.string().regex(DOCUMENT_REFERENCE),
});
const inputSchema = z.discriminatedUnion("action", [
  baseInput.extend({ action: z.literal("withdraw") }),
  baseInput.extend({
    action: z.literal("replace"),
    replacementReference: z.string().regex(DOCUMENT_REFERENCE),
  }),
]);

type ChangeInput = z.infer<typeof inputSchema>;
type StatusChange = {
  request_id: string;
  workspace_id: string;
  reference: string;
  replacement_reference: string | null;
  action: ChangeInput["action"];
  action_nonce: number | null;
  action_id: string | null;
  not_applied: boolean;
};

function commitmentTarget(target: DocumentStatusTarget) {
  return {
    reference: target.reference,
    objectId: target.anchor.objectId,
    issuanceActionId: target.anchor.actionId,
    documentFingerprint: target.fingerprint,
  };
}

function statusCommitment(
  target: DocumentStatusTarget,
  replacement: DocumentStatusTarget | null,
) {
  return {
    schema: "signudoc-document-status-v1" as const,
    ...commitmentTarget(target),
    status: replacement ? ("replaced" as const) : ("withdrawn" as const),
    replacement: replacement && commitmentTarget(replacement),
  };
}

export type PublicDocumentStatus =
  | { status: "current" }
  | { status: "unavailable"; reason?: "legacy" }
  | {
      status: "replaced" | "withdrawn";
      effectiveAt: string;
      replacementReference?: string;
      dualReferences: {
        objectId: string;
        actionId: string;
        templateId: string;
        statusFingerprint: string;
      };
      commitment: ReturnType<typeof statusCommitment>;
    };

const unavailable = { status: "unavailable" } as const;
const current = { status: "current" } as const;
const statusTable = "public.signudoc_document_status_changes";

function readTarget(db: DbExecutor, reference: string, workspaceId?: string) {
  return queryOne<DocumentStatusTarget>(
    db,
    `select workspace_id, reference, publishing_wallet, proof->>'issuer' as issuer,
            fingerprint, public_receipt_id, status_tracking, mint_nonce, anchor
       from public.signudoc_demo_statements
      where reference=$1 and ($2::text is null or workspace_id=$2)
        and document_type is not null and anchor is not null`,
    [reference, workspaceId ?? null],
  );
}

function readChangeByReference(db: DbExecutor, reference: string) {
  return queryOne<StatusChange>(
    db,
    `select * from ${statusTable} where reference=$1 and not not_applied`,
    [reference],
  );
}

function readChangeByRequest(
  db: DbExecutor,
  workspaceId: string,
  requestId: string,
) {
  return queryOne<StatusChange>(
    db,
    `select * from ${statusTable} where workspace_id=$1 and request_id=$2`,
    [workspaceId, requestId],
  );
}

function sameIssuer(target: DocumentStatusTarget, other: DocumentStatusTarget) {
  return (
    target.workspace_id === other.workspace_id &&
    target.issuer === other.issuer &&
    sameAddress(target.publishing_wallet, other.publishing_wallet)
  );
}

function validReplacement(
  target: DocumentStatusTarget,
  replacement: DocumentStatusTarget,
) {
  return (
    sameIssuer(target, replacement) &&
    target.reference !== replacement.reference &&
    target.anchor.objectId !== replacement.anchor.objectId &&
    target.anchor.actionId !== replacement.anchor.actionId
  );
}

async function resolveStatus(
  context: TenantContext,
  db: DbExecutor,
  target: DocumentStatusTarget,
  change?: StatusChange,
  verifiedHead?: DocumentHead,
): Promise<PublicDocumentStatus> {
  if (!target.status_tracking) return { ...unavailable, reason: "legacy" };
  const [head, intent] = await Promise.all([
    verifiedHead ?? readDocumentHead(context, target),
    change ?? readChangeByReference(db, target.reference),
  ]);
  if (!head) return unavailable;
  if (head.state === "minted") {
    return intent?.action_nonce != null ? unavailable : current;
  }
  if (
    !intent ||
    intent.workspace_id !== target.workspace_id ||
    intent.action_nonce !== head.actionNonce ||
    (intent.action_id !== null && intent.action_id !== head.actionId)
  )
    return unavailable;

  const replacement = intent.replacement_reference
    ? await readTarget(db, intent.replacement_reference, target.workspace_id)
    : null;
  if (
    (intent.action === "replace" &&
      (!replacement ||
        !validReplacement(target, replacement) ||
        !(await readDocumentHead(context, replacement)))) ||
    (intent.action === "withdraw" && intent.replacement_reference !== null)
  )
    return unavailable;

  const commitment = statusCommitment(target, replacement);
  if (sha256Hex(canonicalJson(commitment)) !== head.statusFingerprint)
    return unavailable;
  return {
    status: commitment.status,
    effectiveAt: head.effectiveAt,
    ...(replacement && { replacementReference: replacement.reference }),
    dualReferences: {
      objectId: target.anchor.objectId,
      templateId: target.anchor.templateId,
      actionId: head.actionId,
      statusFingerprint: head.statusFingerprint,
    },
    commitment,
  };
}

export async function lookupDocumentStatus(
  context: TenantContext,
  reference: string,
): Promise<PublicDocumentStatus | null> {
  if (!isDocumentSandbox(context) || !DOCUMENT_REFERENCE.test(reference))
    return null;
  const target = await readTarget(context.database, reference);
  return target && resolveStatus(context, context.database, target);
}

function notFound(): never {
  throw new TenantError(
    "not_found",
    "This issued document could not be found.",
    404,
  );
}

function conflict(message: string): never {
  throw new TenantError("mismatch", message, 409);
}

export async function readWorkspaceDocumentStatus(
  context: TenantContext,
  presence: SenderPresence,
  reference: string,
) {
  const workspaceId = presence.workspace.id;
  if (!isDocumentSandbox(context) || !DOCUMENT_REFERENCE.test(reference))
    return notFound();
  const target = await readTarget(context.database, reference, workspaceId);
  if (
    !target ||
    !sameAddress(target.publishing_wallet, presence.workspace.walletAddress)
  )
    return notFound();
  return {
    reference,
    documentStatus: await resolveStatus(context, context.database, target),
  };
}

function pending(reference: string) {
  return { reference, status: "pending" as const, documentStatus: unavailable };
}

async function saveAttempt(
  db: DbExecutor,
  change: StatusChange,
  next: { nonce: number | null; actionId?: string; notApplied?: boolean },
) {
  const result = await db.query(
    `update ${statusTable} set action_nonce=$3, action_id=$4, not_applied=$5
      where workspace_id=$1 and request_id=$2 and action_nonce is not distinct from $6
        and action_id is null and not not_applied`,
    [
      change.workspace_id,
      change.request_id,
      next.nonce,
      next.actionId ?? null,
      next.notApplied ?? false,
      change.action_nonce,
    ],
  );
  if (result.rowCount !== 1) {
    throw new TenantError(
      "dual_uncertain",
      "Check this status request again for the exact Dual result.",
      503,
    );
  }
}

async function differentActionUsedNonce(
  context: TenantContext,
  target: DocumentStatusTarget,
  nonce: number,
  statusFingerprint: string,
) {
  const response = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: { account: target.publishing_wallet, limit: "25", order: "desc" },
    },
    context.transport,
  );
  if (response.kind !== "ok") return false;
  const matches = parseActionLogs(response.json).filter(
    (action) =>
      sameAddress(action.account, target.publishing_wallet) &&
      action.nonce === nonce,
  );
  const [action] = matches;
  return (
    matches.length === 1 &&
    action.status === "completed" &&
    DUAL_ID_PATTERN.test(action.id) &&
    !!action.dataHash &&
    (action.name === "mint" || action.name === "update") &&
    action.affected.length === 1 &&
    DUAL_ID_PATTERN.test(action.affected[0]!.id) &&
    !action.affected.some(
      (affected) => affected.id === target.anchor.objectId,
    ) &&
    (action.name !== "update" ||
      action.params.id !== target.anchor.objectId ||
      !sameHash(
        action.dataHash,
        tenantDataHash(updateCustom(target.fingerprint, statusFingerprint)),
      ))
  );
}

async function changeUnderLock(
  context: TenantContext,
  presence: SenderPresence,
  db: DbExecutor,
  owner: string,
  input: ChangeInput,
) {
  const { reference, requestId, action } = input;
  const workspaceId = presence.workspace.id;
  const replacementReference =
    input.action === "replace" ? input.replacementReference : null;
  const [target, prior] = await Promise.all([
    readTarget(db, reference, workspaceId),
    readChangeByRequest(db, workspaceId, requestId),
  ]);
  if (!target || !sameAddress(target.publishing_wallet, owner))
    return notFound();
  if (!target.status_tracking)
    return conflict(
      "Status tracking is unavailable for a document issued before lifecycle tracking.",
    );
  if (
    prior &&
    (prior.reference !== reference ||
      prior.action !== action ||
      prior.replacement_reference !== replacementReference)
  )
    return conflict(
      "This request ID already belongs to a different status change.",
    );
  if (prior?.not_applied)
    return conflict(
      "Dual declined this request. Start a new status request to try again.",
    );

  const existing = prior ?? (await readChangeByReference(db, reference));
  if (existing && existing.request_id !== requestId) {
    return conflict("A status change was already requested for this document.");
  }
  const replacement = replacementReference
    ? await readTarget(db, replacementReference, workspaceId)
    : null;
  if (
    replacementReference &&
    (!replacement || !validReplacement(target, replacement))
  ) {
    return conflict(
      "Choose a different issued document from this workspace as the replacement.",
    );
  }
  const fingerprint = sha256Hex(
    canonicalJson(statusCommitment(target, replacement)),
  );
  if (prior?.action_nonce != null) {
    const head = await readDocumentHead(context, target);
    if (head?.state === "updated")
      return settleStatus(context, db, target, prior, head);
    if (
      head?.state === "minted" &&
      !prior.action_id &&
      (await differentActionUsedNonce(
        context,
        target,
        prior.action_nonce,
        fingerprint,
      ))
    ) {
      await saveAttempt(db, prior, { nonce: null });
    }
    // Recheck the original head on a subsequent request before preparing again.
    return pending(reference);
  }

  const registration = documentRegistration(context, presence);
  if (
    !registration ||
    !sameAddress(registration.wallet, owner) ||
    registration.name !== target.issuer
  ) {
    throw new TenantError(
      "forbidden",
      "An active issuer registration is required to change this document’s status.",
      403,
    );
  }
  await proveDocumentDomainAuthority(registration, context.now());
  const credential = sessionCredential(presence);
  const prepared = await prepareExplicit(
    context,
    credential,
    {
      update: {
        id: target.anchor.objectId,
        data: { custom: updateCustom(target.fingerprint, fingerprint) },
      },
    },
    owner,
  );
  // Pin the account action number before the final checks. A concurrent
  // write by this wallet after preparation has to consume that number first.
  const [sourceHead, replacementHead, replacementChange] = await Promise.all([
    readDocumentHead(context, target),
    replacement && readDocumentHead(context, replacement),
    replacement && readChangeByReference(db, replacement.reference),
  ]);
  if (!sourceHead) return pending(reference);
  if (sourceHead.state !== "minted") {
    return conflict("This document already has a recorded status change.");
  }
  if (
    replacement &&
    (replacementHead?.state !== "minted" || replacementChange)
  ) {
    return conflict(
      "The replacement must be a confirmed current document with no pending status change.",
    );
  }
  if (!hasTenantWorkTime(context, 20_000)) return pending(reference);

  // Commit the exact intent and nonce before the sole possible dispatch.
  const change: StatusChange = {
    workspace_id: workspaceId,
    request_id: requestId,
    reference,
    replacement_reference: replacementReference,
    action,
    action_nonce: prepared.nonce,
    action_id: null,
    not_applied: false,
  };
  if (prior) {
    await saveAttempt(db, prior, { nonce: prepared.nonce });
  } else {
    const claim = await db.query(
      `insert into ${statusTable} (workspace_id, request_id, reference, replacement_reference, action, action_nonce)
       values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [
        workspaceId,
        requestId,
        reference,
        replacementReference,
        action,
        prepared.nonce,
      ],
    );
    if (claim.rowCount !== 1) return pending(reference);
  }
  const response = await callTenantDual(
    "executeAction",
    { credential, body: prepared },
    context.transport,
  );
  if (response.kind !== "ok") {
    if (issuanceWriteDefinitelyNotApplied(response)) {
      const notApplied =
        response.kind === "refused" || response.kind === "unauthenticated";
      await saveAttempt(db, change, { nonce: null, notApplied });
      if (notApplied)
        throw outcomeError(response, "recording the document status");
    }
    return pending(reference);
  }
  return settleStatus(context, db, target, change);
}

async function settleStatus(
  context: TenantContext,
  db: DbExecutor,
  target: DocumentStatusTarget,
  change: StatusChange,
  verifiedHead?: DocumentHead,
) {
  const documentStatus = await resolveStatus(
    context,
    db,
    target,
    change,
    verifiedHead,
  );
  if (
    documentStatus.status !== "replaced" &&
    documentStatus.status !== "withdrawn"
  ) {
    return pending(target.reference);
  }
  if (change.action_id === null) {
    await saveAttempt(db, change, {
      nonce: change.action_nonce,
      actionId: documentStatus.dualReferences.actionId,
    });
  }
  return {
    reference: target.reference,
    status: "completed" as const,
    documentStatus,
  };
}

export async function changeDocumentStatus(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
) {
  if (!isDocumentSandbox(context)) return notFound();
  const input = inputSchema.safeParse(body);
  if (!input.success) {
    throw new TenantError(
      "invalid_request",
      "Provide a valid request ID and document reference, plus the replacement reference when replacing.",
      400,
    );
  }
  const issuer = await proveSender(context, presence);

  try {
    return (
      (await withIssuerLock(context.database, issuer.address, (db) =>
        changeUnderLock(context, presence, db, issuer.address, input.data),
      )) ?? pending(input.data.reference)
    );
  } catch (error) {
    if (error instanceof TenantError && error.code === "dual_uncertain") {
      return pending(input.data.reference);
    }
    throw error;
  }
}
