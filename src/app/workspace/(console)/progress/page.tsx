import { redirect } from "next/navigation";
import { signuDocProductHref } from "@/lib/signudoc-app-links";
import { previousProgressDestination } from "@/lib/workspace-progress/display";

export default async function PreviousProgressPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { record, view } = await searchParams;
  const path = previousProgressDestination(record, view);
  if (path === "/workspace") redirect(path);
  const owner = path.startsWith("/agent-jobs/") ? "agents" : "agreements";
  redirect(signuDocProductHref(owner, path) ?? "/apps");
}
