import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  evaluateWorkPlan,
  validateWorkFacts,
  workLimits,
  WorkValidationError,
  type WorkFact,
  type WorkPlan,
} from "../agent-workbench/model.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult, reading } from "./result.ts";

const checkId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const fact = z.strictObject({
  checkId,
  value: z
    .string()
    .max(workLimits.value)
    .describe(
      "Use the check's stated unit. Supply numbers as plain decimals and dates as YYYY-MM-DD.",
    ),
  source: z.string().max(workLimits.source),
});
const factsSchema = z.array(fact).max(workLimits.checks);

function describeEvaluation(plan: WorkPlan, facts: WorkFact[]) {
  const evaluation = evaluateWorkPlan(plan, facts);
  const { pass, attention, missing } = evaluation.counts;
  const total = evaluation.findings.length;
  const summary = [`${pass} of ${total} checks met the supplied rules.`];
  if (attention) {
    summary.push(
      `${attention} ${attention === 1 ? "check needs" : "checks need"} attention.`,
    );
  }
  if (missing) {
    summary.push(
      `A value or source is missing for ${missing} ${missing === 1 ? "check" : "checks"}.`,
    );
  }
  return { ...evaluation, summary: summary.join(" ") };
}

export function registerWorkPlanPreviewTool(
  server: McpServer,
  authorize: (scope: "workspace:read") => Promise<unknown>,
) {
  server.registerTool(
    "preview_work_plan",
    {
      title: "Preview work plan",
      description:
        "Compare supplied facts with an owner-authored plan to see what passes, needs attention, or needs evidence. Each fact contains one value and a caller-supplied source reference. Optionally replace selected facts for a what-if comparison. Requires workspace:read. Results are calculated for this call only. Verify cited materials separately.",
      annotations: { ...reading, openWorldHint: false },
      inputSchema: z.strictObject({
        plan: z.strictObject({
          name: z.string().min(1).max(workLimits.name),
          question: z.string().min(1).max(workLimits.question),
          checks: z
            .array(
              z.strictObject({
                id: checkId,
                label: z.string().min(1).max(workLimits.label),
                kind: z.enum([
                  "at_most",
                  "at_least",
                  "equals",
                  "present",
                  "on_or_before",
                ]),
                expected: z
                  .string()
                  .max(workLimits.value)
                  .optional()
                  .describe(
                    "Required except for present. Use a plain decimal for numeric limits and YYYY-MM-DD for dates.",
                  ),
                unit: z.string().max(workLimits.unit).optional(),
              }),
            )
            .min(1)
            .max(workLimits.checks),
        }),
        facts: factsSchema.describe(
          "Supply at most one fact per check. An empty list checks the plan for missing evidence.",
        ),
        revisedFacts: factsSchema
          .min(1)
          .optional()
          .describe(
            "Replace facts with matching check IDs for the what-if. All other facts carry over.",
          ),
      }),
    },
    ({ plan, facts, revisedFacts }) =>
      domainResult(async () => {
        await authorize("workspace:read");
        try {
          const current = describeEvaluation(plan, facts);
          let whatIf = null;
          if (revisedFacts) {
            const replacements = validateWorkFacts(revisedFacts, plan);
            const replacedIds = new Set(
              replacements.map(({ checkId }) => checkId),
            );
            const revised = describeEvaluation(plan, [
              ...facts.filter(({ checkId }) => !replacedIds.has(checkId)),
              ...replacements,
            ]);
            whatIf = { ...revised, revisedCheckIds: [...replacedIds] };
          }
          return {
            current,
            whatIf,
            evidenceLimit:
              "This preview compares supplied values with supplied rules. Source references come from the caller and require separate verification. Results are calculated for this call only.",
          };
        } catch (error) {
          if (error instanceof WorkValidationError)
            throw new TenantError("invalid_request", error.message, 400);
          throw error;
        }
      }),
  );
}
