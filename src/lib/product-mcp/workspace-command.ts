import { scopeChallengeMetadata } from "./scope-challenge.ts";
import { createHmac } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  WorkspaceError,
  workspaceNetwork,
} from "../dual-workspace/protocol.ts";
import { nameSchema, emailSchema } from "../schemas/common.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

export type WorkspaceScope =
  "workspace:read" | "agreements:prepare" | "workspace:operate";
export type Owner = { context: TenantContext; presence: SenderPresence };
export type AuthorizeWorkspace = (scope: WorkspaceScope) => Promise<Owner>;
type Data = Record<string, unknown>;

export const id = z.uuid();
export const guest = z.strictObject({ name: nameSchema, email: emailSchema });
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const confirmed = z
  .literal(true)
  .describe(
    "The owner explicitly confirmed this operation and its recipients or effects.",
  );
const requestId = id.describe(
  "A fresh UUID for this exact intent. Resubmit with the same UUID only.",
);
export const command = <S extends z.ZodRawShape>(shape: S) =>
  z.strictObject({ ...shape, requestId });
export const params = z.strictObject;

function result(data: Data, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    structuredContent: data,
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

function publicFailure(error: unknown): Data {
  if (error instanceof TenantError || error instanceof WorkspaceError) {
    // These errors are the same user-facing errors returned by the workspace.
    return { code: error.code, message: error.message };
  }
  return {
    code: "unavailable",
    message:
      "SignuDoc could not confirm this operation. Inspect the workspace and any saved request before changing it.",
  };
}

type Journal = {
  tool: string;
  intent_hash: string;
  outcome: { data: Data; error: boolean } | null;
};

export async function readWorkspaceCommand(
  { context, presence }: Owner,
  request: string,
) {
  const { rows } = await context.database.query<Journal>(
    "SELECT tool, intent_hash, outcome FROM signudoc_mcp_workspace_requests WHERE workspace_id=$1 AND request_id=$2",
    [presence.workspace.id, request],
  );
  const entry = rows[0];
  if (!entry)
    throw new TenantError(
      "not_found",
      "No such MCP request in this workspace.",
      404,
    );
  return entry;
}

function receipt(request: string, entry: Journal, replayed: boolean) {
  if (!entry.outcome)
    return result({
      requestId: request,
      tool: entry.tool,
      state: "unconfirmed",
      replayed,
      next: "This request is in progress or its result was interrupted. Read the target and this request again. Do not submit a new request for the same action.",
    });
  return result(
    {
      requestId: request,
      tool: entry.tool,
      state: entry.outcome.error ? "requires_review" : "returned",
      replayed,
      ...entry.outcome.data,
    },
    entry.outcome.error,
  );
}

export async function runWorkspaceCommand(
  owner: Owner,
  name: string,
  args: Data,
  run: () => Promise<Data>,
) {
  const request = requestId.parse(args.requestId);
  const { context, presence } = owner;
  // Bind to the enforced workspace, current owner and network. Persist a keyed
  // digest instead of copies of uploaded PDFs, invitation addresses or terms.
  const hash = createHmac("sha256", context.key.key)
    .update(
      canonicalJson([
        name,
        presence.workspace.organizationId,
        presence.session.row.walletId,
        workspaceNetwork(context.transport.bases),
        args,
      ]),
    )
    .digest("hex");
  const key = [presence.workspace.id, request];
  const reserved = await context.database.query(
    "INSERT INTO signudoc_mcp_workspace_requests (workspace_id,request_id,tool,intent_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [...key, name, hash],
  );
  if (reserved.rowCount !== 1) {
    const existing = await readWorkspaceCommand(owner, request);
    if (existing.tool !== name || existing.intent_hash !== hash)
      throw new TenantError(
        "conflict",
        "This request ID already identifies a different command.",
        409,
      );
    return receipt(request, existing, true);
  }
  let outcome: NonNullable<Journal["outcome"]>;
  try {
    outcome = { error: false, data: await run() };
  } catch (error) {
    outcome = {
      error: true,
      data: {
        ...publicFailure(error),
        next: "Inspect the target's current state before taking another action.",
      },
    };
  }
  await context.database.query(
    "UPDATE signudoc_mcp_workspace_requests SET outcome=$3 WHERE workspace_id=$1 AND request_id=$2 AND outcome IS NULL",
    [...key, JSON.stringify(outcome)],
  );
  return receipt(request, { tool: name, intent_hash: hash, outcome }, false);
}

export function workspaceRegistrar(
  server: McpServer,
  authorize: AuthorizeWorkspace,
  origin: string,
) {
  return function register<S extends z.ZodObject>(
    name: string,
    scope: WorkspaceScope,
    description: string,
    schema: S,
    run: (owner: Owner, input: z.output<S>) => Promise<Data>,
    options: {
      sandboxPage?: string | ((input: z.output<S>) => string);
      destructive?: boolean;
    } = {},
  ) {
    const read = scope === "workspace:read";
    const inputSchema: z.ZodObject = schema;
    server.registerTool(
      name,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: read,
          destructiveHint: !!options.destructive,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (raw: unknown) => {
        try {
          const owner = await authorize(scope);
          const input = schema.parse(raw);
          if (
            options.sandboxPage &&
            workspaceNetwork(owner.context.transport.bases) === "mainnet"
          ) {
            const path =
              typeof options.sandboxPage === "string"
                ? options.sandboxPage
                : options.sandboxPage(input);
            return result({
              state: "owner_review_required",
              network: "mainnet",
              message:
                "Open the authenticated workspace to review this operation, its fees and its effects.",
              reviewUrl: new URL(path, origin).href,
            });
          }
          return read
            ? result(await run(owner, input))
            : await runWorkspaceCommand(owner, name, input, () =>
                run(owner, input),
              );
        } catch (error) {
          return { ...result(publicFailure(error), true), ...scopeChallengeMetadata(error) };
        }
      },
    );
  };
}

export type WorkspaceRegistrar = ReturnType<typeof workspaceRegistrar>;
export const agreementPage = ({ agreementId }: { agreementId: string }) =>
  `/workspace/agreements/${agreementId}`;
export const asOwnerViewer = ({ presence }: Owner) => ({
  workspace: presence.workspace,
  session: presence.session,
  role: "owner" as const,
});
