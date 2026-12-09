import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  outcomeError,
  proveSender,
  sessionCredential,
  withSession,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { readNativeTemplateMatches } from "../dual-tenant/native-template-lookup.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  parseActionLogs,
  parseCreatedId,
  parseExecuted,
  parseTemplate,
  type ActionLogRead,
} from "../dual-tenant/contract.ts";
import {
  prepareExplicit,
  readActionLog,
  readObjectHistory,
  readPublicObject,
  readPublicTemplate,
  type PublicRead,
} from "../dual-tenant/ledger.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import {
  actionMatches,
  mismatch,
  normalizeInput,
  snapshot,
  templateDefinition,
  validateTemplate,
  verifyReceipt,
  isPrivatePilotInput,
  privatePilotNativeInput,
  privatePilotProof,
  type PilotInput,
  type PilotJobId,
  type LegacyPilotInput,
  type PrivatePilotProof,
  type PublicReader,
  type Receipt,
} from "./native.ts";
import {
  reserve,
  reservePrivatePilotSalt,
  retireAttempt,
  save,
  withPilotLock,
  type JournalRow,
} from "./journal.ts";

const pending = (message: string): never => {
  throw new TenantError("dual_uncertain", message, 503);
};
async function unwrap<T>(read: Promise<PublicRead<T>>): Promise<T> {
  const result = await read;
  if (result.state !== "ok")
    return pending(
      `Pilot readback is pending: ${result.reason}. Retry checks the same record.`,
    );
  return result.data;
}
/** Uses only unauthenticated allowlisted Sandbox reads. */
export function createPublicReader(context: TenantContext): PublicReader {
  return {
    object: (id) => unwrap(readPublicObject(context, id)),
    template: (id) => unwrap(readPublicTemplate(context, id)),
    history: (id) => unwrap(readObjectHistory(context, id, 2)),
    action: async (id) => {
      const entries = await unwrap(readActionLog(context, id));
      if (entries.length !== 1 || entries[0]?.id !== id)
        return pending("Dual has not exposed exactly this pilot action yet.");
      return entries[0];
    },
  };
}
async function privateTemplate(
  context: TenantContext,
  presence: SenderPresence,
  row: JournalRow,
  minted: number,
) {
  const result = await withSession(
    context,
    presence,
    "readTemplate",
    { params: { templateId: row.template_id! } },
    { read: true },
  );
  if (result.kind !== "ok")
    throw outcomeError(result, "the pilot template readback");
  const template = parseTemplate(result.json);
  if (template.id !== row.template_id)
    mismatch("Dual returned a different workspace template.");
  validateTemplate(row.input, row.owner_address, template, true, minted);
}
/** A missing log never means safe to resubmit. Only a completed DIFFERENT
 * action occupying the exact owner nonce proves this submission cannot run. */
export async function recoverAction(
  context: TenantContext,
  row: JournalRow,
): Promise<
  { state: "found"; action: ActionLogRead } | { state: "not_applied" }
> {
  const result = await callTenantDual(
    "publicActionLogs",
    {
      credential: { kind: "none" },
      query: { account: row.owner_address, limit: "25", order: "desc" },
    },
    context.transport,
  );
  if (result.kind !== "ok")
    throw outcomeError(result, "pilot action reconciliation");
  const atNonce = parseActionLogs(result.json).filter(
    (action) =>
      sameAddress(action.account, row.owner_address) &&
      action.nonce === row.nonce,
  );
  if (atNonce.length !== 1)
    return pending(
      "The original pilot submission is not uniquely visible yet. No replacement was submitted.",
    );
  const action = atNonce[0]!;
  if (
    actionMatches(
      row.input,
      row.owner_address,
      row.template_id!,
      row.nonce!,
      action,
    )
  )
    return { state: "found", action };
  const another =
    (action.name !== null && action.name !== "mint") ||
    (action.dataHash !== null &&
      !sameHash(action.dataHash, tenantDataHash(snapshot(row.input)))) ||
    (action.params.templateId !== null &&
      action.params.templateId !== row.template_id);
  if (another && action.status === "completed") return { state: "not_applied" };
  return pending(
    "Dual has not proved the original pilot submission applied or cannot apply. Nothing was resubmitted.",
  );
}

/** Owner-only gateway for an ALREADY validated acceptance. The HTTP route must
 * supply the immutable server-side acceptance, never browser-selected digests.
 * One template + one mint; no Stripe operation, delegated key, or guest action. */
