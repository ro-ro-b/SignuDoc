import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

test("Mainnet forwards scoped progress, quote operations and holder lookup routes", async (t) => {
  const previous = process.env.DUAL_WORKSPACE_NETWORK;
  process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
  t.after(() => {
    if (previous === undefined) delete process.env.DUAL_WORKSPACE_NETWORK;
    else process.env.DUAL_WORKSPACE_NETWORK = previous;
  });
  const source = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "next/server") return next("next/server.js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const { proxy } = await import("../../proxy.ts");
  const { NextRequest } = await import("next/server");
  const holderPath = "https://workspace.example.test/api/dual-tenant/verify/version-status";
  assert.equal((await proxy(new NextRequest(holderPath, { method: "POST" }))).headers.get("x-middleware-next"), "1");
  assert.equal((await proxy(new NextRequest(holderPath + "/list"))).status, 404);
  const jobs = "https://workspace.example.test/api/workspace/jobs";
  const id = "51ad12c9-6d51-4f55-875d-51fa2fb19494";
  for (const [url, method] of [[jobs, "GET"], [jobs + "/" + id, "POST"], [jobs + "/" + id + "/invoice", "GET"]]) {
    const response = await proxy(new NextRequest(url!, { method }));
    assert.equal(response.headers.get("x-middleware-next"), "1");
  }
  for (const path of ["/export-all", "/" + id + "/unknown"]) {
    assert.equal((await proxy(new NextRequest(jobs + path))).status, 404);
  }
  const origin = "https://workspace.example.test/api/workspace/progress/";
  for (const path of ["agreements", "jobs"]) {
    const response = await proxy(
      new NextRequest(origin + path + "/00000000-0000-4000-8000-000000000000"),
    );
    assert.equal(response.headers.get("x-middleware-next"), "1");
    assert.equal((await proxy(new NextRequest(origin + path))).status, 404);
  }
  const unknown = await proxy(new NextRequest(origin + "unknown"));
  assert.equal(unknown.status, 404);
});
