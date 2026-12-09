import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Pool } from "pg";
import { withTransaction, type DbExecutor } from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  analyzeReviewBatch,
  applyRateRevision,
  previewRateRevision,
  validateRateRule,
  validateReviewBatch,
  type RateRule,
  type ReviewBatch,
} from "./analysis.ts";
import {
  pastReviewLimit,
  type ReviewOutcome,
  type ReviewOverview,
  type ReviewPreview,
  type ReviewSummary,
  type ReviewWatch,
  type ReviewWatchResult,
  type ReviewWatchStatus,
  type StandingReviewRule,
  type StoredReview,
} from "./contracts.ts";

type Owner = { id: string; walletId: string; organizationId: string };
type ReviewContext = {
  database: Pool;
  now: () => number;
  key: { key: Buffer };
};
type ReviewReference = { id: string; version: number };

type BatchRow = {
  id: string;
  ordinal: number;
  original_batch: ReviewBatch;
  created_at: Date;
};

type RevisionRow = {
  version: number;
  outcome: ReviewOutcome;
  effective_rates: RateRule[];
  correction: RateRule | null;
  restored_from_version: number | null;
  created_at: Date;
};

type PriorRow = BatchRow & Pick<RevisionRow, "version" | "effective_rates">;

const ownerKey = ({ id, walletId, organizationId }: Owner) =>
  [id, walletId, organizationId] as const;
const carrierKey = (carrier: string) => carrier.toLowerCase();
const ruleKey = ({ lane, chargeType, effectiveFrom }: RateRule) =>
  canonicalJson([lane.toLowerCase(), chargeType.toLowerCase(), effectiveFrom]);
const conflict = (message: string) => new TenantError("conflict", message, 409);
const missingReview = () =>
  new TenantError("not_found", "This review is unavailable.", 404);

async function lockOwner(database: DbExecutor, owner: Owner) {
  const fields = ownerKey(owner);
  await database.query(
    "select pg_advisory_xact_lock(hashtextextended($1, 0))",
    [canonicalJson(["agent-freight-reviews", fields])],
  );
  const result = await database.query(
    `select id from dual_workspaces
      where id = $1 and wallet_id = $2 and organization_id = $3 and status = 'active'
      for share`,
    [...fields],
  );
  return result.rowCount === 1;
}

async function forOwner<T>(
  database: Pool,
  owner: Owner,
  run: (transaction: DbExecutor) => Promise<T>,
) {
  return withTransaction(async (transaction) => {
    if (!(await lockOwner(transaction, owner))) {
      throw new TenantError("not_found", "This workspace is unavailable.", 404);
    }
    return run(transaction);
  }, database);
}

async function writeOnce<T extends object>(
  database: Pool,
  owner: Owner,
  requestId: string,
  command: object,
  run: (transaction: DbExecutor) => Promise<T>,
): Promise<T> {
  return forOwner(database, owner, async (transaction) => {
    const parameters = [...ownerKey(owner), requestId];
    const fingerprint = createHash("sha256")
      .update(canonicalJson(command))
      .digest("hex");
    const { rows } = await transaction.query<{
      fingerprint: string;
      result: T;
    }>(
      `select fingerprint, result from agent_review_requests
        where workspace_id = $1 and owner_wallet_id = $2 and organization_id = $3 and request_id = $4`,
      parameters,
    );
    const stored = rows[0];
    if (stored) {
      if (stored.fingerprint !== fingerprint) {
        throw conflict(
          "This request ID was already used for a different change.",
        );
      }
      return stored.result;
    }
    const result = await run(transaction);
    await transaction.query(
      `insert into agent_review_requests
        (workspace_id, owner_wallet_id, organization_id, request_id, fingerprint, result)
        values ($1, $2, $3, $4, $5, $6)`,
      [...parameters, fingerprint, result],
    );
    return result;
  });
}

