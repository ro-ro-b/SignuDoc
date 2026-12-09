import {
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  analyzeOutcome,
  parseOutcomeInput,
  type OutcomeAnalysis,
  type OutcomeInput,
} from "./analysis.ts";
import type { DeskConfirmation } from "./contracts.ts";

export type OutcomeOwner = {
  id: string;
  walletId: string;
  organizationId: string;
  organizationName: string;
};
const fail = () =>
  new TenantError("not_found", "This outcome is unavailable.", 404);
export const conflict = (message: string) =>
  new TenantError("conflict", message, 409);
const scope = (o: OutcomeOwner) => [o.id, o.walletId, o.organizationId];
const owned = "c.workspace_id=$1 and c.wallet_id=$2 and c.organization_id=$3";
export type OutcomeRecord = {
  id: string;
  version: number;
  input: OutcomeInput;
  analysis: OutcomeAnalysis;
  handoff: DeskConfirmation | null;
  approvalStarted: boolean;
  permissionId: string | null;
  updatedAt: Date;
  versions: number[];
};
export async function listOutcomes(db: DbExecutor, o: OutcomeOwner) {
  const { rows } = await db.query(
    `select c.id,r.version,r.input->>'goal' as goal,r.created_at as "updatedAt"
    from agent_outcome_cases c join lateral(select version,input,created_at from agent_outcome_versions
      where case_id=c.id order by version desc limit 1) r on true where ${owned}
    order by r.created_at desc`,
    scope(o),
  );
  return rows;
}
export async function readOutcome(
  db: DbExecutor,
  o: OutcomeOwner,
  id: string,
  version?: number,
): Promise<OutcomeRecord> {
  const row = await queryOne<OutcomeRecord>(
    db,
    `select c.id,r.version,r.input,r.analysis,r.created_at as "updatedAt",a.confirmation as handoff,
    a.id is not null as "approvalStarted",a.permission_id as "permissionId",
    array(select v.version from agent_outcome_versions v where v.case_id=c.id order by v.version desc) versions
    from agent_outcome_cases c join agent_outcome_versions r on c.id=r.case_id left join agent_outcome_approvals a on a.case_id=c.id and a.version=r.version
    where ${owned} and c.id=$4 and ($5::int is null or r.version=$5) order by r.version desc limit 1`,
    [...scope(o), id, version ?? null],
  );
  if (!row) throw fail();
  return row;
}
export async function lockActiveOwner(db: DbExecutor, o: OutcomeOwner) {
  if (
    !(
      await db.query(
        `select id from dual_workspaces where id=$1 and wallet_id=$2 and organization_id=$3 and status='active' for no key update`,
        scope(o),
      )
    ).rowCount
  )
    throw fail();
}
export async function saveOutcome(
  pool: DbPool,
  owner: OutcomeOwner,
  cmd: {
    caseId: string;
    requestId: string;
    expectedVersion: number;
    input: unknown;
  },
) {
  const input = parseOutcomeInput(cmd.input);
  return withTransaction(async (db) => {
    await lockActiveOwner(db, owner);
    if (cmd.expectedVersion === 0)
      await db.query(
        "insert into agent_outcome_cases(id,workspace_id,wallet_id,organization_id) values($4,$1,$2,$3) on conflict do nothing",
        [...scope(owner), cmd.caseId],
      );
    const c = await db.query(
      `select c.id from agent_outcome_cases c where ${owned} and c.id=$4 for update`,
      [...scope(owner), cmd.caseId],
    );
    if (!c.rowCount) throw fail();
    const retry = await queryOne<{ version: number; input: OutcomeInput }>(
      db,
      "select version,input from agent_outcome_versions where case_id=$1 and request_id=$2",
      [cmd.caseId, cmd.requestId],
    );
    if (retry) {
      if (
        retry.version !== cmd.expectedVersion + 1 ||
        canonicalJson(retry.input) !== canonicalJson(input)
      )
        throw conflict("This save was already used for a different revision.");
      return readOutcome(db, owner, cmd.caseId, retry.version);
    }
    const last = await queryOne<{ version: number; analysis: OutcomeAnalysis }>(
      db,
      "select version,analysis from agent_outcome_versions where case_id=$1 order by version desc limit 1",
      [cmd.caseId],
    );
    if ((last?.version ?? 0) !== cmd.expectedVersion)
      throw conflict("Reopen the latest version before saving.");
    const analysis = analyzeOutcome(input, last?.analysis);
    const version = cmd.expectedVersion + 1;
    await db.query(
      "insert into agent_outcome_versions(case_id,version,request_id,input,analysis) values($1,$2,$3,$4,$5)",
      [
        cmd.caseId,
        version,
        cmd.requestId,
        JSON.stringify(input),
        JSON.stringify(analysis),
      ],
    );
    return readOutcome(db, owner, cmd.caseId, version);
  }, pool);
}
