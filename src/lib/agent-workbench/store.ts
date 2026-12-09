import { createHash } from "node:crypto";
import {
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  evaluateWorkPlan,
  validateWorkFacts,
  validateWorkPlan,
  type WorkPlan,
  type WorkFact,
} from "./model.ts";

type Owner = { id: string; walletId: string; organizationId: string };
type WorkResult = ReturnType<typeof evaluateWorkPlan>;
type Revision = {
  version: number;
  updatedAt: string;
  status: WorkResult["status"];
};
type StoredRow = {
  id: string;
  version: number;
  plan: WorkPlan;
  facts: WorkFact[];
  result: WorkResult;
  updatedAt: Date;
  versions: Revision[];
};

const scope = (owner: Owner) => [
  owner.id,
  owner.walletId,
  owner.organizationId,
];
const unavailable = () =>
  new TenantError("not_found", "This saved work is unavailable.", 404);
const owned =
  "c.workspace_id = $1 and c.owner_wallet_id = $2 and c.organization_id = $3";

export async function listWorkCases(database: DbExecutor, owner: Owner) {
  const { rows } = await database.query(
    `select c.id, r.version, r.plan->>'name' as name, r.plan->>'question' as question,
            r.result->>'status' as status, r.created_at as "updatedAt"
       from agent_work_cases c
       join lateral (select version, plan, result, created_at from agent_work_case_revisions
                      where workspace_id = c.workspace_id and case_id = c.id
                      order by version desc limit 1) r on true
      where ${owned}
      order by r.created_at desc, c.id`,
    scope(owner),
  );
  return rows;
}

export async function readWorkCase(
  database: DbExecutor,
  owner: Owner,
  id: string,
  version?: number,
) {
  const { rows } = await database.query<StoredRow>(
    `select c.id, r.version, r.plan, r.facts, r.result, r.created_at as "updatedAt",
            (select jsonb_agg(jsonb_build_object('version', v.version, 'updatedAt', v.created_at,
                       'status', v.result->>'status') order by v.version desc)
              from agent_work_case_revisions v where v.workspace_id = c.workspace_id and v.case_id = c.id) as versions
       from agent_work_cases c join agent_work_case_revisions r
         on r.workspace_id = c.workspace_id and r.case_id = c.id
      where ${owned} and c.id = $4 and ($5::int is null or r.version = $5)
      order by r.version desc limit 1`,
    [...scope(owner), id, version ?? null],
  );
  if (!rows[0]) throw unavailable();
  return { ...rows[0], updatedAt: rows[0].updatedAt.toISOString() };
}

type Save = {
  caseId: string;
  requestId: string;
  expectedVersion: number;
  plan: unknown;
  facts: unknown;
};

export async function saveWorkCase(
  database: DbPool,
  owner: Owner,
  input: Save,
) {
  const plan = validateWorkPlan(input.plan);
  const facts = validateWorkFacts(input.facts, plan);
  const result = evaluateWorkPlan(plan, facts);
  const { caseId, requestId, expectedVersion } = input;
  const fingerprint = createHash("sha256")
    .update(canonicalJson({ caseId, expectedVersion, plan, facts }))
    .digest("hex");

  return withTransaction(async (tx) => {
    // Serialize the rare owner save, including first use of a fresh case or request ID.
    const locked = await tx.query(
      `select id from dual_workspaces where id = $1 and wallet_id = $2
      and organization_id = $3 and status = 'active' for no key update`,
      scope(owner),
    );
    if (!locked.rowCount) throw unavailable();
    const prior = (
      await tx.query(
        `select case_id, version, request_fingerprint from agent_work_case_revisions
      where workspace_id = $1 and request_id = $2`,
        [owner.id, requestId],
      )
    ).rows[0];
    if (prior) {
      if (prior.request_fingerprint !== fingerprint)
        throw new TenantError(
          "conflict",
          "This save was already used for another change.",
          409,
        );
      return readWorkCase(tx, owner, caseId, prior.version);
    }
    if (expectedVersion === 0) {
      await tx.query(
        `insert into agent_work_cases (workspace_id, owner_wallet_id, organization_id, id)
        values ($1,$2,$3,$4) on conflict do nothing`,
        [...scope(owner), caseId],
      );
    }
    const current = (
      await tx.query(
        `select coalesce(max(r.version), 0) as version from agent_work_cases c
      left join agent_work_case_revisions r on c.workspace_id = r.workspace_id and c.id = r.case_id
      where ${owned} and c.id = $4 group by c.id`,
        [...scope(owner), caseId],
      )
    ).rows[0];
    if (!current) throw unavailable();
    if (current.version !== expectedVersion)
      throw new TenantError(
        "conflict",
        "A newer version has been saved. Reopen it before saving more changes.",
        409,
      );
    const version = expectedVersion + 1;
    await tx.query(
      `insert into agent_work_case_revisions
      (workspace_id, case_id, version, request_id, request_fingerprint, plan, facts, result)
      values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        owner.id,
        caseId,
        version,
        requestId,
        fingerprint,
        JSON.stringify(plan),
        JSON.stringify(facts),
        JSON.stringify(result),
      ],
    );
    return readWorkCase(tx, owner, caseId, version);
  }, database);
}
