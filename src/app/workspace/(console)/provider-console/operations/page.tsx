import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ProviderOperations } from "@/components/workspace/provider-operations";
import { readProviderConsole } from "@/lib/managed-provider/access";

import { ProviderConsoleFrame } from "../_components/frame";
import { saveProviderBillingRate } from "./actions";

export const metadata: Metadata = { title: "Operations · Provider console" };

export default async function ProviderOperationsPage() {
  // Resolve the authenticated actor and the current scopes for this request.
  const state = await readProviderConsole();
  if (state.state !== "ready") notFound();
  const { access, actor } = state;

  const operations = {
    clients: access.clients,
    network: access.network,
    providerWorkspaceId: access.providerWorkspaceId,
  };

  return (
    <ProviderConsoleFrame
      current="operations"
      description="Track client work and review usage for clients who granted billing access."
      network={access.network}
      providerName={access.provider.displayName}
      role={access.actor.role}
      title="Operations"
    >
      <ProviderOperations
        access={operations}
        actor={actor}
        saveRateAction={
          access.actor.role === "owner" ? saveProviderBillingRate : undefined
        }
      />
    </ProviderConsoleFrame>
  );
}
