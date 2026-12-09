import { tenantWrite } from "@/lib/dual-tenant/http";
import { briefsEnabled } from "@/lib/agent-briefs/store";
import { settleAcceptedBrief } from "@/lib/agent-commerce-settlement/settle-accepted";

export function POST(request: Request) {
  if (!briefsEnabled())
    return Response.json({ error: "Sandbox unavailable." }, { status: 404 });
  return tenantWrite(request, {
    category: "agent-commerce-settlement",
    limits: { write: 3 },
    run: (input) => settleAcceptedBrief(input),
  });
}
