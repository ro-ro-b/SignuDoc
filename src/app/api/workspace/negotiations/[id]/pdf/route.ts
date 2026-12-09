import { tenantRead } from "@/lib/dual-tenant/http";
import { workOrderPdf } from "@/lib/negotiations/work-orders";
export async function GET(
  request: Request,
  route: { params: Promise<{ id: string }> },
) {
  const { id } = await route.params;
  const version = Number(new URL(request.url).searchParams.get("version"));
  return tenantRead(request, {
    category: "work_order_pdf",
    run: async ({ context, presence }) => {
      const bytes = await workOrderPdf(context, presence, id, version);
      return new Response(new Uint8Array(bytes), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'inline; filename="work-order.pdf"',
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
  });
}
