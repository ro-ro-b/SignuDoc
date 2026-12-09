import {
  parseActionLogs,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
} from "../../src/lib/dual-tenant/contract.ts";
import type { PublicReader } from "../../src/lib/agent-pilot-dual/native.ts";

export const sandboxPublic = "https://api-sandbox.dual.network/public";

export function workflowPublicReader(network: unknown) {
  if (network !== "Dual Mainnet" && network !== "Dual Sandbox") throw Error("Unknown workflow receipt network.");
  const origin = network === "Dual Mainnet" ? "https://api.dual.network/public" : sandboxPublic;

  const responses = new Map<string, unknown>();
  async function read(path: string) {
    const response = await fetch(origin + path, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw Error("Dual public read failed (" + response.status + ").");
    const json: unknown = await response.json();
    responses.set(path, json);
    return json;
  }

  const reader: PublicReader = {
    object: async (id) => parsePublicObject(await read("/objects/" + id)),
    template: async (id) => parsePublicTemplate(await read("/templates/" + id)),
    history: async (id) =>
      parseObjectHistory(
        await read("/objects/" + id + "/state-changes?limit=2"),
      ),
    action: async (id) => {
      const matches = parseActionLogs(
        await read("/action-logs?id=" + id + "&limit=1"),
      );
      if (matches.length !== 1 || matches[0].id !== id)
        throw Error("Exact Dual action unavailable.");
      return matches[0];
    },
  };
  return { reader, read, responses, origin, network } as const;
}

export function sandboxReader() { return workflowPublicReader("Dual Sandbox"); }
