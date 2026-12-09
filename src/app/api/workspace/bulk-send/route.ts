import { createBulkSendBatch } from "@/lib/dual-tenant/bulk-send";
import { tenantWrite } from "@/lib/dual-tenant/http";

/** Save an immutable owner-confirmed 2–10 row plan. Returns pending, never local approval. */
export async function POST(request: Request) {
  return tenantWrite(request, {
    category: "dual_bulk_create",
    limits: { write: 6 },
    maxBodyBytes: 128 * 1024,
    run: async ({ context, presence, body }) => {
      return {
        batch: await createBulkSendBatch(context, presence, {
          confirm: body.confirm,
          idempotencyKey: body.idempotencyKey,
          templateId: body.templateId,
          expiresInDays: body.expiresInDays,
          rows: body.rows,
        }),
      };
    },
  });
}
