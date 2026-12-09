import { createCardTopupQuote } from "@/lib/dual-workspace/card-topup";
import { clientAddress, NO_STORE, sessionKey } from "@/lib/dual-workspace/http";
import { mutationRoute } from "@/lib/dual-workspace/routes";
import { isSameOriginRequest } from "@/lib/security/same-origin";

export const maxDuration = 60;

export async function POST(request: Request) {
  if (!isSameOriginRequest(request)) {
    return Response.json(
      { error: "This request did not come from this site." },
      { status: 403, headers: NO_STORE },
    );
  }
  return mutationRoute(request, {
    category: "dual_workspace_card_quote",
    limits: ({ token }) => [
      {
        category: "card-quote-ip",
        key: [clientAddress(request)],
        limit: 20,
        windowMs: 60 * 60 * 1000,
      },
      {
        category: "card-quote-session",
        key: [sessionKey(token)],
        limit: 5,
        windowMs: 60 * 60 * 1000,
      },
    ],
    run: async ({ body, context, token }) => ({
      body: { quote: await createCardTopupQuote(context, token, body) },
    }),
  });
}
