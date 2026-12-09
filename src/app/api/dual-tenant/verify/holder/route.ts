import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/connection";
import { confirmsHolderReceipt } from "@/lib/dual-tenant/publish";
import { logRouteError } from "@/lib/security/logging";

const OBJECT_ID = /^[0-9a-f]{24}$/;
const SHA256 = /^[0-9a-f]{64}$/;

function input(value: unknown): { objectId: string; receiptSha256: string } | null {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 2 ||
    !Object.hasOwn(value, "objectId") || !Object.hasOwn(value, "receiptSha256")
  ) return null;
  const { objectId, receiptSha256 } = value as Record<string, unknown>;
  return typeof objectId === "string" && typeof receiptSha256 === "string" &&
    OBJECT_ID.test(objectId) && SHA256.test(receiptSha256)
    ? { objectId, receiptSha256 }
    : null;
}

// A same-origin read-only confirmation. It is intentionally an oracle for
// neither references nor receipt contents: every invalid, absent or wrong
// request has the same `{ confirmed: false }` response.
export async function POST(request: Request) {
  const body = input(await request.json().catch(() => null));
  try {
    const confirmed = body
      ? await confirmsHolderReceipt(getDb(), body.objectId, body.receiptSha256)
      : false;
    return NextResponse.json(
      { confirmed },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    logRouteError(error, {
      category: "dual_tenant_holder_verify",
      message: "Holder receipt confirmation could not be read.",
      path: new URL(request.url).pathname,
    });
    return NextResponse.json(
      { error: "Receipt confirmation is temporarily unavailable." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
}
