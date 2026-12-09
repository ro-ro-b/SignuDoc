import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
export type RequestDraft = {
  title: string;
  request: string;
  sellerName: string;
  sellerEmail: string;
  deliverable: string;
  criteria: string;
  deadline: string;
  pricing: "paid" | "unpaid";
  workflow?: DeclarativeWorkflow;
};
export type DeclarativeField = {
  name: string;
  type: "string" | "number" | "boolean";
  required?: boolean;
};
export type DeclarativeWorkflow = {
  receiptVisibility?: "fingerprint";
  definition: {
    version: 1;
    id: string;
    title: string;
    revision?: number;
    allowClarification?: boolean;
    allowCorrections?: boolean;
    inputs: DeclarativeField[];
    outputs: DeclarativeField[];
    assertions: Array<
      | {
          kind: "equals_input" | "different_from_input";
          output: string;
          input: string;
        }
      | {
          kind: "equals_literal";
          output: string;
          value: string | number | boolean;
        }
      | {
          kind: "subtract";
          output: string;
          minuend: string;
          subtrahend: string;
        }
    >;
  };
  inputs: Record<string, string | number | boolean>;
};
export const origin: string;
export function checkedDraft(input: unknown, complete?: boolean): RequestDraft;
export function checkedWorkflow(
  input: unknown,
): DeclarativeWorkflow | undefined;
export function encodeRequestDraft(input: unknown): string;
export function decodeRequestDraft(value: string): RequestDraft;
export function registerRequestDraftTool(
  server: McpServer,
  zod: typeof z,
  installationOrigin?: string,
): void;
