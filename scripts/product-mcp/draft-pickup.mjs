#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";

const pollMs = 5_000;
const callTimeoutMs = 20_000;
const maxPerPoll = 3;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const stoppedCodes = new Set([
  "forbidden",
  "identity_unproved",
  "unauthorized",
]);
const retryableHttpStatus = new Set([408, 425, 429]);
const retryableToolCodes = new Set([
  "authority_unavailable",
  "dual_uncertain",
  "dual_unavailable",
  "not_ready",
  "rate_limited",
  "unavailable",
  "upstream_unavailable",
]);

const requestBinding = z.object({
  requestId: z.uuid(),
  grantId: z.uuid(),
  templateId: z.uuid(),
});
const networkKind = z.enum(["sandbox", "mainnet"]);
const watchResult = z.object({
  workspaceId: z.string(),
  grantId: z.uuid(),
  templateId: z.uuid(),
  network: networkKind,
  pickupReadyUntil: z.number().int().positive(),
  requests: z
    .array(requestBinding.extend({ status: z.literal("pending") }))
    .max(100),
});
const draftResult = z.object({
  network: networkKind,
  workspaceId: z.string(),
  request: requestBinding.extend({
    status: z.literal("fulfilled"),
    envelopeId: z.uuid(),
  }),
});

class PickupStop extends Error {}

class ToolRejection extends Error {
  constructor(code) {
    super("SignuDoc declined the pickup tool call.");
    this.code = code;
  }
}

async function tokenFromPrivateFile(path) {
  if (!isAbsolute(path)) {
    throw new PickupStop("credential-file-must-be-absolute");
  }
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw new PickupStop("credential-file-unavailable");
  });
  try {
    const stats = await file.stat();
    if (
      !stats.isFile() ||
      (stats.mode & 0o777) !== 0o600 ||
      stats.uid !== process.getuid?.() ||
      stats.size > 128
    ) {
      throw new PickupStop("credential-file-must-be-private");
    }
    const bytes = Buffer.alloc(129);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 128) throw new PickupStop("invalid-credential");
    return bytes.subarray(0, bytesRead).toString("utf8").trim();
  } finally {
    await file.close();
  }
}

export async function readPickupConfig(env = process.env) {
  const url = URL.parse(env.SIGNUDOC_ORIGIN ?? "");
  const local = url?.protocol === "http:" && loopbackHosts.has(url.hostname);
  if (
    !url ||
    url.origin !== env.SIGNUDOC_ORIGIN ||
    (!local && url.protocol !== "https:")
  ) {
    throw new PickupStop("canonical-https-or-loopback-installation-required");
  }
  const network = networkKind.safeParse(
    env.SIGNUDOC_PICKUP_NETWORK ?? (local ? "sandbox" : undefined),
  );
  if (!network.success) throw new PickupStop("workspace-network-required");
  const audience = env.SIGNUDOC_PICKUP_AUDIENCE ?? "/api/mcp";
  if (audience !== "/api/mcp" && audience !== "/api/mcp/connect") {
    throw new PickupStop("invalid-mcp-audience");
  }
  const workspaceId = env.SIGNUDOC_PICKUP_WORKSPACE_ID;
  const grantId = z.uuid().safeParse(env.SIGNUDOC_PICKUP_GRANT_ID);
  const templateId = z.uuid().safeParse(env.SIGNUDOC_PICKUP_TEMPLATE_ID);
  if (
    !workspaceId?.trim() ||
    workspaceId.length > 200 ||
    !grantId.success ||
    !templateId.success
  ) {
    throw new PickupStop("workspace-grant-and-template-required");
  }
  const durationSeconds = Number(
    env.SIGNUDOC_PICKUP_DURATION_SECONDS ?? "3600",
  );
  if (
    !Number.isInteger(durationSeconds) ||
    durationSeconds < 1 ||
    durationSeconds > 14_400
  ) {
    throw new PickupStop("invalid-pickup-duration");
  }
  const { SIGNUDOC_MCP_TOKEN: envToken, SIGNUDOC_MCP_TOKEN_FILE: tokenFile } =
    env;
  if (envToken && tokenFile)
    throw new PickupStop("choose-one-credential-source");
  const token = tokenFile ? await tokenFromPrivateFile(tokenFile) : envToken;
  if (!/^sdoc_mcp_[A-Za-z0-9_-]{43}$/.test(token ?? "")) {
    throw new PickupStop("invalid-credential");
  }
  return {
    endpoint: new URL(audience, url),
    token,
    network: network.data,
    workspaceId,
    grantId: grantId.data.toLowerCase(),
    templateId: templateId.data.toLowerCase(),
    durationMs: durationSeconds * 1_000,
  };
}

function pickupTransport({ endpoint, token }, signal) {
  return new StreamableHTTPClientTransport(endpoint, {
    fetch: async (input, init) => {
      signal.throwIfAborted();
      const url = input instanceof Request ? input.url : String(input);
      if (url !== endpoint.href) throw new PickupStop("wrong-installation");
      // SignuDoc uses stateless JSON responses. The SDK's optional SSE GET
      // has no role in this connector and would consume the installation limit.
      if (init.method === "GET") return new Response(null, { status: 405 });
      if (init.method !== "POST") throw new PickupStop("unexpected-mcp-method");
      const headers = new Headers(init.headers);
      headers.delete("cookie");
      headers.set("Authorization", `Bearer ${token}`);
      return fetch(endpoint, {
        ...init,
        headers,
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(callTimeoutMs),
          ...(init.signal ? [init.signal] : []),
        ]),
      });
    },
  });
}

