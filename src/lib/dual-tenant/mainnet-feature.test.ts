import assert from "node:assert/strict";
import test from "node:test";

import { DUAL_IDENTITY_ORIGIN, DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import { TenantError } from "./protocol.ts";
import { requireSandboxFeature, workspaceNetworkName } from "./mainnet-feature.ts";

const sandbox = {
  transport: { bases: { identity: DUAL_IDENTITY_ORIGIN, sandbox: DUAL_SANDBOX_ORIGIN } },
};
const mainnet = {
  transport: {
    bases: {
      identity: DUAL_IDENTITY_ORIGIN,
      mainnet: "https://api.dual.network",
      network: "mainnet" as const,
      sandbox: DUAL_SANDBOX_ORIGIN,
    },
  },
};

test("ancillary workspace policies fail closed on Mainnet but preserve Sandbox operation", () => {
  assert.doesNotThrow(() => requireSandboxFeature(sandbox, "Bulk sending"));
  assert.throws(
    () => requireSandboxFeature(mainnet, "Bulk sending"),
    (error: unknown) =>
      error instanceof TenantError &&
      error.code === "not_ready" &&
      error.message.includes("approved fee review"),
  );
  assert.equal(workspaceNetworkName(sandbox), "Dual Sandbox");
  assert.equal(workspaceNetworkName(mainnet), "Dual Mainnet");
});
