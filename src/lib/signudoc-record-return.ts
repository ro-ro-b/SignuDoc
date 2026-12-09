import { followUpReference } from "./agent-workbench/follow-up.ts";
import { parseJobIntent } from "./agent-job-requests/intents.ts";
import { signuDocAppAllowsPath, type SignuDocApp } from "./signudoc-app.ts";

export const signuDocRecordReturnHeader = "x-signudoc-record-return";

const privateToolPaths = new Set([
  "/workspace/agent-access",
  "/workspace/costs",
  "/workspace/document-use",
  "/workspace/proof-and-recovery",
]);

// Reopen a known workspace destination after signing in.
// Invitation and capability tokens are excluded.
export function signuDocRecordReturn(
  value: unknown,
  app: SignuDocApp | null,
  network = process.env.DUAL_WORKSPACE_NETWORK,
): string | undefined {
  if (typeof value !== "string" || value.length > 180 || value.trim() !== value)
    return undefined;
  const [pathname] = value.split(/[?#]/, 1);
  if (!signuDocAppAllowsPath(app, pathname, network)) return undefined;

  if (app && privateToolPaths.has(value)) return value;
  if (
    app === "issuance" &&
    (value === "/workspace/issue" ||
      value === "/workspace/issue?new=1" ||
      value === "/workspace/issue?resume=1")
  )
    return value;

  if (
    value === "/workspace/agent-outcomes" ||
    value === "/workspace/receiving-desk" ||
    /^\/workspace\/receiving-desk\?request=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
      value,
    ) ||
    value === "/workspace/agent-reviews" ||
    value === "/workspace/agent-reviews/freight"
  )
    return value;
  const followUpPrefix = "/workspace/agent-jobs?intent=research&followUp=";
  if (
    value.startsWith(followUpPrefix) &&
    followUpReference(value.slice(followUpPrefix.length))
  )
    return value;
  const jobIntentPrefix = "/workspace/agent-jobs?intent=";
  if (
    value.startsWith(jobIntentPrefix) &&
    parseJobIntent(value.slice(jobIntentPrefix.length))
  )
    return value;
  const record =
    /^\/(?:workspace\/(?:agreements|jobs|contracts)|agent-jobs)\/[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?:\?progress=(?:stage|map|next))?(?:#item-progress)?$/i;
  return record.test(value) ? value : undefined;
}

export function signuDocEnterprisePath(resume: string | undefined) {
  return resume
    ? `/workspace/enterprise?resume=${encodeURIComponent(resume)}`
    : "/workspace/enterprise";
}
