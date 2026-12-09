import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  analyzeReviewBatch,
  importReviewBatch,
  previewRateRevision,
  ReviewValidationError,
  type ReviewAnalysis,
} from "../agent-reviews/analysis.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult, reading } from "./result.ts";

function figures(result: ReviewAnalysis) {
  return {
    shipments: result.shipmentCount,
    charges: result.chargeCount,
    disputedCharges: result.disputedRows.length,
    disputeCents: result.disputeCents,
    missingRates: result.unratedRows.length,
    largestRateExposure: result.highestImpactAssumption,
  };
}

export function registerFreightReviewTool(
  server: McpServer,
  authorize: (scope: "workspace:read") => Promise<unknown>,
) {
  server.registerTool(
    "preview_freight_review",
    {
      description:
        "Check caller-supplied freight and rate CSVs in AUD. Optionally try a dated replacement rate and see the affected charges. Uses no saved workspace records and saves no review, rule or watch. CSV references are user-provided evidence.",
      annotations: { ...reading, openWorldHint: false },
      inputSchema: z.strictObject({
        carrier: z.string().min(1).max(160),
        shipmentsCsv: z.string().min(1).max(400000),
        ratesCsv: z.string().min(1).max(400000),
        revision: z
          .strictObject({
            lane: z.string(),
            chargeType: z.string(),
            amountCents: z.number().int().nonnegative(),
            effectiveFrom: z.string(),
            reference: z.string().optional(),
          })
          .optional(),
        offset: z.number().int().min(0).max(5000).default(0),
        limit: z.number().int().min(1).max(50).default(10),
      }),
    },
    ({ revision, offset, limit, ...files }) =>
      domainResult(async () => {
        await authorize("workspace:read");
        try {
          const batch = importReviewBatch({
            ...files,
            label: "Agent freight review",
          });
          const current = analyzeReviewBatch(batch);
          const change =
            revision && previewRateRevision(batch, revision, current);
          const rows = change ? change.affectedRows : current.disputedRows;
          return {
            currency: "AUD",
            current: figures(current),
            preview: change ? figures(change.preview) : null,
            changeCents: change?.disputeDeltaCents ?? null,
            rowType: change ? "charges_with_changed_rates" : "disputed_charges",
            rows: rows.slice(offset, offset + limit),
            rowCount: rows.length,
            nextOffset: offset + limit < rows.length ? offset + limit : null,
          };
        } catch (error) {
          if (error instanceof ReviewValidationError)
            throw new TenantError("invalid_request", error.message, 400);
          throw error;
        }
      }),
  );
}
