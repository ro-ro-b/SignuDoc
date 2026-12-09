import { notFound } from "next/navigation";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";
import { configured } from "@/lib/notarization/settings";
import { FairfaxCase } from "@/components/workspace/fairfax-case";
export default async function NotarizationPage() {
  const state = await readConsoleIdentity();
  if (
    state.state !== "active" ||
    state.identity.role !== "owner" ||
    state.identity.workspace.id !== configured()?.policy.workspaceId
  )
    notFound();
  return <FairfaxCase />;
}
