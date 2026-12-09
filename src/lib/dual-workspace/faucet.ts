import {
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { displayAmount, isBaseUnits, type DisplayAmount } from "./amount.ts";
import { callDual } from "./client.ts";
import {
  requireActiveWorkspace,
  toFaucetView,
  WorkspaceAccess,
  type ConsolePresence,
  type FaucetView,
  type SectionState,
} from "./console.ts";
import {
  parseBalance,
  parseFaucetClaim,
  parseFaucetStatus,
  type FaucetStatus,
} from "./contract.ts";
import { randomId } from "./crypto.ts";
import { claimView, type ClaimView } from "./faucet-view.ts";
import {
  DUAL_NETWORK_NAME,
  FAUCET_COOLDOWN_MS,
  WorkspaceError,
} from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";
import {
  openClaim,
  readClaim,
  readLastCredit,
  readOpenClaim,
  updateClaim,
  type ClaimRow,
} from "./store.ts";

// Claiming test DUAL from the Sandbox faucet: POST
// /organizations/{id}/faucet on Dual Sandbox, with no body, for the signed-in
// person's own organization, only after they confirmed the exact network,
// organization and amount.
//
//   1. refuse while another claim from here is open, or while one Dual
//      credited is still inside its seven days;
//   2. read the faucet now: it must offer exactly the amount confirmed;
//   3. read the balance (before);
//   4. record the claim as dispatched (one open claim per workspace, so two
//      tabs or two clicks cannot both get here);
//   5. send the POST once. Never again, whatever the answer;
//   6. read the faucet and the balance back. A claim whose answer was lost
//      is settled by reading the faucet's next_claim_at, never by sending.
//
// Sandbox DUAL pays action fees and nothing else. It has no monetary value,
// cannot be withdrawn, and never touches Mainnet.

/** Leeway between this server's clock and Dual's when matching times. */
const CLOCK_LEEWAY_MS = 5 * 60 * 1000;
/** A dispatched claim older than this lost its request. */
const STALE_DISPATCH_MS = 2 * 60 * 1000;
/** Dual's next_claim_at for this claim, as read back, may differ by this. */
const READBACK_LEEWAY_MS = 5 * 1000;

export type ClaimResult = {
  balance: SectionState<DisplayAmount>;
  claim: ClaimView;
  faucet: SectionState<FaucetView>;
};

function unavailable(message: string, forbidden: boolean): WorkspaceError {
  return forbidden
    ? new WorkspaceError("forbidden", message, 403)
    : new WorkspaceError("dual_unavailable", message, 503);
}

/** Check durable holds both before provider reads and under the dispatch lock. */
async function requireClaimAvailable(
  database: DbExecutor,
  workspaceId: string,
  now: number,
): Promise<void> {
  const open = await readOpenClaim(database, workspaceId);
  if (open) {
    throw new WorkspaceError(
      "claim_in_progress",
      "A claim from this workspace is still being settled. It is never sent twice; check it instead.",
      409,
      { detail: { claim: claimView(open) } },
    );
  }
  const lastCredit = await readLastCredit(database, workspaceId);
  if (lastCredit?.nextClaimAt != null && lastCredit.nextClaimAt > now) {
    throw new WorkspaceError(
      "faucet_not_eligible",
      "This organization already claimed this week. The next claim opens at the time shown.",
      409,
      { detail: { nextClaimAt: lastCredit.nextClaimAt } },
    );
  }
}

/** Reads the faucet and the balance, and settles what they prove about a claim. */
async function settle(
  context: WorkspaceContext,
  access: WorkspaceAccess,
  claim: ClaimRow,
): Promise<{
  balance: SectionState<DisplayAmount>;
  claim: ClaimRow;
  faucet: SectionState<FaucetView>;
}> {
  const params = { organizationId: access.organizationId };
  const [faucetRead, balanceRead] = await Promise.all([
    access.read("readFaucet", { params }, parseFaucetStatus, "the faucet"),
    access.read("readBalance", { params }, parseBalance, "the balance"),
  ]);
  const now = context.now();
  const status: FaucetStatus | null =
    faucetRead.state === "ok" ? faucetRead.data : null;
  const balance = balanceRead.state === "ok" ? balanceRead.data : undefined;
  let settled = claim;

  if (claim.state === "credited") {
    const confirms =
      status !== null &&
      !status.eligible &&
      status.nextClaimAt !== null &&
      claim.nextClaimAt !== null &&
      Math.abs(status.nextClaimAt - claim.nextClaimAt) <= READBACK_LEEWAY_MS;

    settled =
      (await updateClaim(
        context.database,
        claim.id,
        ["credited"],
        confirms
          ? { balanceReadback: balance, confirmedAt: now, state: "confirmed" }
          : { balanceReadback: balance, state: "credited" },
        now,
      )) ?? claim;
  }

  const lostRequest =
    claim.state === "uncertain" ||
    (claim.state === "dispatched" &&
      now - claim.dispatchedAt > STALE_DISPATCH_MS);

  if (lostRequest && status !== null) {
    const claimedAt =
      status.nextClaimAt === null
        ? null
        : status.nextClaimAt - FAUCET_COOLDOWN_MS;

    if (
      !status.eligible &&
      claimedAt !== null &&
      claimedAt >= claim.dispatchedAt - CLOCK_LEEWAY_MS &&
      claimedAt <= now + CLOCK_LEEWAY_MS
    ) {
      // The faucet's cooldown started when this claim was sent: it was
      // credited.
      settled =
        (await updateClaim(
          context.database,
          claim.id,
          ["dispatched", "uncertain"],
          {
            balanceReadback: balance,
            confirmedAt: now,
            detail:
              "Settled by reading the faucet back: this claim was credited.",
            nextClaimAt: status.nextClaimAt,
            resolvedAt: now,
            state: "confirmed",
          },
          now,
        )) ?? claim;
    } else if (status.eligible) {
      settled =
        (await updateClaim(
          context.database,
          claim.id,
          ["dispatched", "uncertain"],
          {
            balanceReadback: balance,
            detail: "Settled by reading the faucet back.",
            resolvedAt: now,
            state: "not_applied",
          },
          now,
        )) ?? claim;
    } else if (
      claimedAt !== null &&
      claimedAt < claim.dispatchedAt - CLOCK_LEEWAY_MS
    ) {
      settled =
        (await updateClaim(
          context.database,
          claim.id,
          ["dispatched", "uncertain"],
          {
            balanceReadback: balance,
            detail:
              "Another claim for this organization was made before this one.",
            nextClaimAt: status.nextClaimAt,
            resolvedAt: now,
            state: "not_applied",
          },
          now,
        )) ?? claim;
    }
    // Anything else stays "not known yet" until a later read settles it.
  }

  return {
    balance:
      balanceRead.state === "ok"
        ? { data: displayAmount(balanceRead.data), state: "ok" }
        : balanceRead,
    claim: settled,
    faucet:
      faucetRead.state === "ok"
        ? { data: toFaucetView(faucetRead.data), state: "ok" }
        : faucetRead,
  };
}

export async function claimFaucet(
  context: WorkspaceContext,
  token: string | null,
  input: { amount: unknown; confirm: unknown; organizationId: unknown },
): Promise<ClaimResult> {
  return claimFaucetForActor(context, await requireActiveWorkspace(context, token), input);
}

export async function claimFaucetForActor(
  context: WorkspaceContext,
  { session, workspace }: Pick<ConsolePresence, "session" | "workspace">,
  input: { amount: unknown; confirm: unknown; organizationId: unknown },
): Promise<ClaimResult> {
  if (input.confirm !== true) {
    throw new WorkspaceError(
      "invalid_request",
      "Confirm the claim before it is sent.",
      400,
    );
  }

  // The person confirmed one organization. If this session is in another
  // (a stale tab), nothing is sent.
  if (input.organizationId !== workspace.organizationId) {
    throw new WorkspaceError(
      "organization_mismatch",
      "This page was for a different organization. Reload it before claiming.",
      409,
    );
  }

  if (!isBaseUnits(input.amount)) {
    throw new WorkspaceError(
      "invalid_request",
      "The amount to claim is missing. Reload the page.",
      400,
    );
  }

  await requireClaimAvailable(context.database, workspace.id, context.now());

  const access = await WorkspaceAccess.open(context, session, workspace);
  const params = { organizationId: workspace.organizationId };
  const status = await access.read(
    "readFaucet",
    { params },
    parseFaucetStatus,
    "the faucet",
  );

  if (status.state !== "ok") {
    throw unavailable(
      `${status.message} Nothing was claimed.`,
      status.state === "forbidden",
    );
  }

  if (!status.data.eligible) {
    throw new WorkspaceError(
      "faucet_not_eligible",
      "Dual says this organization cannot claim right now. Nothing was claimed.",
      409,
      { detail: { nextClaimAt: status.data.nextClaimAt } },
    );
  }

  if (status.data.amount !== input.amount) {
    throw new WorkspaceError(
      "faucet_amount_changed",
      "The faucet now offers a different amount from the one you confirmed. Review it and confirm again.",
      409,
      { detail: { amount: displayAmount(status.data.amount) } },
    );
  }

  const before = await access.read(
    "readBalance",
    { params },
    parseBalance,
    "the balance",
  );

  if (before.state !== "ok") {
    throw unavailable(
      `${before.message} Nothing was claimed.`,
      before.state === "forbidden",
    );
  }

  if (
    !("connect" in context.database) ||
    typeof context.database.connect !== "function"
  ) {
    throw new WorkspaceError(
      "not_ready",
      "A funding database session is unavailable.",
      503,
    );
  }

  // Eligibility reads above can be stale by the time dispatch is reserved.
  // The partial unique index protects only open claims: a winning request
  // may already have settled and left that index. Serialize admission on
  // the workspace row, then re-read both open claims and credited cooldowns
  // in this short transaction. Commit the reservation before any POST.
  const claim = await withTransaction(async (database) => {
    const locked = await queryOne<{ id: string }>(
      database,
      "select id from public.dual_workspaces where id = $1 and organization_id = $2 and status = 'active' for update",
      [workspace.id, workspace.organizationId],
    );
    if (!locked) {
      throw new WorkspaceError(
        "not_ready",
        "This workspace is no longer available for funding.",
        409,
      );
    }
    await requireClaimAvailable(database, workspace.id, context.now());
    return openClaim(database, {
      amount: status.data.amount,
      balanceBefore: before.data,
      id: randomId("claim"),
      now: context.now(),
      organizationId: workspace.organizationId,
      workspaceId: workspace.id,
    });
  }, context.database as DbPool);

  if (!claim) {
    throw new WorkspaceError(
      "claim_in_progress",
      "Another claim from this workspace started a moment ago. It is never sent twice.",
      409,
    );
  }

  // The one request. Dual Sandbox, this organization, no body.
  const outcome = await callDual(
    "claimFaucet",
    { credential: access.credential(), params },
    context.transport,
  );
  const at = context.now();
  let settled: ClaimRow | null;

  switch (outcome.kind) {
    case "ok": {
      let credited: ReturnType<typeof parseFaucetClaim> | null = null;

      try {
        credited = parseFaucetClaim(outcome.json);
      } catch {
        credited = null;
      }

      settled = await updateClaim(
        context.database,
        claim.id,
        ["dispatched"],
        credited
          ? {
              amount: credited.amount,
              balanceAfter: credited.balance,
              httpStatus: outcome.status,
              nextClaimAt: credited.nextClaimAt,
              resolvedAt: at,
              state: "credited",
            }
          : {
              detail: "Dual's answer could not be read.",
              httpStatus: outcome.status,
              state: "uncertain",
            },
        at,
      );
      break;
    }
    case "rate_limited":
      settled = await updateClaim(
        context.database,
        claim.id,
        ["dispatched"],
        {
          errorCode: outcome.code,
          httpStatus: outcome.status,
          resolvedAt: at,
          state: "cooldown",
        },
        at,
      );
      break;
    case "refused":
    case "unauthenticated":
      settled = await updateClaim(
        context.database,
        claim.id,
        ["dispatched"],
        {
          detail:
            outcome.status === 404
              ? `The faucet is not available on this network; it only exists on ${DUAL_NETWORK_NAME}.`
              : outcome.status === 401 || outcome.status === 403
                ? "Claiming needs the organizations.update permission in this organization."
                : null,
          errorCode: outcome.code,
          httpStatus: outcome.status,
          resolvedAt: at,
          state: "rejected",
        },
        at,
      );
      break;
    case "unavailable":
      settled = await updateClaim(
        context.database,
        claim.id,
        ["dispatched"],
        {
          detail: "Dual could not take the request.",
          errorCode: outcome.code,
          httpStatus: outcome.status,
          resolvedAt: at,
          state: "not_applied",
        },
        at,
      );
      break;
    default:
      settled = await updateClaim(
        context.database,
        claim.id,
        ["dispatched"],
        {
          errorCode: outcome.code,
          httpStatus: outcome.status,
          state: "uncertain",
        },
        at,
      );
  }

  const result = await settle(context, access, settled ?? claim);

  return {
    balance: result.balance,
    claim: claimView(result.claim),
    faucet: result.faucet,
  };
}

/** "Check with Dual": settles an open claim by reading. Never sends one. */
export async function checkClaim(
  context: WorkspaceContext,
  token: string | null,
  input: { claimId: unknown },
): Promise<ClaimResult> {
  return checkClaimForActor(context, await requireActiveWorkspace(context, token), input);
}

export async function checkClaimForActor(
  context: WorkspaceContext,
  { session, workspace }: Pick<ConsolePresence, "session" | "workspace">,
  input: { claimId: unknown },
): Promise<ClaimResult> {

  if (
    typeof input.claimId !== "string" ||
    !/^claim_[0-9a-f]{24}$/.test(input.claimId)
  ) {
    throw new WorkspaceError("invalid_request", "Which claim?", 400);
  }

  const claim = await readClaim(context.database, workspace.id, input.claimId);

  if (!claim || claim.organizationId !== workspace.organizationId) {
    throw new WorkspaceError(
      "not_found",
      "That claim is not one of this workspace's.",
      404,
    );
  }

  const access = await WorkspaceAccess.open(context, session, workspace);
  const result = await settle(context, access, claim);

  return {
    balance: result.balance,
    claim: claimView(result.claim),
    faucet: result.faucet,
  };
}
