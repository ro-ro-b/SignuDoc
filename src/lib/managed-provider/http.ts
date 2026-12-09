import { clientAddress, sessionKey } from "../dual-workspace/http.ts";

// Rate limits shared by the provider console's and the client's routes:
// per address and per workspace session. Connection codes are checked more
// strictly, although each carries 100 random bits.

export function managedProviderLimits(category: string, perMinute = 30) {
  return ({ request, token }: { request: Request; token: string | null }) => [
    {
      category: `${category}-ip`,
      key: [clientAddress(request)],
      limit: perMinute * 3,
      windowMs: 60 * 1000,
    },
    {
      category: `${category}-session`,
      key: [sessionKey(token)],
      limit: perMinute,
      windowMs: 60 * 1000,
    },
  ];
}

export const CODE_LIMITS = managedProviderLimits("managed-provider-code", 10);
