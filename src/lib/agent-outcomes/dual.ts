import { z } from "zod";
import {
  identityRead,
  outcomeError,
  sessionCredential,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseCreatedId,
  parseExecuted,
  parseOwnedOrganization,
  parseProvedAccount,
  parseTemplate,
  parseTenantRole,
  type ActionLogRead,
  type TenantTemplateRead,
} from "../dual-tenant/contract.ts";
import {
  prepareExplicit,
  readActionLog,
  readObjectHistory,
  readPublicObject,
  readPublicTemplate,
  type PublicRead,
} from "../dual-tenant/ledger.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import {
  ACTION_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  TenantError,
} from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  sha256Hex,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

export const OUTCOME_ACTIONS = [
  "booking_request",
  "purchase_request",
  "publishing_review",
  "maintenance_ticket",
  "custom_request",
] as const;
export type OutcomeAction = (typeof OUTCOME_ACTIONS)[number];

const uuid = z.uuid().transform((id) => id.toLowerCase());
const dualId = z.string().regex(DUAL_ID_PATTERN);
const actionId = z.string().regex(ACTION_ID_PATTERN);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const identitySchema = z.strictObject({
  workspaceId: z.union([z.string().regex(/^ws_[0-9a-f]{24}$/), uuid]),
  organizationId: dualId,
  address: z.string().regex(DUAL_ADDRESS_PATTERN).toLowerCase(),
});
export type OutcomeIdentity = z.infer<typeof identitySchema>;

const expectationSchema = z.strictObject({
  approvalId: uuid,
  revision: z.number().int().positive(),
  deliverableSha256: sha256,
  action: z.enum(OUTCOME_ACTIONS),
  issuer: identitySchema,
  destination: identitySchema,
});
const approvalSchema = expectationSchema
  .extend({
    approvedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
    salt: sha256,
  })
  .refine(({ approvedAt, expiresAt }) => expiresAt > approvedAt);
export type OutcomeApproval = z.infer<typeof approvalSchema>;
export type OutcomeApprovalExpectation = z.infer<typeof expectationSchema>;

const receiptSchema = z.strictObject({
  objectId: dualId,
  templateId: dualId,
  actionId,
  changeId: z.string().regex(/^(?:[0-9a-f]{24}|[0-9]{1,16})$/),
  stateHash: z.string().regex(/^(?:0x)?[0-9a-f]{64}$/i),
  nonce: z.number().int().nonnegative(),
});
export type OutcomeNativeReceipt = z.infer<typeof receiptSchema>;

const progressSchema = z
  .strictObject({
    templateClaimed: z.boolean(),
    templateId: dualId.nullable(),
    nonce: z.number().int().nonnegative().nullable(),
    actionId: actionId.nullable(),
    receipt: receiptSchema.nullable(),
  })
  .refine(
    (progress) =>
      (progress.nonce === null || progress.templateId !== null) &&
      (progress.actionId === null || progress.nonce !== null) &&
      (progress.receipt === null ||
        (progress.receipt.templateId === progress.templateId &&
          progress.receipt.actionId === progress.actionId &&
          progress.receipt.nonce === progress.nonce)),
  );
export type OutcomePublicationProgress = z.infer<typeof progressSchema>;

const FORMAT = "signudoc.outcome-approval.v1";
const MINT = [{ name: "mint", access: { type: "private" } }];
const SUPPLY = 1000;
const EMPTY_CUSTOM = { fingerprint: "" };
const METADATA = { name: "Receipt" };
const same = (left: unknown, right: unknown) =>
  canonicalJson(left) === canonicalJson(right);
const commitment = (value: unknown) => sha256Hex(canonicalJson(value));

const mismatch = (detail: string) => new TenantError("mismatch", detail, 409);
const pending = (detail: string) =>
  new TenantError("dual_uncertain", detail, 503);

/** The original, already identified Dual action is still settling. */
export class OutcomeApprovalPending extends TenantError {
  readonly reason = "outcome_approval_pending";
  constructor() {
    super(
      "dual_uncertain",
      "Dual is still settling the original approval. Check the same handoff for confirmation.",
      503,
    );
  }
}

const IN_PROGRESS_STATUSES = new Set([
  "pending",
  "queued",
  "processing",
  "submitted",
]);

export class OutcomeApprovalHeld extends TenantError {
  readonly nativeStatus: "failed" | "unrecognized";

  constructor(nativeStatus: "failed" | "unrecognized") {
    const detail =
      nativeStatus === "failed"
        ? "Dual reports that the original approval mint failed."
        : "Dual returned an unfamiliar status for the original approval mint.";
    super(
      "mismatch",
      `${detail} The approval is held. Review the saved action in Dual before continuing.`,
      409,
    );
    this.nativeStatus = nativeStatus;
  }
}

