import { queryOne, type DbExecutor } from "../db/connection.ts";
import { mixedRouting, TenantError, type TenantRouting } from "./protocol.ts";

export type ConditionalTemplateRouting = `conditional:${number}`;
export type TemplateRouting = TenantRouting | ConditionalTemplateRouting;
export type RoutingDecision = {
  template_id: string;
  threshold: number;
  value: number;
};

const MAX_VALUE = 999_999_999;
const templateIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function wholeValue(input: unknown): number | undefined {
  const value =
    typeof input === "string" && /^(0|[1-9][0-9]{0,8})$/.test(input)
      ? Number(input)
      : input;
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_VALUE
    ? value
    : undefined;
}

export function conditionalThreshold(routing: unknown): number | undefined {
  if (
    typeof routing !== "string" ||
    !/^conditional:[1-9][0-9]{0,8}$/.test(routing)
  ) return undefined;
  return Number(routing.slice("conditional:".length));
}

export function conditionalTemplateRouting(input: unknown): ConditionalTemplateRouting {
  const threshold = wholeValue(input);
  if (!threshold) {
    throw new TenantError(
      "invalid_request",
      "Enter a positive, whole-number threshold of up to nine digits.",
      400,
    );
  }
  return `conditional:${threshold}`;
}

export function conditionalDecision(
  templateId: string,
  threshold: number,
  input: unknown,
): RoutingDecision {
  const value = wholeValue(input);
  if (value === undefined) {
    throw new TenantError(
      "invalid_request",
      "Enter the agreement value as a whole number from 0 to 999,999,999.",
      400,
    );
  }
  return { template_id: templateId, threshold, value };
}

export function routingForDecision(decision: RoutingDecision, count: number): TenantRouting {
  if (count < 2) {
    throw new TenantError(
      "invalid_request",
      "Conditional routing needs at least two signer roles.",
      400,
    );
  }
  const ordered = decision.value >= decision.threshold;
  return mixedRouting(Array.from({ length: count }, (_, index) => ordered ? index + 1 : 1));
}

export async function routingDecisionTableExists(database: DbExecutor): Promise<boolean> {
  const row = await queryOne<{ present: boolean }>(
    database,
    "SELECT to_regclass('public.dual_tenant_routing_decisions') IS NOT NULL AS present",
  );
  return row?.present === true;
}

export async function readRoutingDecision(
  database: DbExecutor,
  envelopeId: string,
): Promise<RoutingDecision | undefined> {
  if (!(await routingDecisionTableExists(database))) return undefined;
  const row = await queryOne<RoutingDecision>(
    database,
    "SELECT template_id, threshold, value FROM dual_tenant_routing_decisions WHERE envelope_id = $1",
    [envelopeId],
  );
  return row ?? undefined;
}

export function frozenRoutingDecision(manifest: Buffer): RoutingDecision | undefined {
  const parsed = JSON.parse(manifest.toString("utf8")) as { routing_decision?: unknown };
  const candidate = parsed.routing_decision;
  if (candidate === undefined) return undefined;
  const value = typeof candidate === "object" && candidate !== null
    ? candidate as Partial<RoutingDecision>
    : {};
  if (
    Object.keys(value).length !== 3 ||
    typeof value.template_id !== "string" ||
    !templateIdPattern.test(value.template_id) ||
    typeof value.threshold !== "number" ||
    !wholeValue(value.threshold) ||
    typeof value.value !== "number" ||
    wholeValue(value.value) === undefined
  ) {
    throw new TenantError("mismatch", "The recorded routing decision is invalid.", 409);
  }
  return { template_id: value.template_id, threshold: value.threshold, value: value.value };
}
