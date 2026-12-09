import { getDb } from "@/lib/db/connection";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { NextResponse } from "next/server";
import { readBrief, briefsEnabled } from "@/lib/agent-briefs/store";
import { readSpendMandate } from "@/lib/agent-spend/store";
import { SpendError } from "@/lib/agent-spend/store";
import { TenantError } from "@/lib/dual-tenant/protocol";

export async function GET(request: Request) {
  if (!briefsEnabled())
    return NextResponse.json(
      { error: "Sandbox unavailable." },
      { status: 404 },
    );
  return tenantOwnerRead(request, {
    category: "agent-spend-eligibility",
    run: async ({ presence }) => {
      const query = new URL(request.url).searchParams;
      const authorityId = query.get("authorityId") ?? "";
      const jobId = query.get("jobId") ?? "";
      const authority = await readSpendMandate(getDb(), authorityId);
      if (!authority || authority.workspaceId !== presence.workspace.id)
        throw new TenantError(
          "not_found",
          "Spending authority not found in this workspace.",
          404,
        );
      try {
        const job = await readBrief(jobId);
        const offer = job.offer;
        const remaining = authority.limitMinor - authority.committedMinor;
        return {
          authority,
          job: {
            id: job.jobId,
            status: job.status,
            priced: job.brief.pricing === "paid",
            hasCurrentOffer: Boolean(offer),
            amountMinor: offer?.amountMinor ?? null,
            currency: offer?.currency ?? null,
            // The signed brief must carry this ID; no caller-supplied workspace is trusted.
            authorityMatches:
              (job.brief as Record<string, unknown>).spendingAuthorityId ===
              authority.id,
          },
          remainingMinor: remaining,
          eligible:
            authority.status === "active" &&
            job.buyerPublicKey === authority.buyerPublicKey &&
            job.status !== "accepted" &&
            job.brief.pricing === "paid" &&
            Boolean(offer) &&
            offer!.currency === authority.currency &&
            offer!.amountMinor <= remaining &&
            (job.brief as Record<string, unknown>).spendingAuthorityId ===
              authority.id,
        };
      } catch (error) {
        if (error instanceof SpendError) throw error;
        throw new TenantError(
          "invalid_request",
          "Read a current signed brief before checking eligibility.",
          409,
        );
      }
    },
  });
}
