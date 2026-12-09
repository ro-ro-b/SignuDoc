import { notFound } from "next/navigation";
import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { RepeatOrders } from "./repeat-orders";

export default async function RepeatOrderPage({
  params,
}: {
  params: Promise<{ sourceJobId: string }>;
}) {
  if (!privateJobsOrigin()) notFound();
  await ownerPageOnly();
  const { sourceJobId } = await params;
  return <RepeatOrders key={sourceJobId} sourceJobId={sourceJobId} />;
}
