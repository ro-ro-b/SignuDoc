import { z } from "zod";

import { isMainnetCardCheckoutUrl } from "./card-checkout.ts";
import { callDual } from "./client.ts";
import { requireActiveWorkspace, WorkspaceAccess } from "./console.ts";
import {
  accessTokenOrganization,
  hasAcceptedOwnerMembership,
  parseAccount,
  parseOrganization,
  parseRole,
} from "./contract.ts";
import {
  DUAL_ID_PATTERN,
  WorkspaceError,
  workspaceNetwork,
} from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";

const dualId = z.string().regex(DUAL_ID_PATTERN);
const usdCents = z.number().int().min(1_000).max(100_000);

const quoteRequest = z.object({
  organizationId: dualId,
  usdAmountCents: usdCents,
});
const statusRequest = z.object({ organizationId: dualId, id: dualId });

const dualTopup = z.object({
  id: dualId,
  org_id: dualId,
  usd_amount_cents: z.number().int().positive(),
});

const timestamp = z.iso.datetime({ offset: true }).max(64);
const optionalTime = timestamp
  .transform((value) => Date.parse(value))
  .pipe(z.number().int())
  .nullish()
  .transform((value) => value ?? null);

const dualTopupStatus = dualTopup.extend({
  state: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  expires_at: optionalTime,
  when_paid: optionalTime,
  when_deposited: optionalTime,
});

const dualQuote = dualTopup.extend({
  state: z.literal("quoted"),
  fee_usd_cents: z.number().int().nonnegative(),
  dual_amount_wei: z.string().regex(/^[0-9]{1,78}$/),
  checkout_url: z.string().max(4096),
  expires_at: timestamp,
});

function uncertainQuote() {
  return new WorkspaceError(
    "dual_uncertain",
    "Dual could not confirm the quote. Check Payments in Dual Console before requesting another quote.",
    502,
  );
}

function assertCredentialScope(access: WorkspaceAccess) {
  const tokenOrganization = accessTokenOrganization(access.credential().token);
  if (
    tokenOrganization !== null &&
    tokenOrganization !== access.organizationId
  ) {
    throw new WorkspaceError(
      "credential_scope",
      "This session is signed in to a different organization. Sign in again.",
      401,
    );
  }
}

function requireMainnetCardFunding(context: WorkspaceContext) {
  if (workspaceNetwork(context.config.bases) !== "mainnet") {
    throw new WorkspaceError(
      "not_found",
      "Card top-ups are available on Dual Mainnet only.",
      404,
    );
  }
}

async function requireCardFundingOwner(
  context: WorkspaceContext,
  token: string | null,
  expectedOrganizationId: string,
) {
  const { session, workspace } = await requireActiveWorkspace(context, token);
  const { organizationId } = workspace;
  if (expectedOrganizationId !== organizationId) {
    throw new WorkspaceError(
      "organization_mismatch",
      "Your signed-in organization has changed. Reload Funding to continue.",
      409,
    );
  }

  const access = await WorkspaceAccess.open(context, session, workspace);
  assertCredentialScope(access);
  const params = { organizationId };
  const [account, organization, role] = await Promise.all([
    access.read("readAccount", {}, parseAccount, "your account"),
    access.read(
      "readOrganization",
      { params },
      parseOrganization,
      "your organization",
    ),
    access.read("readMyRole", { params }, parseRole, "your role"),
  ]);
  if (
    [account, organization, role].some(
      (result) => result.state === "unavailable",
    )
  ) {
    throw new WorkspaceError(
      "dual_unavailable",
      "Dual could not confirm access to this organization. Try again in a moment.",
      503,
    );
  }
  if (
    account.state !== "ok" ||
    organization.state !== "ok" ||
    role.state !== "ok" ||
    !account.data.activated ||
    !account.data.emailVerified ||
    account.data.disabled ||
    account.data.id !== workspace.walletId ||
    organization.data.id !== organizationId ||
    (organization.data.ownerId !== null &&
      organization.data.ownerId !== workspace.walletId) ||
    (organization.data.ownerId === null &&
      organization.data.members !== null &&
      !hasAcceptedOwnerMembership(organization.data, workspace.walletId)) ||
    role.data.name !== "owner"
  ) {
    throw new WorkspaceError(
      "forbidden",
      "Only the confirmed workspace owner can access card top-ups.",
      403,
    );
  }

  // The eligibility reads may refresh the session. Check the credential now in use.
  assertCredentialScope(access);
  return access;
}

