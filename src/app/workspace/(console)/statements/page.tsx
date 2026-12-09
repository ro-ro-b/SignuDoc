import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { canOpenStatementIssuer } from "@/lib/demo-statement/workspace";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";

import { StatementIssuer } from "./statement-issuer";

export const metadata: Metadata = { title: "Issue a sample bank statement" };

export default async function StatementsPage() {
  const state = await readConsoleIdentity();
  if (state.state !== "active" || !canOpenStatementIssuer(state.identity)) {
    notFound();
  }
  const workspaceId = state.identity.workspace.id;
  return <StatementIssuer key={workspaceId} workspaceId={workspaceId} />;
}
