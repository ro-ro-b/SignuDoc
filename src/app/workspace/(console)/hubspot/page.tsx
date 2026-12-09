import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { HubspotDeals } from "@/components/workspace/workspace-hubspot";
export default async function HubspotPage() {
  await ownerPageOnly();
  return <HubspotDeals />;
}