export async function recordAccepted(
  context: TenantContext,
  presence: SenderPresence,
  raw: PilotInput,
  writeGuard?: <T>(run: (db: DbExecutor) => Promise<T>) => Promise<T>,
  { preserveSubmittedMint = false }: { preserveSubmittedMint?: boolean } = {},
): Promise<Receipt> {
  const input = normalizeInput(raw);
  const owner = await proveSender(context, presence);
  return withPilotLock(context, owner.address, async (db) => {
    const authorized = writeGuard ?? ((run) => run(db));
    const row = await authorized((writer) =>
      reserve(
        writer,
        {
          workspaceId: presence.workspace.id,
          organizationId: owner.organizationId,
          owner: owner.address,
        },
        input,
        context.now(),
      ),
    );
    const reader = createPublicReader(context);
    if (row.receipt) {
      await privateTemplate(context, presence, row, 1);
      return verifyReceipt(row.input, owner.address, row.receipt, reader);
    }
    if (!row.template_id) {
      const lookup = await readNativeTemplateMatches(
        context,
        presence,
        row.template_name,
      );
      if (!lookup.matches) return pending(lookup.detail);
      if (lookup.matches.length > 1)
        mismatch("multiple templates match this immutable acceptance.");
      if (lookup.matches.length === 1) {
        if (!row.template_dispatched)
          mismatch(
            "a template already exists without this journal's dispatch. It cannot be adopted.",
          );
        row.template_id = lookup.matches[0]!.id;
      } else {
        if (row.template_dispatched)
          return pending(
            "The original template creation is still uncertain. Refresh checks it by exact name; it never creates a replacement.",
          );
        const created = await guardedDispatch(
          async (writer) => {
            row.template_dispatched = true;
            await save(writer, row, context.now());
          },
          () =>
            withSession(
              context,
              presence,
              "createTemplate",
              { body: templateDefinition(input) },
              { read: false },
            ),
          async () => {
            row.template_dispatched = false;
            await save(db, row, context.now());
          },
        );
        if (created.kind !== "ok") {
          // Only an explicit refusal proves no template was created.
          if (
            created.kind === "unauthenticated" ||
            created.kind === "rate_limited" ||
            created.kind === "refused"
          ) {
            row.template_dispatched = false;
            await save(db, row, context.now());
          }
          throw outcomeError(created, "creating the pilot template");
        }
        row.template_id = parseCreatedId(created.json, "pilot template");
      }
      await save(db, row, context.now());
    }
    if (row.nonce !== null && !row.action_id) {
      const recovered = await recoverAction(context, row);
      if (recovered.state === "found") {
        row.action_id = recovered.action.id;
        await save(db, row, context.now());
      } else if (preserveSubmittedMint) {
        return mismatch(
          "a different completed action occupied the original mint nonce.",
        );
      } else
        await retireAttempt(
          db,
          row,
          "another completed owner action occupied the nonce",
          context.now(),
        );
    }
    if (row.nonce === null) {
      await privateTemplate(context, presence, row, 0);
      const prepared = await prepareExplicit(
        context,
        sessionCredential(presence),
        {
          mint: {
            template_id: row.template_id!,
            num: 1,
            data: { custom: snapshot(input) },
          },
        },
        owner.address,
      );
      const executed = await guardedDispatch(
        async (writer) => {
          row.nonce = prepared.nonce;
          await save(writer, row, context.now());
        },
        () =>
          callTenantDual(
            "executeAction",
            { credential: sessionCredential(presence), body: prepared },
            context.transport,
          ),
        () =>
          retireAttempt(
            db,
            row,
            "write authority unavailable before execution",
            context.now(),
          ),
      );
      if (executed.kind !== "ok") {
        if (
          executed.kind === "unauthenticated" ||
          executed.kind === "rate_limited" ||
          executed.kind === "refused"
        )
          await retireAttempt(
            db,
            row,
            `explicit ${executed.kind} before execution`,
            context.now(),
          );
        throw outcomeError(executed, "recording pilot acceptance");
      }
      row.action_id = parseExecuted(executed.json).actionId;
      await save(db, row, context.now());
    }
    return finishMint(context, presence, db, row);

    async function guardedDispatch<T>(
      claim: (writer: DbExecutor) => Promise<void>,
      send: () => Promise<T>,
      abandon: () => Promise<void>,
    ) {
      // Commit the dispatch claim before the call. Recheck the authority and
      // hold it through the send. Only a known unsent claim can be abandoned.
      await authorized(claim);
      let started = false;
      try {
        return await authorized(() => {
          started = true;
          return send();
        });
      } catch (error) {
        if (!started) await abandon();
        throw error;
      }
    }
  });
}