function summarize(
  batch: BatchRow,
  revision: Pick<RevisionRow, "version" | "outcome">,
): ReviewSummary {
  return {
    id: batch.id,
    version: revision.version,
    label: batch.original_batch.label,
    carrier: batch.original_batch.carrier,
    createdAt: batch.created_at.toISOString(),
    shipmentCount: revision.outcome.shipmentCount,
    disputedShipmentCount: revision.outcome.disputedShipmentCount,
    disputeCents: revision.outcome.disputeCents,
    unratedCount: revision.outcome.unratedRows.length,
  };
}

async function reviewedBatch(database: DbExecutor, owner: Owner, id: string) {
  const { rows } = await database.query<BatchRow>(
    `select id, ordinal, original_batch, created_at from agent_review_batches
      where workspace_id = $1 and owner_wallet_id = $2 and organization_id = $3 and id = $4`,
    [...ownerKey(owner), id],
  );
  if (!rows[0]) throw missingReview();
  return rows[0];
}

async function recentEarlierBatches(
  database: DbExecutor,
  owner: Owner,
  carrier: string,
  batchId: string,
) {
  const { rows } = await database.query<PriorRow>(
    `select b.id, b.ordinal, b.original_batch, b.created_at, r.version, r.effective_rates
      from agent_review_batches b
      join lateral (
        select version, effective_rates from agent_review_revisions
          where batch_id = b.id order by version desc limit 1
      ) r on true
      where b.workspace_id = $1 and b.owner_wallet_id = $2 and b.organization_id = $3
        and b.carrier_key = $4 and b.ordinal < (select ordinal from agent_review_batches where id = $5)
      order by b.ordinal desc limit $6`,
    [...ownerKey(owner), carrierKey(carrier), batchId, pastReviewLimit + 1],
  );
  return rows;
}

async function latestSummaries(
  database: DbExecutor,
  owner: Owner,
  carrier?: string,
  afterOrdinal = 0,
) {
  const { rows } = await database.query<
    Omit<ReviewSummary, "createdAt"> & { ordinal: number; created_at: Date }
  >(
    `select b.id, b.ordinal, b.created_at, r.version,
        b.original_batch->>'label' as label, b.original_batch->>'carrier' as carrier,
        (r.outcome->>'shipmentCount')::integer as "shipmentCount",
        (r.outcome->>'disputedShipmentCount')::integer as "disputedShipmentCount",
        (r.outcome->>'disputeCents')::bigint as "disputeCents",
        jsonb_array_length(r.outcome->'unratedRows') as "unratedCount"
      from agent_review_batches b
      join lateral (
        select version, outcome from agent_review_revisions
          where batch_id = b.id order by version desc limit 1
      ) r on true
      where b.workspace_id = $1 and b.owner_wallet_id = $2 and b.organization_id = $3
        and ($4::text is null or b.carrier_key = $4) and b.ordinal > $5
      order by b.ordinal desc`,
    [...ownerKey(owner), carrier ? carrierKey(carrier) : null, afterOrdinal],
  );
  return rows.map(({ ordinal, created_at, ...summary }) => ({
    ordinal,
    summary: { ...summary, createdAt: created_at.toISOString() },
  }));
}

type RuleRow = {
  carrier: string;
  rate: RateRule;
  source_batch_id: string;
  source_version: number;
  created_at: Date;
  disabled_at: Date | null;
};

async function standingRules(
  database: DbExecutor,
  owner: Owner,
  carrier?: string,
) {
  const { rows } = await database.query<RuleRow>(
    `select carrier, rate, source_batch_id, source_version, created_at, disabled_at
      from (
        select distinct on (b.carrier_key, a.rate_key)
          b.original_batch->>'carrier' as carrier, r.correction as rate, b.id as source_batch_id,
          r.version as source_version, a.created_at, a.disabled_at, a.ordinal
        from agent_review_batches b
        join agent_review_rules a on a.source_batch_id = b.id
        join agent_review_revisions r on r.batch_id = b.id and r.version = a.source_version
        where b.workspace_id = $1 and b.owner_wallet_id = $2 and b.organization_id = $3
          and ($4::text is null or b.carrier_key = $4)
        order by b.carrier_key, a.rate_key, a.ordinal desc
      ) chosen order by ordinal`,
    [...ownerKey(owner), carrier ? carrierKey(carrier) : null],
  );
  return rows.map((row): StandingReviewRule => ({
    carrier: row.carrier,
    rate: row.rate,
    sourceBatchId: row.source_batch_id,
    sourceVersion: row.source_version,
    createdAt: row.created_at.toISOString(),
    disabledAt: row.disabled_at?.toISOString() ?? null,
  }));
}

