import { createPublicKey } from "node:crypto";
import { NextResponse } from "next/server";
import { briefsEnabled } from "@/lib/agent-briefs/store";
import { proveSender } from "@/lib/dual-tenant/authority";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { getDb } from "@/lib/db/connection";
import {
  SpendError,
  createSpendMandate,
  revokeSpendMandate,
  spendCounts,
} from "@/lib/agent-spend/store";
import { TenantError } from "@/lib/dual-tenant/protocol";

const failure = (error: unknown) => {
  if (error instanceof SpendError)
    throw new TenantError("invalid_request", error.message, error.status);
  throw error;
};
export function GET(request: Request) {
  if (!briefsEnabled())
    return NextResponse.json(
      { error: "Sandbox unavailable." },
      { status: 404 },
    );
  return tenantOwnerRead(request, {
    category: "agent-spend-mandate",
    run: async ({ presence }) => spendCounts(getDb(), presence.workspace.id),
  });
}
export function POST(request: Request) {
  if (!briefsEnabled())
    return NextResponse.json(
      { error: "Sandbox unavailable." },
      { status: 404 },
    );
  return tenantWrite(request, {
    category: "agent-spend-mandate",
    limits: { write: 10 },
    run: async ({ body, presence, context }) => {
      await proveSender(context, presence);
      try {
        if (
          typeof body.buyerPublicKey !== "string" ||
          typeof body.limitMinor !== "number" ||
          typeof body.currency !== "string"
        )
          throw new SpendError(
            400,
            "Provide buyerPublicKey, limitMinor and currency.",
          );
        let publicPem: string;
        try {
          if (
            !body.buyerPublicKey.trim().startsWith("-----BEGIN PUBLIC KEY-----")
          )
            throw Error();
          const k = createPublicKey(body.buyerPublicKey.trim());
          if (k.asymmetricKeyType !== "ed25519") throw Error();
          publicPem = k.export({ type: "spki", format: "pem" }).toString();
        } catch {
          throw new SpendError(
            400,
            "Use the Ed25519 public key from the buyer’s agent card.",
          );
        }
        return {
          mandate: await createSpendMandate(getDb(), {
            workspaceId: presence.workspace.id,
            buyerPublicKey: publicPem,
            limitMinor: body.limitMinor,
            currency: body.currency,
          }),
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
}
export function DELETE(request: Request) {
  if (!briefsEnabled())
    return NextResponse.json(
      { error: "Sandbox unavailable." },
      { status: 404 },
    );
  return tenantWrite(request, {
    category: "agent-spend-revoke",
    limits: { write: 10 },
    run: async ({ body, presence, context }) => {
      await proveSender(context, presence);
      try {
        if (typeof body.authorityId !== "string")
          throw new SpendError(400, "Provide authorityId.");
        return {
          mandate: await revokeSpendMandate(getDb(), {
            workspaceId: presence.workspace.id,
            authorityId: body.authorityId,
          }),
        };
      } catch (error) {
        return failure(error);
      }
    },
  });
}
