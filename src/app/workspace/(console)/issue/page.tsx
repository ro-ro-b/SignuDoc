import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { postQuantumSigningCopy } from "@/components/products/product-content";
import { documentIpfsConfigured } from "@/lib/demo-statement/document-ipfs";
import { workspaceDocumentIssuer } from "@/lib/demo-statement/workspace";
import { requireConsolePageIdentity } from "@/lib/dual-workspace/page-session";

import { DocumentIssuer } from "./document-issuer";

export const metadata: Metadata = { title: "Issue a file" };

export default async function IssueDocumentPage({
  searchParams,
}: {
  searchParams: Promise<{ new?: string; resume?: string }>;
}) {
  const state = await requireConsolePageIdentity();
  if (state.state === "unavailable") return null;
  const authority = workspaceDocumentIssuer(state.identity);
  if (!authority) notFound();
  const workspaceId = state.identity.workspace.id;
  const mainnet = state.identity.network.name === "Dual Mainnet";
  const action = await searchParams;
  const dashboardAction =
    action.resume === "1" ? "resume" : action.new === "1" ? "new" : undefined;
  return (
    <DocumentIssuer
      key={`${workspaceId}:${dashboardAction ?? "default"}`}
      workspaceId={workspaceId}
      authority={authority}
      mainnet={mainnet}
      dashboardAction={dashboardAction}
      archiveAvailable={!mainnet && documentIpfsConfigured()}
      postQuantumCopy={postQuantumSigningCopy("issuance", mainnet)}
    />
  );
}
