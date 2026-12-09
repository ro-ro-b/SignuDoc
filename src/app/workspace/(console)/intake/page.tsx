import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { ManageIntake } from "@/components/intake/manage-intake";
export default async function IntakePage() {
  await ownerPageOnly();
  return <ManageIntake />;
}
