import { mutationRoute } from "@/lib/dual-workspace/routes";
import { managedProviderLimits } from "@/lib/managed-provider/http";
import { saveProviderProfile } from "@/lib/managed-provider/relations";

/** The provider workspace's owner sets up or edits its provider profile. */
export async function POST(request: Request) {
  return mutationRoute(request, {
    category: "managed_provider_profile",
    limits: managedProviderLimits("managed-provider-profile", 10),
    run: async ({ body, context, token }) => ({
      body: { profile: await saveProviderProfile(context, token, body) },
    }),
  });
}