async function finishMint(
  context: TenantContext,
  presence: SenderPresence,
  db: DbExecutor,
  row: JournalRow,
): Promise<Receipt> {
  if (!row.template_id || !row.action_id || row.nonce === null)
    return pending("Pilot action reconciliation is still pending.");
  const reader = createPublicReader(context);
  const action = await reader.action(row.action_id);
  if (action.status !== "completed")
    return pending(
      "The original pilot action is not completed yet. No second action was sent.",
    );
  const affected = action.affected[0];
  if (!affected?.id || !affected.nextStateHash || !affected.stateChangeId)
    return pending(
      "The original pilot action has no complete object receipt yet.",
    );
  const receipt: Receipt = {
    objectId: affected.id,
    templateId: row.template_id,
    actionId: row.action_id,
    stateHash: affected.nextStateHash,
    changeId: affected.stateChangeId,
    nonce: row.nonce,
  };
  await privateTemplate(context, presence, row, 1);
  await verifyReceipt(row.input, row.owner_address, receipt, reader);
  row.receipt = receipt;
  await save(db, row, context.now());
  return receipt;
}

/** Reconcile an existing workflow mint. This path has no Dual writes. */
export async function reconcileWorkflowMint(
  context: TenantContext,
  presence: SenderPresence,
  runId: string,
): Promise<boolean> {
  const { workspace } = presence;
  const owner = workspace.walletAddress?.toLowerCase();
  if (!owner) return mismatch("workspace ownership changed.");
  return withPilotLock(context, owner, async (db) => {
    const row = await queryOne<JournalRow>(
      db,
      `select * from public.dual_agent_pilot_jobs
        where workspace_id=$1 and run_id=$2 and catalogue_job_id='workflow-review'`,
      [workspace.id, runId],
    );
    if (!row || row.nonce === null) return false;
    if (
      row.organization_id !== workspace.organizationId ||
      row.owner_address !== owner ||
      !row.template_dispatched ||
      !row.template_id
    )
      return mismatch(
        "the submitted workflow mint no longer matches its journal.",
      );
    if (row.receipt) return true;
    if (!row.action_id) {
      const recovered = await recoverAction(context, row);
      if (recovered.state === "not_applied")
        return mismatch(
          "a different completed action occupied the original mint nonce.",
        );
      row.action_id = recovered.action.id;
      await save(db, row, context.now());
    }
    await finishMint(context, presence, db, row);
    return true;
  });
}

export type PrivateAcceptanceResult = {
  native: Receipt;
  /** Present only for new fingerprint receipts; never expose it publicly. */
  privateProof?: PrivatePilotProof;
};

/**
 * Default writer for commerce/non-workflow acceptances. Existing legacy rows
 * continue their original input and receipt shape, including rows that were
 * dispatched before this default changed. New rows use one salted public fact.
 */
export async function recordPrivateAccepted(
  context: TenantContext,
  presence: SenderPresence,
  acceptance: LegacyPilotInput,
): Promise<PrivateAcceptanceResult> {
  const normalized = normalizeInput(acceptance);
  if (isPrivatePilotInput(normalized) || normalized.jobId === "workflow-review")
    mismatch("private commerce receipt requires a non-workflow acceptance.");
  const owner = await proveSender(context, presence);
  const existing = await queryOne<JournalRow>(
    context.database,
    `select * from public.dual_agent_pilot_jobs
      where workspace_id=$1 and run_id=$2 and catalogue_job_id=$3`,
    [presence.workspace.id, normalized.runId, normalized.jobId],
  );
  if (existing &&
    (existing.organization_id !== owner.organizationId ||
      !sameAddress(existing.owner_address, owner.address)))
    mismatch("workspace ownership changed.");
  // A legacy/in-flight row must keep its old immutable public commitment.
  if (existing && !isPrivatePilotInput(existing.input))
    return { native: await recordAccepted(context, presence, normalized) };

  const salt = await reservePrivatePilotSalt(
    context,
    presence.workspace.id,
    normalized.runId,
    normalized.jobId,
  );
  const input = privatePilotNativeInput(normalized, owner.address, salt);
  const native = await recordAccepted(context, presence, input);
  return {
    native,
    privateProof: privatePilotProof(normalized, owner.address, salt, native),
  };
}

/** Read-only projection, rechecked against Dual before it is usable as a payment gate. */
export async function readAcceptedReceipt(
  context: TenantContext,
  presence: SenderPresence,
  runId: string,
  jobId: PilotJobId = "catalogue-100",
): Promise<Receipt | null> {
  const owner = await proveSender(context, presence);
  const row = await queryOne<JournalRow>(
    context.database,
    "select * from public.dual_agent_pilot_jobs where workspace_id=$1 and run_id=$2 and catalogue_job_id=$3",
    [presence.workspace.id, runId, jobId],
  );
  if (!row?.receipt) return null;
  if (
    row.organization_id !== owner.organizationId ||
    !sameAddress(row.owner_address, owner.address)
  )
    mismatch("workspace ownership changed.");
  await privateTemplate(context, presence, row, 1);
  return verifyReceipt(
    row.input,
    owner.address,
    row.receipt,
    createPublicReader(context),
  );
}
