import { randomBytes } from "node:crypto";
import { queryOne, sessionPoolFor, type DbExecutor } from "../db/connection.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  mismatch,
  templateName,
  type NormalizedPilotInput,
  type Receipt,
} from "./native.ts";

export type JournalRow = {
  workspace_id: string;
  run_id: string;
  catalogue_job_id: string;
  organization_id: string;
  owner_address: string;
  input: NormalizedPilotInput;
  template_name: string;
  template_dispatched: boolean;
  template_id: string | null;
  nonce: number | null;
  action_id: string | null;
  receipt: Receipt | null;
};
/** Session lock uses the direct pool, never a transaction-pool session. Writes
 * below are separate committed statements, not rolled back after a lost HTTP response. */
export async function withPilotLock<T>(
  context: TenantContext,
  owner: string,
  run: (db: DbExecutor) => Promise<T>,
): Promise<T> {
  const db = await sessionPoolFor(context.database).connect();
  const key = `signudoc:agent-pilot-owner:${owner.toLowerCase()}`;
  let acquired = false,
    reusable = false;
  try {
    const lock = await queryOne<{ ok: boolean }>(
      db,
      "select pg_try_advisory_lock(hashtextextended($1,45)) as ok",
      [key],
    );
    acquired = lock?.ok === true;
    reusable = lock?.ok === false;
    if (!acquired)
      throw new TenantError(
        "mismatch",
        "Another pilot record is being checked for this owner. Try again shortly.",
        409,
      );
    return await run(db);
  } finally {
    if (acquired) {
      try {
        reusable =
          (
            await queryOne<{ ok: boolean }>(
              db,
              "select pg_advisory_unlock(hashtextextended($1,45)) as ok",
              [key],
            )
          )?.ok === true;
      } catch {
        /* Drop connection; no uncertain lock returned to the pool. */
      }
    }
    db.release(!reusable);
  }
}

/** Persist the secret preimage before a private workflow can reserve or send
 * any native intent. Concurrent calls can only reuse the first value. */
export async function reservePrivateWorkflowSalt(
  context: TenantContext,
  workspaceId: string,
  jobId: string,
  db: DbExecutor = context.database,
): Promise<string> {
  const inserted = await queryOne<{ salt: Buffer }>(
    db,
    `insert into public.signudoc_private_workflow_receipt_salts
      (workspace_id,job_id,salt,created_at)
      values ($1,$2,$3,$4)
      on conflict (workspace_id,job_id) do nothing
      returning salt`,
    [workspaceId, jobId, randomBytes(32), context.now()],
  );
  const row =
    inserted ??
    (await queryOne<{ salt: Buffer }>(
      db,
      `select salt from public.signudoc_private_workflow_receipt_salts
        where workspace_id=$1 and job_id=$2`,
      [workspaceId, jobId],
    ));
  if (!row || !Buffer.isBuffer(row.salt) || row.salt.length !== 32)
    return mismatch("The private receipt preimage could not be reconciled.");
  return row.salt.toString("hex");
}

/** Persist the opaque receipt nonce before a commerce acceptance is prepared.
 * This key is deliberately separate from workflow salts: non-workflow jobs use
 * string run IDs and must not depend on the workflow job foreign key. */
export async function reservePrivatePilotSalt(
  context: TenantContext,
  workspaceId: string,
  runId: string,
  jobId: string,
): Promise<string> {
  const inserted = await queryOne<{ salt: Buffer }>(
    context.database,
    `insert into public.signudoc_private_agent_pilot_receipt_salts
      (workspace_id,run_id,catalogue_job_id,salt,created_at)
      values ($1,$2,$3,$4,$5)
      on conflict (workspace_id,run_id,catalogue_job_id) do nothing
      returning salt`,
    [workspaceId, runId, jobId, randomBytes(32), context.now()],
  );
  const row =
    inserted ??
    (await queryOne<{ salt: Buffer }>(
      context.database,
      `select salt from public.signudoc_private_agent_pilot_receipt_salts
        where workspace_id=$1 and run_id=$2 and catalogue_job_id=$3`,
      [workspaceId, runId, jobId],
    ));
  if (!row || !Buffer.isBuffer(row.salt) || row.salt.length !== 32)
    return mismatch("The private pilot receipt nonce could not be reconciled.");
  return row.salt.toString("hex");
}
export async function reserve(
  db: DbExecutor,
  binding: { workspaceId: string; organizationId: string; owner: string },
  input: Readonly<NormalizedPilotInput>,
  now: number,
): Promise<JournalRow> {
  const row = await queryOne<JournalRow>(
    db,
    `insert into public.dual_agent_pilot_jobs
    (workspace_id,run_id,catalogue_job_id,organization_id,owner_address,input,template_name,created_at,updated_at)
    values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$8)
    on conflict (workspace_id,run_id,catalogue_job_id) do update set updated_at=dual_agent_pilot_jobs.updated_at
    where dual_agent_pilot_jobs.input=excluded.input and dual_agent_pilot_jobs.organization_id=excluded.organization_id
      and dual_agent_pilot_jobs.owner_address=excluded.owner_address and dual_agent_pilot_jobs.template_name=excluded.template_name
    returning *`,
    [
      binding.workspaceId,
      input.runId,
      input.jobId,
      binding.organizationId,
      binding.owner.toLowerCase(),
      canonicalJson(input),
      templateName(input),
      now,
    ],
  );
  if (!row)
    return mismatch(
      "this run already has different acceptance or workspace ownership. Nothing was submitted.",
    );
  return row;
}
export async function save(
  db: DbExecutor,
  row: JournalRow,
  now: number,
): Promise<void> {
  const saved = await queryOne<{ workspace_id: string }>(
    db,
    `update public.dual_agent_pilot_jobs set
    template_dispatched=$4,template_id=$5,nonce=$6,action_id=$7,receipt=$8::jsonb,updated_at=$9
    where workspace_id=$1 and run_id=$2 and catalogue_job_id=$3
      and input=$10::jsonb and owner_address=$11 and organization_id=$12 returning workspace_id`,
    [
      row.workspace_id,
      row.run_id,
      row.catalogue_job_id,
      row.template_dispatched,
      row.template_id,
      row.nonce,
      row.action_id,
      row.receipt ? canonicalJson(row.receipt) : null,
      now,
      canonicalJson(row.input),
      row.owner_address,
      row.organization_id,
    ],
  );
  if (!saved)
    mismatch("durable acceptance binding changed; no write can continue.");
}
export async function retireAttempt(
  db: DbExecutor,
  row: JournalRow,
  reason: string,
  now: number,
): Promise<void> {
  await db.query(
    `update public.dual_agent_pilot_jobs set attempts=attempts || $4::jsonb
    where workspace_id=$1 and run_id=$2 and catalogue_job_id=$3`,
    [
      row.workspace_id,
      row.run_id,
      row.catalogue_job_id,
      canonicalJson([
        { nonce: row.nonce, actionId: row.action_id, reason, at: now },
      ]),
    ],
  );
  row.nonce = null;
  row.action_id = null;
  await save(db, row, now);
}
