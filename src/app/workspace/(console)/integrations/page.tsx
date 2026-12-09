import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { IntegrationSettings } from "@/components/workspace/integration-settings";
export default async function Integrations() {
  await ownerPageOnly();
  return <IntegrationSettings />;
}
