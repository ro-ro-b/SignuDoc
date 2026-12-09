import { z } from "zod";
import { reviewResponse } from "@/lib/agent-reviews/http-response";
import {
  importReviewBatch,
  ReviewValidationError,
  validateRateRule,
} from "@/lib/agent-reviews/analysis";
import {
  adoptStandingReviewRule,
  configureReviewWatch,
  disableStandingReviewRule,
  importStoredReview,
  listStoredReviews,
  previewStoredReview,
  readStoredReview,
  saveReviewCorrection,
  undoReviewCorrection,
} from "@/lib/agent-reviews/store";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { currentSignuDocApp } from "@/lib/signudoc-app";

export const dynamic = "force-dynamic";

const id = z.uuid();
const version = z.number().int().min(1).max(2_147_483_647);
const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const carrier = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .refine((value) => !/[\r\n\t]/.test(value) && !value.includes("\0"));
const workspaceScope = { expectedWorkspaceId: z.string().min(1).max(160) };
const preview = { batchId: id, expectedVersion: version, rate: z.unknown() };
const previewToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const command = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("import"),
    ...workspaceScope,
    requestId: id,
    label: z.string(),
    carrier,
    shipmentsCsv: z.string(),
    ratesCsv: z.string(),
  }),
  z.object({ action: z.literal("preview"), ...workspaceScope, ...preview }),
  z.object({
    action: z.literal("save"),
    ...workspaceScope,
    ...preview,
    requestId: id,
    previewToken,
    saveForFuture: z.literal(false).optional(),
  }),
  z.object({
    action: z.literal("undo"),
    ...workspaceScope,
    batchId: id,
    expectedVersion: version,
    requestId: id,
  }),
  z.object({
    action: z.literal("adopt"),
    ...workspaceScope,
    batchId: id,
    expectedVersion: version,
    requestId: id,
    previewToken,
  }),
  z.object({
    action: z.literal("disable-rule"),
    ...workspaceScope,
    requestId: id,
    sourceBatchId: id,
    sourceVersion: version,
  }),
  z.object({
    action: z.literal("watch"),
    ...workspaceScope,
    requestId: id,
    carrier,
    expectedVersion: z.number().int().min(0).max(2_147_483_647),
    status: z.enum(["active", "paused", "disabled"]),
    thresholdCents: cents,
    budgetCents: cents,
  }),
]);

function requireWorkspace(expected: string | null, actual: string) {
  if (expected !== actual) {
    throw new TenantError(
      "conflict",
      "Open the freight review in the workspace you are signed in to.",
      409,
    );
  }
}

function available() {
  return (
    currentSignuDocApp() === "agents" &&
    (process.env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox") ===
      "sandbox"
  );
}

export function GET(request: Request) {
  if (!available()) return new Response(null, { status: 404 });
  return reviewResponse(
    tenantOwnerRead(request, {
      category: "freight_review_read",
      async run({ context, presence }) {
        const params = new URL(request.url).searchParams;
        requireWorkspace(
          params.get("expectedWorkspaceId"),
          presence.workspace.id,
        );
        const batchId = params.get("batchId");
        const revision = params.get("version");
        if (batchId === null && revision === null) {
          return listStoredReviews(context.database, presence.workspace);
        }
        if (
          batchId === null ||
          !id.safeParse(batchId).success ||
          (revision !== null && !version.safeParse(Number(revision)).success)
        ) {
          throw new TenantError(
            "not_found",
            "This review is unavailable.",
            404,
          );
        }
        return {
          review: await readStoredReview(
            context.database,
            presence.workspace,
            batchId,
            revision === null ? undefined : Number(revision),
          ),
        };
      },
    }),
  );
}

export function POST(request: Request) {
  if (!available()) return new Response(null, { status: 404 });
  return reviewResponse(
    tenantWrite(request, {
      category: "freight_review_write",
      maxBodyBytes: 3_000_000,
      async run({ body, context, presence: { workspace } }) {
        const parsed = command.safeParse(body);
        if (!parsed.success) {
          throw new TenantError(
            "invalid_request",
            "Check the required freight review settings and try again.",
            400,
          );
        }
        const { expectedWorkspaceId, ...input } = parsed.data;
        requireWorkspace(expectedWorkspaceId, workspace.id);
        try {
          switch (input.action) {
            case "import":
              return {
                review: await importStoredReview(context, workspace, {
                  requestId: input.requestId,
                  batch: importReviewBatch(input),
                }),
              };
            case "preview":
              return previewStoredReview(context, workspace, {
                ...input,
                rate: validateRateRule(input.rate),
              });
            case "save":
              return {
                review: await saveReviewCorrection(context, workspace, {
                  batchId: input.batchId,
                  expectedVersion: input.expectedVersion,
                  requestId: input.requestId,
                  previewToken: input.previewToken,
                  rate: validateRateRule(input.rate),
                }),
              };
            case "undo":
              return {
                review: await undoReviewCorrection(context, workspace, input),
              };
            case "adopt":
              return {
                rule: await adoptStandingReviewRule(context, workspace, input),
              };
            case "disable-rule":
              return {
                rule: await disableStandingReviewRule(
                  context,
                  workspace,
                  input,
                ),
              };
            case "watch":
              return {
                watch: await configureReviewWatch(context, workspace, input),
              };
          }
        } catch (error) {
          if (error instanceof ReviewValidationError) {
            throw new TenantError("invalid_request", error.message, 400);
          }
          throw error;
        }
      },
    }),
  );
}
