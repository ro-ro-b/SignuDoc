import { resolveAppUrl } from "../utils/env.ts";

// Private job rooms are scoped to their owner's workspace. Public pilot briefs
// have a different visibility model and retain their separate deployment gate.
export function privateJobsOrigin(): string | null {
  const configured = resolveAppUrl();
  if (!configured) return null;
  const url = new URL(configured);
  return url.origin;
}