async function tool(client, name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, {
    timeout: callTimeoutMs,
  });
  if (response.isError)
    throw new ToolRejection(response.structuredContent?.code);
  return response.structuredContent;
}

function terminalFailure(error) {
  if (error instanceof PickupStop) return error.message;
  const code = error?.code;
  if (stoppedCodes.has(code) || code === 401 || code === 403) {
    return "grant-no-longer-authorised";
  }
  if (
    Number.isInteger(code) &&
    code >= 400 &&
    code < 500 &&
    !retryableHttpStatus.has(code)
  ) {
    return "connector-refused-pickup";
  }
  return null;
}

const backoffMs = (attempt) => pollMs * 2 ** Math.min(3, attempt);

export async function runDraftPickup(
  config,
  { signal, report = () => {}, wait = delay } = {},
) {
  const deadline = AbortSignal.timeout(config.durationMs);
  const lifecycle = signal ? AbortSignal.any([deadline, signal]) : deadline;
  const failures = new Map();
  let client;
  let ready = false;
  let consecutiveFailures = 0;
  try {
    while (!lifecycle.aborted) {
      let pause = pollMs;
      try {
        if (!client) {
          client = new Client({
            name: "signudoc-draft-pickup",
            version: "1.0.0",
          });
          await client.connect(pickupTransport(config, lifecycle), {
            timeout: callTimeoutMs,
          });
        }
        const response = watchResult.safeParse(
          await tool(client, "list_agent_draft_requests", {
            watchTemplateId: config.templateId,
          }),
        );
        if (
          !response.success ||
          response.data.network !== config.network ||
          response.data.workspaceId !== config.workspaceId ||
          response.data.grantId !== config.grantId ||
          response.data.templateId !== config.templateId ||
          response.data.requests.some(
            (request) =>
              request.grantId !== config.grantId ||
              request.templateId !== config.templateId,
          )
        ) {
          throw new PickupStop("unexpected-workspace-grant-or-template");
        }
        const { requests, pickupReadyUntil } = response.data;
        const pendingIds = new Set(
          requests.map((request) => request.requestId),
        );
        if (pendingIds.size !== requests.length) {
          throw new PickupStop("duplicate-request-in-pickup-list");
        }
        for (const id of failures.keys()) {
          if (!pendingIds.has(id)) failures.delete(id);
        }
        const currentLease = pickupReadyUntil > Date.now();
        if (currentLease && !ready) report("pickup-ready");
        ready = currentLease;
        consecutiveFailures = 0;
        const queue = requests
          .filter(
            ({ requestId }) =>
              (failures.get(requestId)?.retryAt ?? 0) <= Date.now(),
          )
          .slice(0, maxPerPoll);
        for (const { requestId } of queue) {
          if (lifecycle.aborted || pickupReadyUntil <= Date.now()) break;
          try {
            const result = draftResult.safeParse(
              await tool(client, "fulfil_agent_draft_request", { requestId }),
            );
            if (
              !result.success ||
              result.data.network !== config.network ||
              result.data.workspaceId !== config.workspaceId ||
              result.data.request.requestId !== requestId ||
              result.data.request.grantId !== config.grantId ||
              result.data.request.templateId !== config.templateId
            ) {
              throw new PickupStop("unexpected-draft-receipt");
            }
            failures.delete(requestId);
            report("draft-prepared");
          } catch (error) {
            if (lifecycle.aborted) break;
            if (terminalFailure(error)) throw error;
            const attempts = (failures.get(requestId)?.attempts ?? 0) + 1;
            const retryable =
              !(error instanceof ToolRejection) ||
              retryableToolCodes.has(error.code);
            // A lost response is reconciled by listing again. Only a still-pending
            // request can be retried, always with the same idempotency key.
            failures.set(requestId, {
              attempts,
              retryAt: retryable
                ? Date.now() + backoffMs(attempts - 1)
                : Infinity,
            });
            report(
              retryable
                ? "draft-outcome-pending-readback"
                : "draft-request-declined",
            );
          }
        }
      } catch (error) {
        if (lifecycle.aborted) break;
        const stop = terminalFailure(error);
        if (stop) return stop;
        if (
          error instanceof ToolRejection &&
          !retryableToolCodes.has(error.code)
        ) {
          return "connector-refused-watch";
        }
        await client?.close().catch(() => {});
        client = undefined;
        consecutiveFailures += 1;
        if (ready || consecutiveFailures === 1) report("pickup-reconnecting");
        ready = false;
        pause = backoffMs(consecutiveFailures - 1);
      }
      try {
        await wait(pause, undefined, { signal: lifecycle });
      } catch (error) {
        if (!lifecycle.aborted) throw error;
      }
    }
    return deadline.aborted ? "pickup-duration-ended" : "pickup-stopped";
  } finally {
    await client?.close().catch(() => {});
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const config = await readPickupConfig();
    const result = await runDraftPickup(config, {
      signal: controller.signal,
      report: (event) => console.log(event),
    });
    console.log(result);
    if (!["pickup-duration-ended", "pickup-stopped"].includes(result))
      process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof PickupStop ? error.message : "pickup-failed",
    );
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
