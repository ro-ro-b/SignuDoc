export function reviewWatchCronEnabled(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const network = env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox";
  return (
    env.SIGNUDOC_AGENT_REVIEW_CRON?.trim() === "1" &&
    !env.SIGNUDOC_APP?.trim() &&
    network === "sandbox"
  );
}
