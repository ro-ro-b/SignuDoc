import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantOwnerRead } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { withCurrentJobApproval } from "@/lib/job-handoff/booking";
import {
  readCurrentInternalInvoice,
  renderInternalInvoiceCsv,
  renderInternalInvoicePdf,
} from "@/lib/job-handoff/invoice";

export const maxDuration = 60;

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return tenantOwnerRead(request, {
    category: "workspace_invoice_download",
    run: async ({ context, presence }) => {
      const format = new URL(request.url).searchParams.get("format");
      if (format !== "pdf" && format !== "csv") {
        throw new TenantError("invalid_request", "Choose PDF or CSV.", 400);
      }
      return withCurrentJobApproval(
        withTenantWorkDeadline(context, context.now() + 45_000),
        presence,
        id,
        async ({ tx, evidence, current }) => {
          const invoice = await readCurrentInternalInvoice(
            tx,
            evidence,
            current,
          );
          const body =
            format === "csv"
              ? renderInternalInvoiceCsv(invoice)
              : Uint8Array.from(await renderInternalInvoicePdf(invoice));
          const filename = `${invoice.evidence.receipt.businessRef}-invoice.${format}`;
          return new Response(body, {
            headers: {
              "cache-control": "private, no-store",
              "content-disposition": `attachment; filename="${filename}"`,
              "content-type":
                format === "csv"
                  ? "text/csv; charset=utf-8"
                  : "application/pdf",
              "x-content-type-options": "nosniff",
            },
          });
        },
      );
    },
  });
}
