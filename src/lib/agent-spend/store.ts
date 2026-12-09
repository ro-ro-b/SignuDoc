import { randomUUID } from "node:crypto";
import type { DbExecutor, DbPool } from "../db/connection.ts";
import { withTransaction } from "../db/connection.ts";

export class SpendError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const mandateSql = `select id::text as id,workspace_id as "workspaceId",buyer_public_key as "buyerPublicKey",limit_minor as "limitMinor",committed_minor as "committedMinor",currency,status,created_at as "createdAt",revoked_at as "revokedAt" from signudoc_agent_spend_mandates`;
const commitmentSql = `select id::text as id,authority_id::text as "authorityId",job_id::text as "jobId",offer_hash as "offerHash",buyer_public_key as "buyerPublicKey",amount_minor as "amountMinor",currency,idempotency_key as "idempotencyKey",state,committed_at as "committedAt",delivery_acceptance_hash as "deliveryAcceptanceHash",test_settled_at as "testSettledAt" from signudoc_agent_spend_commitments`;
export type SpendMandate = {
  id: string;
  workspaceId: string;
  buyerPublicKey: string;
  limitMinor: number;
  committedMinor: number;
  currency: string;
  status: "active" | "revoked";
  createdAt: string;
  revokedAt: string | null;
};
export type SpendCommitment = {
  id: string;
  authorityId: string;
  jobId: string;
  offerHash: string;
  buyerPublicKey: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  state: "committed" | "test_settled";
  committedAt: string;
  deliveryAcceptanceHash: string | null;
  testSettledAt: string | null;
};
type MandateDbRow = Omit<SpendMandate, "createdAt" | "revokedAt"> & {
  createdAt: Date;
  revokedAt: Date | null;
};
type CommitmentDbRow = Omit<
  SpendCommitment,
  "committedAt" | "testSettledAt"
