"use server";

import { revalidatePath } from "next/cache";

import { queryOne } from "@/lib/db/connection";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";
import { providerPageContext } from "@/lib/managed-provider/access";
import {
  parseRateInput,
  type ProviderRateActionState,
  RateRecordError,
  recordProviderRate,
} from "@/lib/managed-provider/operations/rates";
import {
  grantParams,
  LIVE_GRANT_SQL,
  requireReady,
  resolveProviderActor,
  transaction,
} from "@/lib/managed-provider/relations";
import { currentSignuDocApp, signuDocAppAllowsPath } from "@/lib/signudoc-app";

const operationsPath = "/workspace/provider-console/operations";

export async function saveProviderBillingRate(
  _previous: ProviderRateActionState | null,
  form: FormData,
): Promise<ProviderRateActionState> {
  if (
    !signuDocAppAllowsPath(
      currentSignuDocApp(),
      operationsPath,
      process.env.DUAL_WORKSPACE_NETWORK,
    )
  ) {
    return { ok: false, problem: "Provider operations are unavailable here." };
  }
  const session = await providerPageContext();
  if (!session) {
    return { ok: false, problem: "Sign in as the provider workspace owner." };
  }
  const { context, token } = session;

  try {
    const actor = requireReady(
      await resolveProviderActor(context, token, { owner: true }),
    );
    const now = context.now();
    const parsed = parseRateInput(
      {
        clientWorkspaceId: form.get("clientWorkspaceId") || null,
        currency: form.get("currency"),
        unitCost: form.get("unitCost"),
        unitPrice: form.get("unitPrice"),
        usageKind: form.get("usageKind"),
      },
      now,
    );
    if (!parsed.ok) return parsed;

    await transaction(context.database, async (tx) => {
      // Serialize an in-flight rate change with narrowing or revocation of
      // the grant. A default rate also requires a current billing client.
      const client = await queryOne<{ workspaceId: string }>(
        tx,
        `select c.id as "workspaceId"
           from public.managed_provider_relationships r
           join public.dual_workspaces c on c.id = r.client_workspace_id
          where ${LIVE_GRANT_SQL}
            and 'billing:usage' = any(r.scopes)
            and ($6::text is null or c.id = $6)
          order by r.id
          limit 1
          for share of r, c`,
        [...grantParams(actor), parsed.rate.clientWorkspaceId],
      );
      if (!client) {
        throw new RateRecordError(
          "Choose a client with current billing access.",
        );
      }
      await recordProviderRate(
        tx,
        {
          network: actor.network,
          providerWorkspaceId: actor.workspace.id,
          recordedBy: actor.walletId,
          verifiedClientWorkspaceIds: new Set([client.workspaceId]),
        },
        parsed.rate,
        now,
      );
    });
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof RateRecordError) {
      return { ok: false, problem: error.message };
    }
    console.error("[provider-operations] Could not save rate:", error);
    return { ok: false, problem: "The rate could not be saved. Try again." };
  }

  revalidatePath(operationsPath);
  return { ok: true };
}
