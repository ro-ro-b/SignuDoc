import { scopeChallengeMetadata } from "./scope-challenge.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

export function result(data: Record<string, unknown>): CallToolResult {
  return {
    structuredContent: data,
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

export async function domainResult(
  run: () => Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    return result(await run());
  } catch (error) {
    const known =
      error instanceof WorkspaceError || error instanceof TenantError;
    return {
      ...result({
        code: known ? error.code : "unavailable",
        message: known
          ? error.message
          : "SignuDoc could not confirm the result. Read the current state before retrying.",
      }),
      isError: true,
      ...scopeChallengeMetadata(error),
    };
  }
}

export const reading = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};
