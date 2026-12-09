import { handleProductMcp } from "@/lib/product-mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(request: Request) {
  return handleProductMcp(request, true);
}
export {
  POST as GET,
  POST as HEAD,
  POST as OPTIONS,
  POST as PUT,
  POST as DELETE,
  POST as PATCH,
};