function effectiveBatch(original: ReviewBatch, rates: RateRule[]): ReviewBatch {
  return { ...original, rates };
}

async function readReview(
  database: DbExecutor,
  owner: Owner,
  id: string,
  version?: number,
): Promise<StoredReview> {
  const batch = await reviewedBatch(database, owner, id);
  const { rows } = await database.query<RevisionRow>(
    `select version, effective_rates, outcome, correction, restored_from_version, created_at
      from agent_review_revisions where batch_id = $1 and ($2::integer is null or version <= $2)
      order by version desc`,
    [id, version ?? null],
  );
  const revision = rows[0];
  if (!revision || (version !== undefined && revision.version !== version))
    throw missingReview();
  return {
    ...summarize(batch, revision),
    originalBatch: batch.original_batch,
    batch: effectiveBatch(batch.original_batch, revision.effective_rates),
    outcome: revision.outcome,
    revisions: rows.map((row) => ({
      version: row.version,
      rate: row.correction,
      restoredFromVersion: row.restored_from_version,
      createdAt: row.created_at.toISOString(),
      disputeCents: row.outcome.disputeCents,
      disputedShipmentCount: row.outcome.disputedShipmentCount,
    })),
  };
}

export function readStoredReview(
  database: Pool,
  owner: Owner,
  id: string,
  version?: number,
) {
  return forOwner(database, owner, (transaction) =>
    readReview(transaction, owner, id, version),
  );
}

export function listStoredReviews(
  database: Pool,
  owner: Owner,
): Promise<ReviewOverview> {
  return forOwner(database, owner, async (transaction) => ({
    batches: (await latestSummaries(transaction, owner)).map(
      ({ summary }) => summary,
    ),
    rules: await standingRules(transaction, owner),
    watches: (await readWatches(transaction, owner)).map(projectWatch),
  }));
}

async function addRevision(
  database: DbExecutor,
  review: ReviewReference,
  batch: ReviewBatch,
  outcome: ReviewOutcome,
  now: Date,
  change: { rate?: RateRule; restoredFromVersion?: number } = {},
) {
  await database.query(
    `insert into agent_review_revisions
      (batch_id, version, effective_rates, outcome, correction, restored_from_version, created_at)
      values ($1, $2, $3::jsonb, $4, $5, $6, $7)`,
    [
      review.id,
      review.version,
      JSON.stringify(batch.rates),
      outcome,
      change.rate ?? null,
      change.restoredFromVersion ?? null,
      now,
    ],
  );
}

export async function importStoredReview(
  context: ReviewContext,
  owner: Owner,
  input: { requestId: string; batch: ReviewBatch },
) {
  const batch = validateReviewBatch(input.batch);
  if (batch.source !== "imported") {
    throw new TenantError(
      "invalid_request",
      "Only imported freight records can be saved.",
      400,
    );
  }
  const saved = await writeOnce<ReviewReference>(
    context.database,
    owner,
    input.requestId,
    { action: "import", batch },
    async (transaction) => {
      const id = randomUUID();
      const now = new Date(context.now());
      const rules = await standingRules(transaction, owner, batch.carrier);
      let effective = batch;
      for (const rule of rules) {
        if (rule.disabledAt === null)
          effective = applyRateRevision(effective, rule.rate);
      }
      await transaction.query(
        `insert into agent_review_batches
          (workspace_id, owner_wallet_id, organization_id, id, carrier_key, original_batch, created_at)
          values ($1, $2, $3, $4, $5, $6, $7)`,
        [...ownerKey(owner), id, carrierKey(batch.carrier), batch, now],
      );
      const reference = { id, version: 1 };
      await addRevision(
        transaction,
        reference,
        effective,
        analyzeReviewBatch(effective),
        now,
      );
      return reference;
    },
  );
  return readStoredReview(context.database, owner, saved.id, saved.version);
}