function requireCompletedMint(action: ActionLogRead) {
  if (action.status === "completed") return;
  if (IN_PROGRESS_STATUSES.has(action.status))
    throw new OutcomeApprovalPending();
  throw new OutcomeApprovalHeld(
    action.status === "failed" ? "failed" : "unrecognized",
  );
}

function validated<T>(schema: z.ZodType<T>, raw: unknown, message: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw mismatch(message);
  return result.data;
}

function requireSandbox(context: TenantContext) {
  if (
    workspaceNetwork(context.transport.bases) !== "sandbox" ||
    workspaceNetwork(context.workspace.transport.bases) !== "sandbox"
  ) {
    throw new TenantError(
      "forbidden",
      "Outcome approvals are available on Dual Sandbox.",
      403,
    );
  }
}

function checkWindow(approval: OutcomeApproval, now: number) {
  if (
    !Number.isSafeInteger(now) ||
    now < approval.approvedAt ||
    now >= approval.expiresAt
  ) {
    throw new TenantError(
      "not_ready",
      "This handoff approval is outside its authorised time window.",
      409,
    );
  }
}

/** An opaque, salted commitment. Keep the approval and salt in the private handoff. */
export function outcomeApprovalFingerprint(approval: OutcomeApproval): string {
  const exact = validated(
    approvalSchema,
    approval,
    "Invalid outcome approval.",
  );
  return commitment({
    format: FORMAT,
    network: "Dual Sandbox",
    approval: exact,
  });
}

function templateName(issuer: OutcomeIdentity) {
  const key = commitment({ format: FORMAT, network: "Dual Sandbox", issuer });
  return `receipt-${key.slice(0, 32)}`;
}

function templateDefinition(issuer: OutcomeIdentity) {
  return {
    name: templateName(issuer),
    actions: MINT,
    factory: { max_supply: SUPPLY },
    object: { custom: EMPTY_CUSTOM, metadata: METADATA },
    public_access: { custom: ["fingerprint"] },
  };
}

function checkTemplate(
  template: TenantTemplateRead,
  issuer: OutcomeIdentity,
  templateId: string,
  privateRead: boolean,
) {
  if (
    template.id !== templateId ||
    template.name !== templateName(issuer) ||
    template.maxSupply !== SUPPLY ||
    template.mintedCount === null ||
    template.mintedCount < 0 ||
    template.mintedCount > SUPPLY ||
    !same(template.rawActions, MINT) ||
    !same(template.custom, EMPTY_CUSTOM) ||
    !same(template.metadata, METADATA) ||
    (privateRead &&
      (!sameAddress(template.owner, issuer.address) ||
        !same(template.publicCustom, ["fingerprint"])))
  ) {
    throw mismatch(
      "The Dual approval template does not match the issuer and mint policy.",
    );
  }
}

/** Use the existing owner session to establish the pairing identity from Dual. */
export async function proveOutcomeOwner(
  context: TenantContext,
  presence: SenderPresence,
): Promise<OutcomeIdentity> {
  requireSandbox(context);
  const { workspace, session } = presence;
  const [accountJson, organizationJson] = await Promise.all([
    identityRead(
      context,
      presence,
      "readAccount",
      "the outcome workspace account",
    ),
    identityRead(
      context,
      presence,
      "readOrganization",
      "the outcome workspace organization",
    ),
  ]);
  const account = parseProvedAccount(accountJson);
  const organization = parseOwnedOrganization(organizationJson);
  if (
    session.row.role !== "owner" ||
    session.row.stage !== "active" ||
    session.row.workspaceId !== workspace.id ||
    session.row.walletId !== workspace.walletId ||
    workspace.status !== "active" ||
    account.id !== workspace.walletId ||
    !sameAddress(account.address, workspace.walletAddress) ||
    !account.emailVerified ||
    account.disabled ||
    organization.id !== workspace.organizationId ||
    organization.ownerId !== account.id
  ) {
    throw new TenantError(
      "identity_unproved",
      "Dual could not confirm ownership of this outcome workspace.",
      403,
    );
  }
  return validated(
    identitySchema,
    {
      workspaceId: workspace.id,
      organizationId: organization.id,
      address: account.address,
    },
    "The Dual outcome workspace identity is invalid.",
  );
}

