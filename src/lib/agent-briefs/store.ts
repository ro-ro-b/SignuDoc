import { isDeepStrictEqual } from "node:util";
import { commitAcceptedOffer, SpendError } from "../agent-spend/store.ts";
import type { Pool } from "pg";
import { getDb, withTransaction } from "../db/connection.ts";
import {
  verifyHistory,
  type BriefEvent,
  type BriefState,
} from "../../../scripts/agent-briefs/protocol.mjs";

export type {
  BriefEvent,
  BriefState,
} from "../../../scripts/agent-briefs/protocol.mjs";

export class BriefRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function briefsEnabled() {
  return (
    process.env.NODE_ENV !== "production" ||
    process.env.SIGNUDOC_ENABLE_LEGACY_BRIEFS === "1"
  );
}

export function checkJobId(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
      value,
    )
  ) {
    throw new BriefRequestError(400, "Use the job ID from the signed brief.");
  }
}

export async function readBrief(
  jobId: string,
  db = getDb(),
): Promise<BriefState> {
  checkJobId(jobId);
  const { rows } = await db.query(
    "select events from signudoc_agent_briefs where job_id = $1",
    [jobId],
  );
  if (!rows.length) throw new BriefRequestError(404, "Brief not found.");
  return verifyHistory(rows[0].events);
}

export async function recentBriefs(db = getDb()) {
  const result = await db.query<{ id: string; title: string }>(
    "select job_id::text as id, events->0->'body'->>'title' as title from signudoc_agent_briefs order by updated_at desc, job_id limit 25",
  );
  return result.rows;
}

function checkProposal(events: BriefEvent[]): BriefState {
  try {
    return verifyHistory(events);
  } catch {
    throw new BriefRequestError(
      400,
      "The event, signature or proposed terms did not match the signed brief.",
    );
  }
}

export async function appendBriefEvent(
  event: BriefEvent,
  db: Pool = getDb(),
): Promise<BriefState> {
  checkJobId(event?.jobId);
  return withTransaction(async (client) => {
    // Serialize the first publication as well as later appends. A missing row cannot be locked FOR UPDATE.
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      ["agent-brief:" + event.jobId],
    );
    const { rows } = await client.query<{ events: BriefEvent[] }>(
      "select events from signudoc_agent_briefs where job_id = $1",
      [event.jobId],
    );
    const events = rows[0]?.events ?? [];
    if (events.length) {
      const state: BriefState = verifyHistory(events);
      const prior = events.find((item) => item.hash === event.hash);
      if (prior && isDeepStrictEqual(prior, event)) return state;
      if (state.acceptedDeliveryHash || event.previousHash !== state.latestHash)
        throw new BriefRequestError(
          409,
          "The brief has changed. Read its latest signed revision.",
        );
    } else if (event.type !== "brief") {
      throw new BriefRequestError(404, "Publish the signed brief first.");
    }
    const changed = checkProposal([...events, event]);
    if (
      event.type === "accept" &&
      changed.brief.spendingAuthorityId &&
      changed.acceptedOfferHash &&
      changed.offer
    ) {
      try {
        await commitAcceptedOffer(client, {
          spendingAuthorityId: changed.brief.spendingAuthorityId,
          jobId: changed.jobId,
          buyerPublicKey: changed.buyerPublicKey,
          offerHash: changed.acceptedOfferHash,
          amountMinor: changed.offer.amountMinor,
          currency: changed.offer.currency,
          idempotencyKey: event.hash,
        });
      } catch (error) {
        if (error instanceof SpendError)
          throw new BriefRequestError(error.status, error.message);
        throw error;
      }
    }
    await client.query(
      "insert into signudoc_agent_briefs (job_id, events) values ($1, $2::jsonb) on conflict (job_id) do update set events = excluded.events, updated_at = now()",
      [event.jobId, JSON.stringify(changed.events)],
    );
    return changed;
  }, db);
}
