import {
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
} from "../dual-workspace/protocol.ts";
import type { ProgressRef, ProgressResult } from "./types.ts";

export function publicDualReferenceUrl(
  ref: ProgressRef | undefined,
  network: ProgressResult["network"],
) {
  if (!ref || !/^[a-f0-9]{24}$/i.test(ref.value)) return null;
  const origin =
    network === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  if (ref.kind === "object") return origin + "/public/objects/" + ref.value;
  if (ref.kind === "action")
    return origin + "/public/action-logs?id=" + ref.value + "&limit=1";
  return null;
}