> & {
  committedAt: Date;
  testSettledAt: Date | null;
};
const mandate = (r: MandateDbRow): SpendMandate => ({
  ...r,
  limitMinor: Number(r.limitMinor),
  committedMinor: Number(r.committedMinor),
  createdAt: new Date(r.createdAt).toISOString(),
  revokedAt: r.revokedAt ? new Date(r.revokedAt).toISOString() : null,
});
const commitment = (r: CommitmentDbRow): SpendCommitment => ({
  ...r,
  amountMinor: Number(r.amountMinor),
  committedAt: new Date(r.committedAt).toISOString(),
  testSettledAt: r.testSettledAt
    ? new Date(r.testSettledAt).toISOString()
    : null,
});
const invalid = (v: string) => {
  if (!v) throw new SpendError(400, "Missing spending authority value.");
};
export async function createSpendMandate(
  db: DbPool,
  input: {
    workspaceId: string;
    buyerPublicKey: string;
    limitMinor: number;
    currency: string;
  },
) {
  if (
    !Number.isSafeInteger(input.limitMinor) ||
    input.limitMinor < 1 ||
    !/^[A-Z]{3}$/.test(input.currency)
  )
    throw new SpendError(
      400,
      "Provide a positive minor-unit limit and ISO currency.",
    );
  invalid(input.buyerPublicKey);
  return withTransaction(async (tx) => {
    const out = await tx.query<MandateDbRow>(
      `insert into signudoc_agent_spend_mandates(id,workspace_id,buyer_public_key,limit_minor,currency) values($1,$2,$3,$4,$5) returning ${mandateSql.slice(7, mandateSql.indexOf(" from "))}`,
      [
        randomUUID(),
        input.workspaceId,
        input.buyerPublicKey,
        input.limitMinor,
        input.currency,
      ],
    );
    return mandate(out.rows[0]);
  }, db);
}
export async function readSpendMandate(db: DbExecutor, id: string) {
  const out = await db.query<MandateDbRow>(mandateSql + " where id=$1", [id]);
  return out.rows[0] ? mandate(out.rows[0]) : null;
}
export async function revokeSpendMandate(
  db: DbPool,
  input: { workspaceId: string; authorityId: string },
) {
  return withTransaction(async (tx) => {
    const found = await tx.query<MandateDbRow>(
      mandateSql + " where id=$1 and workspace_id=$2 for update",
      [input.authorityId, input.workspaceId],
    );
    if (!found.rows[0])
      throw new SpendError(
        404,
        "Spending authority not found in this workspace.",
      );
    if (found.rows[0].status === "revoked") return mandate(found.rows[0]);
    const out = await tx.query<MandateDbRow>(
      `update signudoc_agent_spend_mandates set status='revoked',revoked_at=now() where id=$1 returning ${mandateSql.slice(7, mandateSql.indexOf(" from "))}`,
      [input.authorityId],
    );
    return mandate(out.rows[0]);
  }, db);
}
/** Must be called in the same transaction as durable buyer signed-offer acceptance. */
export async function commitAcceptedOffer(
  db: DbExecutor,
  input: {
    spendingAuthorityId: string;
    jobId: string;
    offerHash: string;
    buyerPublicKey: string;
    amountMinor: number;
    currency: string;
    idempotencyKey: string;
  },
) {
  invalid(input.spendingAuthorityId);
  invalid(input.jobId);
  invalid(input.offerHash);
  invalid(input.buyerPublicKey);
  invalid(input.idempotencyKey);
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor < 1)
    throw new SpendError(400, "Invalid commitment amount.");
  const old = await db.query<CommitmentDbRow>(
    commitmentSql +
      " where authority_id=$1 and (job_id=$2 or offer_hash=$3 or idempotency_key=$4) for update",
    [
      input.spendingAuthorityId,
      input.jobId,
      input.offerHash,
      input.idempotencyKey,
    ],
  );
  if (old.rows[0]) {
    const c = commitment(old.rows[0]);
    if (
      c.jobId === input.jobId &&
      c.offerHash === input.offerHash &&
      c.buyerPublicKey === input.buyerPublicKey &&
      c.amountMinor === input.amountMinor &&
      c.currency === input.currency &&
      c.idempotencyKey === input.idempotencyKey
    )
      return c;
    throw new SpendError(
      409,
      "This accepted offer already has a different commitment.",
    );
  }
  const found = await db.query<MandateDbRow>(
    mandateSql + " where id=$1 for update",
    [input.spendingAuthorityId],
  );
  const m = found.rows[0];
  if (
    !m ||
    m.status !== "active" ||
    m.buyerPublicKey !== input.buyerPublicKey ||
    m.currency !== input.currency
  )
    throw new SpendError(
      409,
      "No active matching owner spending authority permits this offer.",
    );
  if (Number(m.committedMinor) + input.amountMinor > Number(m.limitMinor))
    throw new SpendError(
      409,
      "The accepted offer exceeds the owner-set spending limit.",
    );
  const out = await db.query<CommitmentDbRow>(
    `insert into signudoc_agent_spend_commitments(id,authority_id,job_id,offer_hash,buyer_public_key,amount_minor,currency,idempotency_key) values($1,$2,$3,$4,$5,$6,$7,$8) returning ${commitmentSql.slice(7, commitmentSql.indexOf(" from "))}`,
    [
      randomUUID(),
      input.spendingAuthorityId,
      input.jobId,
      input.offerHash,
      input.buyerPublicKey,
      input.amountMinor,
      input.currency,
      input.idempotencyKey,
    ],
  );
  await db.query(
    "update signudoc_agent_spend_mandates set committed_minor=committed_minor+$2 where id=$1",
    [input.spendingAuthorityId, input.amountMinor],
  );
  return commitment(out.rows[0]);
}
/** Test ledger gate only: caller must establish later exact-current delivery acceptance before this call. */
export async function beginGatedTestSettlement(
  db: DbPool,
  input: {
    spendingAuthorityId: string;
    jobId: string;
    offerHash: string;
    deliveryAcceptanceHash: string;
    idempotencyKey: string;
  },
) {
  invalid(input.deliveryAcceptanceHash);
  return withTransaction(async (tx) => {
    const found = await tx.query<CommitmentDbRow>(
      commitmentSql +
        " where authority_id=$1 and job_id=$2 and offer_hash=$3 for update",
      [input.spendingAuthorityId, input.jobId, input.offerHash],
    );
    if (!found.rows[0])
      throw new SpendError(
        409,
        "No committed accepted offer is available for settlement.",
      );
    const c = commitment(found.rows[0]);
    if (c.idempotencyKey !== input.idempotencyKey)
      throw new SpendError(
        409,
        "Settlement idempotency key does not match commitment.",
      );
    if (c.state === "test_settled") {
      if (c.deliveryAcceptanceHash === input.deliveryAcceptanceHash) return c;
      throw new SpendError(
        409,
        "A different delivery acceptance cannot settle this commitment.",
      );
    }
    const out = await tx.query<CommitmentDbRow>(
      `update signudoc_agent_spend_commitments set state='test_settled',delivery_acceptance_hash=$2,test_settled_at=now() where id=$1 returning ${commitmentSql.slice(7, commitmentSql.indexOf(" from "))}`,
      [c.id, input.deliveryAcceptanceHash],
    );
    return commitment(out.rows[0]);
  }, db);
}
export async function spendCounts(db: DbExecutor, workspaceId: string) {
  const [m, c] = await Promise.all([
    db.query<MandateDbRow>(
      mandateSql + " where workspace_id=$1 order by created_at desc",
      [workspaceId],
    ),
    db.query<{ committed: number; testSettled: number }>(
      `select count(*) filter(where c.state='committed')::int as committed,count(*) filter(where c.state='test_settled')::int as "testSettled" from signudoc_agent_spend_commitments c join signudoc_agent_spend_mandates m on m.id=c.authority_id where m.workspace_id=$1`,
      [workspaceId],
    ),
  ]);
  return {
    mandates: m.rows.map(mandate),
    commitments: {
      committed: Number(c.rows[0]?.committed ?? 0),
      testSettled: Number(c.rows[0]?.testSettled ?? 0),
    },
  };
}