function checkMint(
  action: ActionLogRead,
  receipt: OutcomeNativeReceipt,
  owner: string,
  fingerprint: string,
) {
  const affected = action.affected[0];
  if (
    action.id !== receipt.actionId ||
    action.status !== "completed" ||
    action.name !== "mint" ||
    !sameAddress(action.account, owner) ||
    action.nonce !== receipt.nonce ||
    action.params.templateId !== receipt.templateId ||
    action.params.num !== 1 ||
    action.params.id !== null ||
    action.params.to !== null ||
    !sameHash(action.dataHash, tenantDataHash({ fingerprint })) ||
    action.affected.length !== 1 ||
    affected?.id !== receipt.objectId ||
    affected.templateId !== receipt.templateId ||
    affected.stateChangeId !== receipt.changeId ||
    !sameHash(affected.nextStateHash, receipt.stateHash)
  ) {
    throw mismatch("The Dual mint does not match this outcome approval.");
  }
}

function differentMintInput(
  action: ActionLogRead,
  templateId: string,
  fingerprint: string,
) {
  return (
    (action.name !== null && action.name !== "mint") ||
    (action.params.templateId !== null &&
      action.params.templateId !== templateId) ||
    (action.dataHash !== null &&
      !sameHash(action.dataHash, tenantDataHash({ fingerprint })))
  );
}

function provesOtherCompletedAction(
  action: ActionLogRead,
  templateId: string,
  fingerprint: string,
) {
  const { name, dataHash, params } = action;
  return (
    action.status === "completed" &&
    ((name !== null && /^[a-z][a-z0-9_]*$/.test(name) && name !== "mint") ||
      (params.templateId !== null &&
        DUAL_ID_PATTERN.test(params.templateId) &&
        params.templateId !== templateId) ||
      (dataHash !== null &&
        /^(?:0x)?[0-9a-f]{64}$/i.test(dataHash) &&
        !sameHash(dataHash, tenantDataHash({ fingerprint }))))
  );
}

/** An indexing action may omit fields. Every field Dual states must agree. */
function checkObservedMint(
  action: ActionLogRead,
  owner: string,
  templateId: string,
  nonce: number,
  fingerprint: string,
) {
  if (
    (action.account !== null && !sameAddress(action.account, owner)) ||
    (action.nonce !== null && action.nonce !== nonce) ||
    differentMintInput(action, templateId, fingerprint) ||
    (action.params.num !== null && action.params.num !== 1) ||
    action.params.id !== null ||
    action.params.to !== null ||
    action.affected.length > 1 ||
    action.affected.some(
      (object) =>
        object.templateId !== null && object.templateId !== templateId,
    )
  ) {
    throw mismatch(
      "The Dual action differs from the saved approval mint. Review the saved action in Dual before continuing.",
    );
  }
}

function unwrap<T>(read: PublicRead<T>): T {
  if (read.state !== "ok")
    throw pending(
      "Dual has not returned all of the original approval's readback yet.",
    );
  return read.data;
}

function exactAction(actions: ActionLogRead[], id: string): ActionLogRead {
  if (!actions.length)
    throw pending("Dual has not exposed the original approval action yet.");
  if (actions.length !== 1 || actions[0]!.id !== id)
    throw mismatch("Dual returned a different approval action.");
  return actions[0]!;
}

async function readExactReceipt(
  context: TenantContext,
  issuer: OutcomeIdentity,
  fingerprint: string,
  receipt: OutcomeNativeReceipt,
  observedAction?: ActionLogRead,
) {
  const [objectRead, templateRead, historyRead, action] = await Promise.all([
    readPublicObject(context, receipt.objectId),
    readPublicTemplate(context, receipt.templateId),
    readObjectHistory(context, receipt.objectId, 2),
    observedAction ??
      readActionLog(context, receipt.actionId)
        .then(unwrap)
        .then((actions) => exactAction(actions, receipt.actionId)),
  ]);
  const object = unwrap(objectRead);
  const template = unwrap(templateRead);
  const history = unwrap(historyRead);
  const change = history.changes[0];
  checkTemplate(template, issuer, receipt.templateId, false);
  checkMint(action, receipt, issuer.address, fingerprint);
  if (template.mintedCount === 0)
    throw pending(
      "The original Dual mint has not appeared in the template supply yet.",
    );
  if (
    object.id !== receipt.objectId ||
    object.templateId !== receipt.templateId ||
    !sameAddress(object.owner, issuer.address) ||
    object.nonce !== 1 ||
    !sameHash(object.stateHash, receipt.stateHash) ||
    !same(object.metadata, METADATA) ||
    !same(object.custom, { fingerprint }) ||
    history.more ||
    history.changes.length !== 1 ||
    change?.id !== receipt.changeId ||
    change.objectId !== receipt.objectId ||
    change.actionId !== receipt.actionId ||
    change.actionName !== "mint" ||
    !sameAddress(change.currentOwner, issuer.address) ||
    change.prevNonce !== 0 ||
    change.nextNonce !== 1 ||
    !sameHash(change.nextStateHash, receipt.stateHash) ||
    !(
      change.prevStateHash === null ||
      /^(?:0x)?0{64}$/i.test(change.prevStateHash)
    )
  ) {
    throw mismatch(
      "The Dual object and its history do not match this outcome approval.",
    );
  }
  return receipt;
}