type PreviewInput = {
  batchId: string;
  expectedVersion: number;
  rate: RateRule;
};
type SaveInput = PreviewInput & {
  requestId: string;
  previewToken: string;
};

async function rehearse(
  database: DbExecutor,
  context: ReviewContext,
  owner: Owner,
  input: PreviewInput,
): Promise<ReviewPreview & { nextBatch: ReviewBatch }> {
  const current = await readReview(database, owner, input.batchId);
  if (current.version !== input.expectedVersion) {
    throw conflict(
      "This review has changed. Open the latest revision and preview again.",
    );
  }
  const preview = previewRateRevision(current.batch, input.rate, current.outcome);
  const currentRule = (
    await standingRules(database, owner, current.carrier)
  ).find(({ rate }) => ruleKey(rate) === ruleKey(input.rate));
  const earlier = await recentEarlierBatches(
    database,
    owner,
    current.carrier,
    current.id,
  );
  const previousBatchesTruncated = earlier.length > pastReviewLimit;
  const previousBatches = earlier.slice(0, pastReviewLimit).map((batch) => {
    const prior = previewRateRevision(
      effectiveBatch(batch.original_batch, batch.effective_rates),
      input.rate,
    );
    return {
      id: batch.id,
      version: batch.version,
      label: batch.original_batch.label,
      currentDisputeCents: prior.current.disputeCents,
      previewDisputeCents: prior.preview.disputeCents,
      disputeDeltaCents: prior.disputeDeltaCents,
      affectedRows: prior.affectedRows.length,
    };
  });
  const previewToken = createHmac("sha256", context.key.key)
    .update(
      canonicalJson([
        "agent-freight-review-preview/v1",
        ownerKey(owner),
        input,
        preview,
        previousBatches,
        previousBatchesTruncated,
        currentRule,
      ]),
    )
    .digest("base64url");
  return {
    preview,
    previousBatches,
    previousBatchesTruncated,
    previewToken,
    nextBatch: applyRateRevision(current.batch, input.rate),
  };
}

export function previewStoredReview(
  context: ReviewContext,
  owner: Owner,
  input: PreviewInput,
): Promise<ReviewPreview> {
  return forOwner(context.database, owner, async (transaction) => {
    const { batchId, expectedVersion, rate } = input;
    const { preview, previousBatches, previousBatchesTruncated, previewToken } =
      await rehearse(transaction, context, owner, {
        batchId,
        expectedVersion,
        rate: validateRateRule(rate),
      });
    return { preview, previousBatches, previousBatchesTruncated, previewToken };
  });
}

function requireMatchingPreview(acceptedToken: string, currentToken: string) {
  const accepted = Buffer.from(acceptedToken);
  const current = Buffer.from(currentToken);
  if (
    accepted.length !== current.length ||
    !timingSafeEqual(accepted, current)
  ) {
    throw conflict(
      "This preview is missing or out of date. Preview the proposed correction again.",
    );
  }
}

async function addStandingRule(
  database: DbExecutor,
  review: ReviewReference,
  carrier: string,
  rate: RateRule,
  now: Date,
): Promise<StandingReviewRule> {
  const result = await database.query(
    `insert into agent_review_rules (source_batch_id, source_version, rate_key, created_at)
      values ($1, $2, $3, $4) on conflict do nothing`,
    [review.id, review.version, ruleKey(rate), now],
  );
  if (result.rowCount !== 1) {
    throw conflict(
      "This correction has already been adopted as a standing rule.",
    );
  }
  return {
    carrier,
    rate,
    sourceBatchId: review.id,
    sourceVersion: review.version,
    createdAt: now.toISOString(),
    disabledAt: null,
  };
}

