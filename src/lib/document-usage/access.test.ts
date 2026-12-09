import assert from "node:assert/strict";
import { test } from "node:test";
import type { TenantContext } from "../dual-tenant/context.ts";
import { requireUsageContext, usageAvailable } from "./access.ts";

test("file and write routes are Agents-Sandbox only; three Sandbox apps may look up exact digests", () => {
  const app = process.env.SIGNUDOC_APP,
    network = process.env.DUAL_WORKSPACE_NETWORK;
  try {
    for (const value of ["issuance", "agreements", "agents"]) {
      process.env.SIGNUDOC_APP = value;
      process.env.DUAL_WORKSPACE_NETWORK = "sandbox";
      assert.equal(usageAvailable(), value === "agents");
      assert.equal(usageAvailable(true), true);
      process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
      assert.equal(usageAvailable(), false);
      assert.equal(usageAvailable(true), false);
    }
  } finally {
    if (app === undefined) delete process.env.SIGNUDOC_APP;
    else process.env.SIGNUDOC_APP = app;
    if (network === undefined) delete process.env.DUAL_WORKSPACE_NETWORK;
    else process.env.DUAL_WORKSPACE_NETWORK = network;
  }
});
test("both runtime network bindings and explicit session workspace must match", () => {
  function context(tenant: string, workspace: string) {
    return {
      transport: { bases: { network: tenant } },
      workspace: { transport: { bases: { network: workspace } } },
    } as TenantContext;
  }
  requireUsageContext(context("sandbox", "sandbox"), "owner", "owner");
  assert.throws(
    () => requireUsageContext(context("sandbox", "sandbox"), "owner", null),
    /original workspace/,
  );
  assert.throws(
    () =>
      requireUsageContext(
        context("sandbox", "sandbox"),
        "owner",
        "somebody else",
      ),
    /original workspace/,
  );
  assert.throws(
    () => requireUsageContext(context("mainnet", "sandbox"), "owner", "owner"),
    /Sandbox/,
  );
  assert.throws(
    () => requireUsageContext(context("sandbox", "mainnet"), "owner", "owner"),
    /Sandbox/,
  );
});
