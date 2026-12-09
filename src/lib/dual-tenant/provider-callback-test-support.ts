import { registerHooks } from "node:module";
import type { TestContext } from "node:test";

import { resumeProviderSigning as resume } from "../provider-signing.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import type { SigningProvider } from "../services/signing-providers.ts";
import {
  buildVerificationCookieValue,
  verificationCookieName,
} from "../signer-checks.ts";
import { replaceTenantSeamsForTests, type TenantContext } from "./context.ts";

export { ProviderSigningError } from "../provider-signing.ts";

// The selected provider session uses a local Smart-ID adapter and test trust
// roots while the request goes through the application's HTTP handler.
const fixtures = new Map<string, SigningProvider>();

export function useProviderFixture(
  t: TestContext,
  session: string,
  provider: SigningProvider,
) {
  fixtures.set(session, provider);
  t.after(() => {
    fixtures.delete(session);
  });
}

export function resumeProviderSigning(
  id: string,
  query: URLSearchParams,
  options: Parameters<typeof resume>[2],
) {
  const fixture = fixtures.get(id);
  return resume(
    id,
    query,
    fixture ? { ...options, resolveProvider: () => fixture } : options,
  );
}

/** Run the same post-response callbacks a Next route registered, with a local Dual peer. */
export async function providerCallbacks(t: TestContext, c: TenantContext) {
  const source = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier === "./provider-signing.ts" ||
        specifier === "@/lib/provider-signing"
      ) {
        return next(import.meta.url, context);
      }
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { workAsyncStorage } =
    await import("next/dist/server/app-render/work-async-storage.external.js");
  const { workUnitAsyncStorage } =
    await import("next/dist/server/app-render/work-unit-async-storage.external.js");
  const callbacks: Array<() => Promise<void>> = [];
  t.mock.method(workAsyncStorage, "getStore", () => ({
    afterContext: { after: (fn: () => Promise<void>) => callbacks.push(fn) },
  }));
  t.mock.method(workUnitAsyncStorage, "getStore", () => ({ type: "request" }));
  replaceTenantSeamsForTests({
    fetch: c.transport.fetch,
    now: c.now,
    sleep: c.sleep,
    settleDelaysMs: c.settleDelaysMs,
    email: c.email,
    storage: c.storage,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  return callbacks;
}

export function providerRequest(
  url: URL,
  token: string,
  method: "GET" | "POST" = "GET",
  verified = true,
) {
  const hash = hashOpaqueToken(token);
  const cookie = verified
    ? verificationCookieName(hash) +
      "=" +
      buildVerificationCookieValue(hash, ["email_code"]).value
    : "";
  return new Request(url, { method, headers: { cookie, origin: url.origin } });
}