export async function createCardTopupQuote(
  context: WorkspaceContext,
  token: string | null,
  input: unknown,
) {
  requireMainnetCardFunding(context);
  const parsed = quoteRequest.safeParse(input);
  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      "Enter an amount from US$10 to US$1,000 with up to two decimal places.",
      400,
    );
  }

  const { organizationId: expectedOrganizationId, usdAmountCents } =
    parsed.data;
  const access = await requireCardFundingOwner(
    context,
    token,
    expectedOrganizationId,
  );
  const { organizationId } = access;
  const params = { organizationId };
  const result = await callDual(
    "createCardTopupQuote",
    {
      body: { usd_amount_cents: usdAmountCents },
      credential: access.credential(),
      params,
    },
    context.transport,
  );
  if (result.kind === "rate_limited") {
    throw new WorkspaceError(
      "dual_rate_limited",
      "Dual is busy. Wait a moment and try again.",
      429,
      {
        retryAfterSeconds: result.retryAfterSeconds,
      },
    );
  }
  if (
    result.kind === "unauthenticated" ||
    (result.kind === "refused" && result.status === 403)
  ) {
    throw new WorkspaceError(
      "forbidden",
      "Dual did not allow this account to get a card top-up quote.",
      403,
    );
  }
  if (result.kind === "refused" || result.kind === "unavailable") {
    throw new WorkspaceError(
      "dual_refused",
      "Dual could not provide a card top-up quote for this organization.",
      502,
    );
  }
  if (result.kind !== "ok" || result.status !== 201) throw uncertainQuote();

  const parsedQuote = dualQuote.safeParse(result.json);
  if (!parsedQuote.success) throw uncertainQuote();
  const quote = parsedQuote.data;
  const expiresAt = Date.parse(quote.expires_at);
  if (
    quote.org_id !== organizationId ||
    quote.usd_amount_cents !== usdAmountCents ||
    quote.fee_usd_cents > usdAmountCents ||
    BigInt(quote.dual_amount_wei) <= BigInt(0) ||
    !Number.isFinite(expiresAt) ||
    expiresAt <= context.now() ||
    !isMainnetCardCheckoutUrl(quote.checkout_url)
  ) {
    throw uncertainQuote();
  }

  return {
    id: quote.id,
    organizationId,
    usdAmountCents,
    feeUsdCents: quote.fee_usd_cents,
    dualAmountWei: quote.dual_amount_wei,
    checkoutUrl: quote.checkout_url,
    expiresAt,
  };
}

export async function readCardTopup(
  context: WorkspaceContext,
  token: string | null,
  input: unknown,
) {
  requireMainnetCardFunding(context);
  const parsed = statusRequest.safeParse(input);
  if (!parsed.success) {
    throw new WorkspaceError(
      "invalid_request",
      "The organization or card top-up reference is invalid.",
      400,
    );
  }

  const { id, organizationId: expectedOrganizationId } = parsed.data;
  const access = await requireCardFundingOwner(
    context,
    token,
    expectedOrganizationId,
  );
  const { organizationId } = access;
  const status = await access.read(
    "readCardTopup",
    { params: { organizationId, topupId: id } },
    (raw) => dualTopupStatus.parse(raw),
    "this card top-up",
  );
  if (status.state !== "ok") {
    throw status.state === "forbidden"
      ? new WorkspaceError(
          "forbidden",
          "Dual did not allow this account to check the top-up.",
          403,
        )
      : new WorkspaceError(
          "dual_unavailable",
          "Dual could not confirm this top-up's status. Check Payments in Dual Console.",
          503,
        );
  }
  if (status.data.id !== id || status.data.org_id !== organizationId) {
    throw new WorkspaceError(
      "readback_mismatch",
      "Dual returned a different top-up than the one requested.",
      502,
    );
  }

  return {
    id,
    organizationId,
    usdAmountCents: status.data.usd_amount_cents,
    state: status.data.state,
    expiresAt: status.data.expires_at,
    paidAt: status.data.when_paid,
    depositedAt: status.data.when_deposited,
  };
}
