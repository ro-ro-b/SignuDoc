import { readContractRegister } from "@/lib/dual-contracts/register";
import { tenantRead } from "@/lib/dual-tenant/http";

// The signed agreement register: the workspace's signed agreements whose
// records are published, newest first, and every open obligation and
// renewal by due date. For the owner and for teammates Dual vouches for.
//   ?q=words      agreements whose title contains them
//   ?q=SDT-…      the agreement with exactly that reference

export async function GET(request: Request) {
  return tenantRead(request, {
    category: "dual_contract_register",
    run: async ({ context, presence }) => ({
      register: await readContractRegister(
        context.database,
        presence.workspace.id,
        new URL(request.url).searchParams.get("q"),
      ),
    }),
  });
}
