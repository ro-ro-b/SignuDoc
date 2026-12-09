import { progressView } from "@/lib/workspace-progress/display";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";
import { readWorkspaceMode } from "@/lib/dual-workspace/config";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import { productTitle } from "@/components/products/product-content";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { uuid } from "@/lib/private-agent-room/protocol";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { PrivateRoom } from "./room";
export function generateMetadata(): Metadata {
  const product = currentSignuDocApp() === "agents";
  return {
    title: `Private job · ${product ? productTitle("agents") : "SignuDoc"}`,
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  };
}
export default async function JobPage({
  params,
  searchParams,
}: {
  params: Promise<{ jobId: string }>;
  searchParams: Promise<{ progress?: string | string[] }>;
}) {
  const { jobId } = await params;
  const mode = readWorkspaceMode();
  if (!privateJobsOrigin() || mode.state !== "on" || !uuid.safeParse(jobId).success) notFound();
  const product = currentSignuDocApp() === "agents";
  const sandbox = workspaceNetwork(mode.config.bases) === "sandbox";
  const identity = product && sandbox ? await readConsoleIdentity() : null;
  const initialProgress = progressView((await searchParams).progress);
  const resume = `/agent-jobs/${jobId}${initialProgress ? `?progress=${initialProgress}` : ""}`;
  return (
    <PrivateRoom
      agentsProduct={product}
      initialProgress={initialProgress}
      key={jobId}
      jobId={jobId}
      sandboxProof={sandbox}
      usageWorkspaceId={identity?.state === "active" && identity.identity.role === "owner" ? identity.identity.workspace.id : undefined}
      signInHref={
        product
          ? `/workspace/start?mode=sign-in&resume=${encodeURIComponent(resume)}`
          : undefined
      }
    />
  );
}
