import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { formatUnits, parseUnits } from "ethers";
import { z } from "zod";
import {
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  type WorkspaceNetwork,
} from "../dual-workspace/protocol.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { confirmsHolderReceipt } from "../dual-tenant/publish.ts";
import { getDb } from "../db/connection.ts";
import { verifyDocumentHash } from "../verify.ts";
import { domainResult, reading } from "./result.ts";

const id = z.string().regex(/^[a-f0-9]{24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const decimal = z.string().regex(/^\d{1,16}(\.\d{1,18})?$/);
const fee = z.object({
  total_fee: decimal,
  total_fee_wei: z.string().regex(/^\d{1,60}$/),
  token_price: decimal,
});
const action = fee.extend({
  id,
  status: z.literal("completed"),
  name: z.string(),
  affected_objects: z.array(z.object({ id })),
  when_created: z.string(),
});
const object = z.object({
  id,
  template_id: id,
  owner: z.string(),
  custom: z.record(z.string(), z.unknown()),
  when_modified: z.string(),
});
const unavailable = () =>
  new TenantError(
    "not_ready",
    "Dual could not confirm the requested public record.",
    409,
  );

async function publicJson(url: string) {
  const response = await fetch(url, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok) throw unavailable();
  const bytes = await readLimitedBody(response, 512 * 1024);
  if (!bytes) throw unavailable();
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

export async function actionFees(
  network: WorkspaceNetwork,
  objectId: string,
  ids: string[],
  get = publicJson,
) {
  const base =
    network === "sandbox" ? DUAL_SANDBOX_ORIGIN : DUAL_MAINNET_ORIGIN;
  if (new Set(ids).size !== ids.length)
    throw new TenantError(
      "invalid_request",
      "Choose each receipt only once.",
      400,
    );
  const receipts = await Promise.all(
    ids.map(async (actionId) => {
      const url = base + "/public/action-logs?id=" + actionId + "&limit=1";
      const {
        action_logs: [receipt],
      } = z
        .object({ action_logs: z.array(action).length(1) })
        .parse(await get(url));
      if (
        receipt.id !== actionId ||
        !receipt.affected_objects.some((entry) => entry.id === objectId)
      )
        throw unavailable();
      return {
        actionId,
        action: receipt.name,
        at: receipt.when_created,
        usd: receipt.total_fee,
        baseUnits: receipt.total_fee_wei,
        url,
      };
    }),
  );
  const sum = receipts.reduce((v, r) => v + BigInt(r.baseUnits), BigInt(0));
  const usd = receipts.reduce((v, r) => v + parseUnits(r.usd, 18), BigInt(0));
  return {
    network,
    objectId,
    receipts,
    totalDual: formatUnits(sum, 18),
    totalUsd: formatUnits(usd, 18),
    testFunds: network === "sandbox",
  };
}

export function registerPublicTools(
  server: McpServer,
  network: WorkspaceNetwork,
  agreements = true,
) {
  const base =
    network === "sandbox" ? DUAL_SANDBOX_ORIGIN : DUAL_MAINNET_ORIGIN;
  server.registerTool(
    "read_public_object",
    {
      description:
        "Read the exact public Dual object and its custom fields on this installation’s network. This alone does not verify a PDF.",
      inputSchema: z.strictObject({ objectId: id }),
      annotations: reading,
    },
    ({ objectId }) =>
      domainResult(async () => {
        const url = base + "/public/objects/" + objectId;
        const data = object.parse(await publicJson(url));
        if (data.id !== objectId) throw unavailable();
        return { network, url, object: data };
      }),
  );
  server.registerTool(
    "read_action_fees",
    {
      description:
        "Read completed public action receipts for one exact object. Totals are for the supplied distinct action IDs only. Sandbox uses test funds.",
      inputSchema: z.strictObject({
        objectId: id,
        actionIds: z.array(id).min(1).max(12),
      }),
      annotations: reading,
    },
    ({ objectId, actionIds }) =>
      domainResult(() => actionFees(network, objectId, actionIds)),
  );
  server.registerTool(
    "read_network_fee_rate",
    {
      description:
        "Read the selected network's current published fee and token rate. Final charges come from completed action receipts.",
      inputSchema: z.strictObject({}),
      annotations: reading,
    },
    () =>
      domainResult(async () => {
        const url = base + "/public/network/fees";
        return {
          network,
          url,
          rate: fee.parse(await publicJson(url)),
          testFunds: network === "sandbox",
          checkedAt: new Date().toISOString(),
        };
      }),
  );
  if (agreements)
    server.registerTool(
      "confirm_holder_receipt",
      {
        description:
          "Confirm a private receipt’s canonical SHA-256 and public object ID with the issuer. This checks issuance only. Use the local sealed-PDF verifier for file integrity and history.",
        inputSchema: z.strictObject({ objectId: id, receiptSha256: digest }),
        annotations: reading,
      },
      ({ objectId, receiptSha256 }) =>
        domainResult(async () => ({
          confirmed: await confirmsHolderReceipt(
            getDb(),
            objectId,
            receiptSha256,
          ),
        })),
    );
  server.registerTool(
    "check_document_fingerprint",
    {
      description:
        "Look up a SHA-256 in this installation’s document fingerprint service. Supply only a digest. A registry match is distinct from a full sealed-PDF check.",
      inputSchema: z.strictObject({ sha256: digest }),
      annotations: reading,
    },
    ({ sha256 }) =>
      domainResult(async () => {
        const file = await verifyDocumentHash(sha256);
        return file.match
          ? { match: true, fileKind: file.fileKind }
          : { match: false };
      }),
  );
}