export async function saveReviewCorrection(
  context: ReviewContext,
  owner: Owner,
  input: SaveInput,
) {
  const rate = validateRateRule(input.rate);
  const saved = await writeOnce<ReviewReference>(
    context.database,
    owner,
    input.requestId,
    { action: "save", ...input, rate },
    async (transaction) => {
      const result = await rehearse(transaction, context, owner, {
        batchId: input.batchId,
        expectedVersion: input.expectedVersion,
        rate,
      });
      requireMatchingPreview(input.previewToken, result.previewToken);
      const reference = {
        id: input.batchId,
        version: input.expectedVersion + 1,
      };
      await addRevision(
        transaction,
        reference,
        result.nextBatch,
        result.preview.preview,
        new Date(context.now()),
        { rate },
      );
      return reference;
    },
  );
  return readStoredReview(context.database, owner, saved.id, saved.version);
}

export function adoptStandingReviewRule(
  context: ReviewContext,
  owner: Owner,
  input: {
    requestId: string;
    batchId: string;
    expectedVersion: number;
    previewToken: string;
  },
) {
  return writeOnce(
    context.database,
    owner,
    input.requestId,
    { action: "adopt", ...input },
    async (transaction) => {
      const current = await readReview(transaction, owner, input.batchId);
      const rate = current.revisions[0]?.rate;
      if (current.version !== input.expectedVersion || !rate) {
        throw conflict(
          "Apply the rate change to this review before adopting it.",
        );
      }
      const result = await rehearse(transaction, context, owner, {
        batchId: input.batchId,
        expectedVersion: input.expectedVersion,
        rate,
      });
      requireMatchingPreview(input.previewToken, result.previewToken);
      return addStandingRule(
        transaction,
        current,
        current.carrier,
        rate,
        new Date(context.now()),
      );
    },
  );
}

export async function undoReviewCorrection(
  context: ReviewContext,
  owner: Owner,
  input: { requestId: string; batchId: string; expectedVersion: number },
) {
  const saved = await writeOnce<ReviewReference>(
    context.database,
    owner,
    input.requestId,
    { action: "undo", ...input },
    async (transaction) => {
      const current = await readReview(transaction, owner, input.batchId);
      if (
        current.version !== input.expectedVersion ||
        !current.revisions[0]?.rate
      ) {
        throw conflict(
          "There is no matching rate change to undo. Open the latest review.",
        );
      }
      const restored = await readReview(
        transaction,
        owner,
        input.batchId,
        current.version - 1,
      );
      const reference = { id: current.id, version: current.version + 1 };
      await addRevision(
        transaction,
        reference,
        restored.batch,
        restored.outcome,
        new Date(context.now()),
        { restoredFromVersion: restored.version },
      );
      return reference;
    },
  );
  return readStoredReview(context.database, owner, saved.id, saved.version);
}

export function disableStandingReviewRule(
  context: ReviewContext,
  owner: Owner,
  input: { requestId: string; sourceBatchId: string; sourceVersion: number },
) {
  return writeOnce(
    context.database,
    owner,
    input.requestId,
    { action: "disable-rule", ...input },
    async (transaction) => {
      const batch = await reviewedBatch(
        transaction,
        owner,
        input.sourceBatchId,
      );
      const rules = await standingRules(
        transaction,
        owner,
        batch.original_batch.carrier,
      );
      const rule = rules.find(
        ({ sourceBatchId, sourceVersion }) =>
          sourceBatchId === input.sourceBatchId &&
          sourceVersion === input.sourceVersion,
      );
      if (!rule || rule.disabledAt !== null) {
        throw conflict(
          "This standing rule has already changed. Refresh the rules and try again.",
        );
      }
      const disabledAt = new Date(context.now());
      await transaction.query(
        `update agent_review_rules set disabled_at = $3 where source_batch_id = $1 and source_version = $2`,
        [rule.sourceBatchId, rule.sourceVersion, disabledAt],
      );
      return { ...rule, disabledAt: disabledAt.toISOString() };
    },
  );
}

