import { NextResponse } from "next/server";
import { requireTenantContext } from "@/lib/dual-tenant/context";
import { browserCookie } from "@/lib/dual-tenant/integration-browser";
import { redeemLaunch, unavailable } from "@/lib/dual-tenant/integration";
import {
  integrationLimit,
  closedResponse,
  privateHeaders,
} from "@/lib/dual-tenant/integration-http";
import { resolveAppUrl } from "@/lib/utils/env";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ ticket: string }> },
) {
  try {
    const { ticket } = await params;
    const limited = await integrationLimit(request, "redeem", ticket, 10);
    if (limited) return limited;
    if (
      request.headers.get("sec-fetch-dest") !== "iframe" ||
      request.headers.get("sec-fetch-mode") !== "navigate"
    )
      throw unavailable();
    const app = resolveAppUrl(),
      audience = request.headers.get("origin");
    if (
      !app ||
      new URL(request.url).origin !== new URL(app).origin ||
      audience === new URL(app).origin
    )
      throw unavailable();
    const session = await redeemLaunch(
      requireTenantContext(),
      ticket,
      audience,
    );
    const response = new NextResponse(null, {
      status: 303,
      headers: {
        ...privateHeaders,
        location: new URL("/embed/session/" + session.id, app).toString(),
      },
    });
    response.cookies.set(browserCookie(session.id), session.key, {
      secure: true,
      httpOnly: true,
      sameSite: "none",
      partitioned: true,
      path: "/",
      maxAge: session.maxAge,
    });
    return response;
  } catch (error) {
    return closedResponse(error);
  }
}
