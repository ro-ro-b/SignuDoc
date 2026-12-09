import {
  issuerDeclarationSchema,
  issuerScope,
  sandboxIssuer,
} from "../../../../public/verify/statement/issuer-directory.mjs";

// Public declaration for the fictional First Quote Studio Sandbox issuer.
// An enrolled institution publishes its own declaration on its official domain.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(
    {
      schema: issuerDeclarationSchema,
      issuer: sandboxIssuer.name,
      network: sandboxIssuer.network,
      wallet: sandboxIssuer.wallet,
      scope: issuerScope,
      validFrom: sandboxIssuer.validFrom,
      validUntil: sandboxIssuer.validUntil,
      status: sandboxIssuer.status,
    },
    {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    },
  );
}