type WatchRow = {
  id: string;
  workspace_id: string;
  owner_wallet_id: string;
  organization_id: string;
  carrier: string;
  version: number;
  status: ReviewWatchStatus;
  threshold_cents: number;
  budget_cents: number;
  last_batch_ordinal: number;
  last_dispute_cents: number | null;
  next_run_at: Date | null;
  latest_result: ReviewWatchResult | null;
};

function projectWatch(row: WatchRow): ReviewWatch {
  return {
    id: row.id,
    version: row.version,
    carrier: row.carrier,
    status: row.status,
    thresholdCents: row.threshold_cents,
    budgetCents: row.budget_cents,
    nextRunAt: row.next_run_at?.toISOString() ?? null,
    latestResult: row.latest_result,
  };
}

async function readWatches(
  database: DbExecutor,
  owner: Owner,
  carrier?: string,
) {
  const { rows } = await database.query<WatchRow>(
    `select w.*, (
        select result from agent_review_watch_runs
          where watch_id = w.id order by scheduled_for desc limit 1
      ) as latest_result
      from agent_review_watches w
      where workspace_id = $1 and owner_wallet_id = $2 and organization_id = $3
        and ($4::text is null or carrier_key = $4)
      order by carrier_key`,
    [...ownerKey(owner), carrier ? carrierKey(carrier) : null],
  );
  return rows;
}

const DAY_MS = 86_400_000;

// The UI cadence is Friday 09:00 UTC. Pick the next slot strictly after now.
function nextFriday(now: number): Date {
  const next = new Date(now);
  next.setUTCHours(9, 0, 0, 0);
  next.setUTCDate(next.getUTCDate() + ((5 - next.getUTCDay() + 7) % 7));
  if (next.getTime() <= now) next.setTime(next.getTime() + 7 * DAY_MS);
  return next;
}

export function configureReviewWatch(
  context: ReviewContext,
  owner: Owner,
  input: {
    requestId: string;
    carrier: string;
    expectedVersion: number;
    status: ReviewWatchStatus;
    thresholdCents: number;
    budgetCents: number;
  },
) {
  return writeOnce(
    context.database,
    owner,
    input.requestId,
    { action: "watch", ...input },
    async (transaction) => {
      const [existing] = await readWatches(transaction, owner, input.carrier);
      if ((existing?.version ?? 0) !== input.expectedVersion) {
        throw conflict(
          "This watch has changed. Refresh its settings and try again.",
        );
      }
      const id = existing?.id ?? randomUUID();
      const nextRunAt =
        input.status === "active"
          ? (existing?.next_run_at ?? nextFriday(context.now()))
          : null;
      if (existing) {
        await transaction.query(
          `update agent_review_watches set version = version + 1, status = $2,
            threshold_cents = $3, budget_cents = $4, next_run_at = $5 where id = $1`,
          [
            id,
            input.status,
            input.thresholdCents,
            input.budgetCents,
            nextRunAt,
          ],
        );
      } else {
        const { rows } = await transaction.query<{
          ordinal: number;
          outcome: ReviewOutcome;
        }>(
          `select b.ordinal, r.outcome from agent_review_batches b
            join lateral (
              select outcome from agent_review_revisions where batch_id = b.id order by version desc limit 1
            ) r on true
            where b.workspace_id = $1 and b.owner_wallet_id = $2 and b.organization_id = $3
              and b.carrier_key = $4 order by b.ordinal desc limit 1`,
          [...ownerKey(owner), carrierKey(input.carrier)],
        );
        const baseline = rows[0];
        await transaction.query(
          `insert into agent_review_watches
            (workspace_id, owner_wallet_id, organization_id, id, carrier_key, carrier,
             version, status, threshold_cents, budget_cents, last_batch_ordinal, last_dispute_cents, next_run_at)
            values ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, $12)`,
          [
            ...ownerKey(owner),
            id,
            carrierKey(input.carrier),
            input.carrier,
            input.status,
            input.thresholdCents,
            input.budgetCents,
            baseline?.ordinal ?? 0,
            baseline?.outcome.unratedRows.length === 0
              ? baseline.outcome.disputeCents
              : null,
            nextRunAt,
          ],
        );
      }
      const [updated] = await readWatches(transaction, owner, input.carrier);
      return projectWatch(updated);
    },
  );
}

