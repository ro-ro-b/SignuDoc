import assert from "node:assert/strict";
import { test } from "node:test";
import { callTenantDual, type TenantTransport } from "./client.ts";
import {
  DUAL_IDENTITY_ORIGIN,
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
} from "../dual-workspace/protocol.ts";

test("an unapproved Mainnet transport can read but cannot create a key, template or action, or revoke a key", async () => {
  const requests: Request[] = [];
  const transport: TenantTransport = {
    bases: {
      identity: DUAL_IDENTITY_ORIGIN,
      sandbox: DUAL_SANDBOX_ORIGIN,
      network: "mainnet",
    },
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return Response.json({});
    },
  };
  const credential = {
    kind: "session" as const,
    organizationId: "1".repeat(24),
    token: "fixture",
  };
  for (const name of [
    "createTemplate",
    "createApiKey",
    "executeAction",
  ] as const) {
    const result = await callTenantDual(
      name,
      { credential, body: {} },
      transport,
    );
    assert.equal(result.kind, "refused");
  }
  const deletion = await callTenantDual(
    "deleteApiKey",
    { credential, params: { keyId: "fake" } },
    transport,
  );
  assert.equal(deletion.kind, "refused");
  assert.equal(requests.length, 0);
  await callTenantDual(
    "readBalance",
    { credential, params: { organizationId: credential.organizationId } },
    transport,
  );
  assert.equal(requests[0]?.method, "GET");
  assert.equal(new URL(requests[0]!.url).origin, DUAL_MAINNET_ORIGIN);
  const wrongOrganization = await callTenantDual(
    "createTemplate",
    { credential, body: {} },
    { ...transport, mainnetAgreementWrites: { organizationId: "2".repeat(24) } },
  );
  assert.equal(wrongOrganization.kind, "refused");
  assert.equal(requests.length, 1);
  await callTenantDual(
    "createTemplate",
    { credential, body: {} },
    { ...transport, mainnetAgreementWrites: { organizationId: credential.organizationId } },
  );
  assert.equal(requests[1]?.method, "POST");
  assert.equal(new URL(requests[1]!.url).origin, DUAL_MAINNET_ORIGIN);
});
