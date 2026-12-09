import { currentSignuDocApp } from "../signudoc-app.ts";
export function outcomesAvailable() {
  return (
    currentSignuDocApp() === "agents" &&
    (process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox") ===
      "sandbox"
  );
}