export async function listDueReviewWatches(
  database: Pool,
  now: number,
  limit: number,
): Promise<string[]> {
  const { rows } = await database.query<{ id: string }>(
    `select w.id from agent_review_watches w
      join dual_workspaces o on o.id = w.workspace_id and o.wallet_id = w.owner_wallet_id
        and o.organization_id = w.organization_id and o.status = 'active'
      where w.status = 'active' and w.next_run_at <= $1
      order by w.next_run_at, w.id limit $2`,
    [new Date(now), limit],
  );
  return rows.map(({ id }) => id);
}

export function runDueReviewWatch(
  database: Pool,
  { watchId, now }: { watchId: string; now: number },
): Promise<ReviewWatchResult | null> {
  const checkedAt = new Date(now);
  return withTransaction(async (transaction) => {
    // A busy workspace can retry on the next tick without tying up the worker.
    await transaction.query("set local lock_timeout = '2s'");
    await transaction.query("set local statement_timeout = '8s'");
    const { rows } = await transaction.query<WatchRow>(
      "select * from agent_review_watches where id = $1 and status = 'active' and next_run_at <= $2",
      [watchId, checkedAt],
    );
    const watch = rows[0];
    if (!watch) return null;
    const owner = {
      id: watch.workspace_id,
      walletId: watch.owner_wallet_id,
      organizationId: watch.organization_id,
    };
    if (!(await lockOwner(transaction, owner))) return null;

    // Recheck after taking the workspace lock. A pause, setting change or
    // completed attempt may have happened while this worker was waiting.
    const [current] = await readWatches(transaction, owner, watch.carrier);
    if (
      current?.id !== watchId ||
      !current.next_run_at ||
      current.next_run_at > checkedAt
    )
      return null;

    const batches = await latestSummaries(
      transaction,
      owner,
      current.carrier,
      current.last_batch_ordinal,
    );
    let baseline = current.last_dispute_cents;
    const comparisons: ReviewWatchResult["comparisons"] = [];
    const flaggedBatches: ReviewSummary[] = [];
    let missingSource = batches.length === 0;
    for (const { summary: batch } of batches.toReversed()) {
      const comparable = batch.unratedCount === 0;
      const deltaCents =
        comparable && baseline !== null ? batch.disputeCents - baseline : null;
      comparisons.push({ batch, priorDisputeCents: baseline, deltaCents });
      if (!comparable) {
        missingSource = true;
        continue;
      }
      if (
        deltaCents !== null &&
        Math.abs(deltaCents) > current.threshold_cents
      ) {
        flaggedBatches.push(batch);
      }
      baseline = batch.disputeCents;
    }
    const status = missingSource
      ? "missing_source"
      : flaggedBatches.length
        ? "flagged"
        : "clear";
    const scheduledFor = current.next_run_at.toISOString();
    const alertId =
      status === "missing_source"
        ? watchId + ":missing_source"
        : status === "flagged"
          ? watchId + ":" + scheduledFor
          : null;
    const result: ReviewWatchResult = {
      watchId,
      scheduledFor,
      checkedAt: checkedAt.toISOString(),
      status,
      budgetCents: current.budget_cents,
      spendCents: 0,
      thresholdCents: current.threshold_cents,
      batchCount: batches.length,
      flaggedBatches,
      comparisons,
      alertId,
    };
    await transaction.query(
      "insert into agent_review_watch_runs (watch_id, scheduled_for, result) values ($1, $2, $3)",
      [watchId, current.next_run_at, result],
    );
    await transaction.query(
      "update agent_review_watches set next_run_at = $2, last_batch_ordinal = $3, last_dispute_cents = $4 where id = $1",
      [
        watchId,
        nextFriday(now),
        batches[0]?.ordinal ?? current.last_batch_ordinal,
        baseline,
      ],
    );
    return result;
  }, database);
}
