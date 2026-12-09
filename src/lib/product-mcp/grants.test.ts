import assert from "node:assert/strict";
import { test } from "node:test";
import { workspaceMcpInstallation } from "./grants.ts";

test("agent access requires an enabled workspace with a canonical secure installation", () => {
  const valid = {
    APP_URL: "https://provider.example",
    DUAL_WORKSPACE_SECRET: "test-only-workspace-credential-over-32-characters",
    DUAL_WORKSPACE_NETWORK: "sandbox",
  };
  assert.deepEqual(workspaceMcpInstallation(valid), {
    origin: valid.APP_URL,
    network: "sandbox",
  });
  for (const APP_URL of [
    "",
    "http://provider.example",
    "https://user@provider.example",
    "https://provider.example/other",
    "https://provider.example/?q=value",
  ]) {
    assert.equal(workspaceMcpInstallation({ ...valid, APP_URL }), null);
  }
  assert.equal(
    workspaceMcpInstallation({ ...valid, DUAL_WORKSPACES: "off" }),
    null,
  );
  assert.equal(
    workspaceMcpInstallation({ ...valid, DUAL_WORKSPACE_SECRET: "short" }),
    null,
  );
  assert.equal(
    workspaceMcpInstallation({ ...valid, DUAL_WORKSPACE_NETWORK: "other" }),
    null,
  );
  assert.deepEqual(
    workspaceMcpInstallation({ ...valid, DUAL_WORKSPACE_NETWORK: "mainnet" }),
    { origin: valid.APP_URL, network: "mainnet" },
  );
  assert.deepEqual(
    workspaceMcpInstallation({ ...valid, APP_URL: "http://127.0.0.1:4001" }),
    { origin: "http://127.0.0.1:4001", network: "sandbox" },
  );
  assert.equal(
    workspaceMcpInstallation({
      ...valid,
      APP_URL: "http://127.0.0.1:4001",
      VERCEL: "1",
    }),
    null,
  );
});
