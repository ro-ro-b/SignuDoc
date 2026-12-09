import { resolveAppUrl, type EnvSource } from "../utils/env.ts";
import { receiverPage } from "./contracts.ts";

const hostedAgentsOrigin = "https://signudoc-agents-sandbox.vercel.app";
const hostedDeskOrigin = "https://signudoc-events-desk-sandbox.vercel.app";

export function hostedOutcomeReceiver(env: EnvSource = process.env) {
  if (env.VERCEL !== "1" || env.SIGNUDOC_LOCAL_INSTALL === "1")
    return undefined;
  const configured = resolveAppUrl(env);
  const origin = configured ? new URL(configured).origin : undefined;
  return origin === hostedAgentsOrigin || origin === hostedDeskOrigin
    ? hostedDeskOrigin
    : undefined;
}

export function outcomeDeskRecordUrl(id: string, env: EnvSource = process.env) {
  const path = receiverPage + "?" + new URLSearchParams({ request: id });
  const origin = hostedOutcomeReceiver(env) ?? resolveAppUrl(env);
  return origin ? new URL(path, origin).href : path;
}
