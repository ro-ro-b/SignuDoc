import { MainnetWorkspace } from "@/components/workspace/mainnet-workspace";
import { ownerPageOnly } from "@/lib/dual-workspace/page-session";
import { workspaceSwitchUrl } from "@/lib/dual-workspace/protocol";

export default async function MainnetPage() {
  await ownerPageOnly();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  return <MainnetWorkspace
    signingUrl={mainnet ? "/workspace" : workspaceSwitchUrl(process.env.SIGNUDOC_MAINNET_APP_URL)}
    sandboxUrl={mainnet ? workspaceSwitchUrl(process.env.SIGNUDOC_SANDBOX_APP_URL) : "/workspace"}
  />;
}
