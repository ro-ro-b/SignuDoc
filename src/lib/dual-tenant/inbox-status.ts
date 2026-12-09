import type { TenantListItem } from "./view.ts";

export function inboxStatusOf(item: Pick<TenantListItem, "status" | "held" | "expired" | "released">) {
  if (item.expired) return "expired";
  if (item.held) return "attention";
  if (item.status === "completed") return item.released ? "sealed" : "awaiting";
  return item.status;
}