/** The receiver supplies identity pins, expected scope and the digest of the bytes it received. */
export async function verifyOutcomeApproval(
  context: TenantContext,
  approval: OutcomeApproval,
  receipt: OutcomeNativeReceipt,
  expected: OutcomeApprovalExpectation,
  now: () => number,
): Promise<OutcomeNativeReceipt> {
  requireSandbox(context);
  const exact = validated(
    approvalSchema,
    approval,
    "Invalid outcome approval.",
  );
  const binding = validated(
    expectationSchema,
    expected,
    "Invalid expected outcome scope.",
  );
  const native = validated(
    receiptSchema,
    receipt,
    "Invalid Dual approval receipt.",
  );
  const { approvedAt, expiresAt, salt, ...content } = exact;
  if (!same(content, binding))
    throw mismatch(
      "The outcome approval is for a different handoff or deliverable.",
    );
  checkWindow({ ...content, approvedAt, expiresAt, salt }, now());
  const verified = await readExactReceipt(
    context,
    exact.issuer,
    outcomeApprovalFingerprint(exact),
    native,
  );
  checkWindow(exact, now());
  return verified;
}

async function readIssuerTemplate(
  context: TenantContext,
  presence: SenderPresence,
  templateId: string,
) {
  const read = await withSession(
    context,
    presence,
    "readTemplate",
    { params: { templateId } },
    { read: true },
  );
  if (read.kind !== "ok")
    throw outcomeError(read, "reading the outcome approval template");
  return parseTemplate(read.json);
}

async function recoverAction(
  context: TenantContext,
  issuer: OutcomeIdentity,
  templateId: string,
  nonce: number,
  fingerprint: string,
) {
  const result = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: { account: issuer.address, limit: "25", order: "desc" },
    },
    context.transport,
  );
  if (result.kind !== "ok")
    throw outcomeError(result, "checking the original approval action number");
  const actions = parseActionLogs(result.json).filter(
    (action) =>
      sameAddress(action.account, issuer.address) && action.nonce === nonce,
  );
  if (actions.length !== 1)
    throw pending(
      "The original approval action number is still awaiting exact Dual readback.",
    );
  const action = actions[0]!;
  // Only a different completed action proves that the original never took this number.
  if (provesOtherCompletedAction(action, templateId, fingerprint)) return null;
  checkObservedMint(action, issuer.address, templateId, nonce, fingerprint);
  if (!action.name || !action.params.templateId || !action.dataHash) {
    if (!IN_PROGRESS_STATUSES.has(action.status)) requireCompletedMint(action);
    throw pending(
      "Dual has not yet disclosed the original action's exact scope.",
    );
  }
  return action;
}

/** Caller serialises by issuer wallet and commits each checkpoint before it resolves.
 * Template fields are shared across that issuer. Nonce, action and receipt belong to this approval. */
