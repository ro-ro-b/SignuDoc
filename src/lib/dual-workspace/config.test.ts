import assert from "node:assert/strict";
import { test } from "node:test";

import {
  consoleUrlFor,
  DEFAULT_CONSOLE_URL_TEMPLATE,
  readWorkspaceMode,
} from "./config.ts";
import { DUAL_IDENTITY_ORIGIN, DUAL_SANDBOX_ORIGIN } from "./protocol.ts";
import { workspaceCookieName } from "./session.ts";

const SECRET = "a-long-auth-secret-0123456789-abcdefghijklmnop";

const deployed = {
  APP_URL: "https://sign.example.com",
  BETTER_AUTH_SECRET: SECRET,
  NODE_ENV: "production",
};

test("on by default, talking to Dual's own hosts", () => {
  const mode = readWorkspaceMode(deployed);

  assert.equal(mode.state, "on");
  assert.ok(mode.state === "on");
  assert.deepEqual(mode.config.bases, {
    identity: DUAL_IDENTITY_ORIGIN,
    network: "sandbox",
    sandbox: DUAL_SANDBOX_ORIGIN,
  });
  assert.equal(mode.config.fqdnSuffix, "sign.example.com");
  assert.equal(mode.config.secureCookies, true);
  assert.equal(mode.config.standIn, false);
  assert.equal(mode.config.consoleUrlTemplate, DEFAULT_CONSOLE_URL_TEMPLATE);
});

test("Mainnet is explicitly selected, has a distinct key, and leaves the Sandbox origin intact", () => {
  const settings = { ...deployed, DUAL_WORKSPACE_SECRET: SECRET };
  const sandbox = readWorkspaceMode(settings);
  const mainnet = readWorkspaceMode({ ...settings, DUAL_WORKSPACE_NETWORK: "mainnet" });
  assert.ok(sandbox.state === "on" && mainnet.state === "on");
  assert.equal(mainnet.config.bases.network, "mainnet");
  assert.equal(mainnet.config.bases.sandbox, DUAL_SANDBOX_ORIGIN);
  assert.notEqual(sandbox.config.keyId, mainnet.config.keyId);
  assert.equal(readWorkspaceMode({ ...deployed, DUAL_WORKSPACE_NETWORK: "mainnet" }).state, "invalid");
  assert.equal(readWorkspaceMode({ ...settings, DUAL_WORKSPACE_NETWORK: "https://untrusted.example" }).state, "invalid");
});

test("local Sandbox product ports share one cookie per installation key", () => {
  const local = {
    ...deployed,
    SIGNUDOC_LOCAL_INSTALL: "1",
    DUAL_WORKSPACE_SECRET: SECRET,
  };
  const products = {
    issuance: 3000,
    agreements: 3001,
    agents: 3002,
  };
  const cookieNames = Object.entries(products).map(([app, port]) => {
    const mode = readWorkspaceMode({
      ...local,
      APP_URL: `http://127.0.0.1:${port}`,
      SIGNUDOC_APP: app,
    });
    assert.ok(mode.state === "on");
    const cookieName = workspaceCookieName(mode.config);
    assert.equal(cookieName, `signudoc-dual-${mode.config.keyId}`);
    return cookieName;
  });
  assert.equal(new Set(cookieNames).size, 1);

  const separate = readWorkspaceMode({
    ...local,
    APP_URL: "http://127.0.0.1:3002",
    DUAL_WORKSPACE_SECRET: "separate-local-installation-workspace-key",
  });
  assert.ok(separate.state === "on");
  assert.notEqual(workspaceCookieName(separate.config), cookieNames[0]);
});

test("the local Sandbox cookie scope leaves hosted, Mainnet and ordinary local cookies intact", () => {
  const settings = { ...deployed, DUAL_WORKSPACE_SECRET: SECRET };
  const hosted = readWorkspaceMode({ ...settings, SIGNUDOC_LOCAL_INSTALL: "1" });
  const local = readWorkspaceMode({ ...settings, APP_URL: "http://127.0.0.1:3000" });
  const mainnet = readWorkspaceMode({
    ...settings,
    APP_URL: "http://127.0.0.1:3000",
    DUAL_WORKSPACE_NETWORK: "mainnet",
    SIGNUDOC_LOCAL_INSTALL: "1",
  });
  assert.ok(hosted.state === "on" && local.state === "on" && mainnet.state === "on");
  assert.equal(workspaceCookieName(hosted.config), "__Host-signudoc-dual");
  assert.equal(workspaceCookieName(local.config), "signudoc-dual");
  assert.equal(workspaceCookieName(mainnet.config), "signudoc-dual");
});

test("switched off, nothing is read", () => {
  for (const value of ["0", "off", "false", "OFF"]) {
    assert.deepEqual(
      readWorkspaceMode({ ...deployed, DUAL_WORKSPACES: value }),
      {
        state: "off",
      },
    );
  }
});