export async function publishOutcomeApproval(
  context: TenantContext,
  presence: SenderPresence,
  approval: OutcomeApproval,
  progress: OutcomePublicationProgress,
  save: (next: OutcomePublicationProgress) => Promise<void>,
  authorize?: () => Promise<void>,
): Promise<OutcomeNativeReceipt> {
  requireSandbox(context);
  const exact = validated(
    approvalSchema,
    approval,
    "Invalid outcome approval.",
  );
  let state = validated(
    progressSchema,
    progress,
    "Invalid outcome approval publication checkpoint.",
  );
  const issuer = await proveOutcomeOwner(context, presence);
  if (!same(issuer, exact.issuer))
    throw mismatch(
      "The signed-in workspace does not own this outcome approval.",
    );
  const fingerprint = outcomeApprovalFingerprint(exact);
  if (state.receipt)
    return readExactReceipt(context, issuer, fingerprint, state.receipt);

  async function checkpoint(change: Partial<OutcomePublicationProgress>) {
    state = { ...state, ...change };
    await save(state);
  }
  async function permitWrite(resource: "templates" | "ebus.actions") {
    const role = parseTenantRole(
      await identityRead(
        context,
        presence,
        "readMyRole",
        "authority to publish outcome approvals",
      ),
    );
    if (!role.can(resource, "create")) {
      throw new TenantError(
        "forbidden",
        "Your Dual role cannot publish this outcome approval.",
        403,
      );
    }
    await authorize?.();
    checkWindow(exact, context.now());
  }
  async function verifyWindowAfterClaim(
    release: Partial<OutcomePublicationProgress>,
  ) {
    try {
      checkWindow(exact, context.now());
    } catch (error) {
      await checkpoint(release);
      throw error;
    }
  }

  let templateId = state.templateId;
  if (!templateId) {
    const found = await readNativeTemplateMatches(
      context,
      presence,
      templateName(issuer),
    );
    if (!found.matches)
      throw pending(
        "Dual has not confirmed the issuer's approval template inventory.",
      );
    const [template] = found.matches;
    if (template) {
      checkTemplate(template, issuer, template.id, true);
      templateId = template.id;
    } else {
      if (state.templateClaimed)
        throw pending(
          "The original approval template creation is still awaiting Dual readback.",
        );
      await permitWrite("templates");
      await checkpoint({ templateClaimed: true });
      await verifyWindowAfterClaim({ templateClaimed: false });
      const created = await withSession(
        context,
        presence,
        "createTemplate",
        { body: templateDefinition(issuer) },
        { read: false },
      );
      if (created.kind !== "ok") {
        if (
          created.kind === "unauthenticated" ||
          created.kind === "rate_limited" ||
          created.kind === "refused"
        ) {
          await checkpoint({ templateClaimed: false });
        }
        throw outcomeError(created, "creating the outcome approval template");
      }
      templateId = parseCreatedId(created.json, "an outcome approval template");
    }
    await checkpoint({ templateId });
  }

  let recovered: ActionLogRead | null = null;
  if (state.nonce !== null && !state.actionId) {
    recovered = await recoverAction(
      context,
      issuer,
      templateId,
      state.nonce,
      fingerprint,
    );
    if (recovered) await checkpoint({ actionId: recovered.id });
    else await checkpoint({ nonce: null });
  }

  if (state.nonce === null) {
    checkWindow(exact, context.now());
    const template = await readIssuerTemplate(context, presence, templateId);
    checkTemplate(template, issuer, templateId, true);
    if (template.mintedCount === SUPPLY)
      throw mismatch("The issuer's Dual approval template is at capacity.");
    const prepared = await prepareExplicit(
      context,
      sessionCredential(presence),
      {
        mint: {
          template_id: templateId,
          num: 1,
          data: { custom: { fingerprint } },
        },
      },
      issuer.address,
    );
    await permitWrite("ebus.actions");
    await checkpoint({ nonce: prepared.nonce });
    await verifyWindowAfterClaim({ nonce: null });
    const executed = await callTenantDual(
      "executeAction",
      { credential: sessionCredential(presence), body: prepared },
      context.transport,
    );
    if (executed.kind !== "ok") {
      // A nonce refusal needs the same readback as a lost response. Other
      // explicit refusals allow a new preparation under the same approval.
      if (
        executed.kind === "unauthenticated" ||
        executed.kind === "rate_limited" ||
        executed.kind === "unavailable" ||
        (executed.kind === "refused" && executed.reason !== "action_number")
      ) {
        await checkpoint({ nonce: null });
      }
      throw outcomeError(executed, "publishing the outcome approval mint");
    }
    await checkpoint({ actionId: parseExecuted(executed.json).actionId });
  }

  const { actionId: id, nonce } = state;
  if (!id || nonce === null)
    throw pending(
      "The original approval action still needs confirmation from Dual.",
    );
  const action =
    recovered ?? exactAction(unwrap(await readActionLog(context, id)), id);
  checkObservedMint(action, issuer.address, templateId, nonce, fingerprint);
  requireCompletedMint(action);
  const affected = action.affected[0];
  if (!affected?.stateChangeId || !affected.nextStateHash)
    throw pending(
      "Dual has not exposed the outcome approval's state change yet.",
    );
  const receipt = validated(
    receiptSchema,
    {
      objectId: affected.id,
      actionId: action.id,
      templateId,
      changeId: affected.stateChangeId,
      stateHash: affected.nextStateHash,
      nonce,
    },
    "Dual returned an invalid outcome approval receipt.",
  );
  await readExactReceipt(context, issuer, fingerprint, receipt, action);
  await checkpoint({ receipt });
  return receipt;
}