test("the session key never is the auth secret, and a dedicated one wins", () => {
  const derived = readWorkspaceMode(deployed);
  const dedicated = readWorkspaceMode({
    ...deployed,
    DUAL_WORKSPACE_SECRET: "x".repeat(40),
  });

  assert.ok(derived.state === "on" && dedicated.state === "on");
  assert.notEqual(derived.config.keyId, dedicated.config.keyId);
  assert.equal(derived.config.key.toString("utf8").includes(SECRET), false);
});

test("missing or wrong settings make the mode invalid instead of half-working", () => {
  const short = readWorkspaceMode({
    ...deployed,
    DUAL_WORKSPACE_SECRET: "short",
  });
  const noSecret = readWorkspaceMode({
    APP_URL: "https://sign.example.com",
    NODE_ENV: "production",
  });
  const badValue = readWorkspaceMode({ ...deployed, DUAL_WORKSPACES: "maybe" });

  assert.equal(short.state, "invalid");
  assert.equal(noSecret.state, "invalid");
  assert.equal(badValue.state, "invalid");
});

test("the Advanced view opens Dual Console at the organization's own path", () => {
  const mode = readWorkspaceMode(deployed);

  assert.ok(mode.state === "on");
  assert.equal(
    DEFAULT_CONSOLE_URL_TEMPLATE,
    "https://console.dual.network/{organization_id}",
  );
  assert.equal(
    consoleUrlFor(mode.config, "6aafb4630b597dfef445a99b"),
    "https://console.dual.network/6aafb4630b597dfef445a99b",
  );
});

test("Dual Console links stay first-party and name the organization", () => {
  const custom = readWorkspaceMode({
    ...deployed,
    DUAL_CONSOLE_ORG_URL:
      "https://console.dual.network/{organization_id}?platform=sandbox",
  });

  assert.ok(custom.state === "on");
  assert.equal(
    consoleUrlFor(custom.config, "6aafb4630b597dfef445a99b"),
    "https://console.dual.network/6aafb4630b597dfef445a99b?platform=sandbox",
  );

  for (const link of [
    "https://evil.example/{organization_id}",
    "http://console.dual.network/{organization_id}",
    "https://console.dual.network/no-placeholder",
    "https://console.dual.network.evil.example/{organization_id}",
  ]) {
    assert.equal(
      readWorkspaceMode({ ...deployed, DUAL_CONSOLE_ORG_URL: link }).state,
      "invalid",
      link,
    );
  }
});

test("a stand-in is only for a build run on this machine", () => {
  const local = readWorkspaceMode({
    APP_URL: "http://localhost:3100",
    BETTER_AUTH_SECRET: SECRET,
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:3199",
    NODE_ENV: "production",
  });

  assert.ok(local.state === "on");
  assert.deepEqual(local.config.bases, {
    identity: "http://127.0.0.1:3199/identity",
    mainnet: "http://127.0.0.1:3199/mainnet",
    network: "sandbox",
    sandbox: "http://127.0.0.1:3199/sandbox",
  });
  assert.equal(local.config.secureCookies, false);
  assert.equal(local.config.fqdnSuffix, "signudoc.test");

  // A deployed site never talks to anything but Dual.
  assert.equal(
    readWorkspaceMode({
      ...deployed,
      DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:3199",
    }).state,
    "invalid",
  );
  assert.equal(
    readWorkspaceMode({
      APP_URL: "http://localhost:3100",
      BETTER_AUTH_SECRET: SECRET,
      DUAL_WORKSPACE_STAND_IN_URL: "http://evil.example",
      NODE_ENV: "production",
    }).state,
    "invalid",
  );
});

test("an organization's domain suffix must be a domain", () => {
  const custom = readWorkspaceMode({
    ...deployed,
    DUAL_WORKSPACE_FQDN_SUFFIX: "Workspaces.Example.com",
  });

  assert.ok(custom.state === "on");
  assert.equal(custom.config.fqdnSuffix, "workspaces.example.com");
  assert.equal(
    readWorkspaceMode({
      ...deployed,
      DUAL_WORKSPACE_FQDN_SUFFIX: "not a domain",
    }).state,
    "invalid",
  );
});

test("existing Sandbox organisation connection is enabled by the loopback installer", () => {
  const optedIn = { ...deployed, SIGNUDOC_LOCAL_INSTALL: "1" };
  const local = readWorkspaceMode({ ...optedIn, APP_URL: "http://127.0.0.1:4101" });
  const hosted = readWorkspaceMode(optedIn);
  const ordinary = readWorkspaceMode({ ...deployed, APP_URL: "http://127.0.0.1:4101" });
  const mainnet = readWorkspaceMode({
    ...optedIn, APP_URL: "http://127.0.0.1:4101", DUAL_WORKSPACE_NETWORK: "mainnet",
    DUAL_WORKSPACE_SECRET: SECRET,
  });
  assert.ok(local.state === "on" && hosted.state === "on" && ordinary.state === "on" && mainnet.state === "on");
  assert.equal(local.config.sandboxOrganizationConnection, true);
  assert.equal(hosted.config.sandboxOrganizationConnection, undefined);
  assert.equal(ordinary.config.sandboxOrganizationConnection, undefined);
  assert.equal(mainnet.config.sandboxOrganizationConnection, undefined);
});
