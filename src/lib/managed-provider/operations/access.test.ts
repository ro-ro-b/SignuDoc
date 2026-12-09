import assert from "node:assert/strict";
import { test } from "node:test";

import { checkProviderAccess, MAX_PROVIDER_CLIENTS } from "./access.ts";

const client = (n: number) => ({
  workspaceId: `client-${n}`,
  organizationId: String(n).padStart(24, "a"),
  name: `Fictional Client ${n}`,
  acceptedAt: Date.UTC(2026, 11, 1),
  operationsGranted: true,
  billingGranted: n === 1,
});

const valid = {
  providerWorkspaceId: "provider-1",
  network: "sandbox",
  clients: [client(1), client(2)],
};

test("a well-formed access object is copied with only the declared fields", () => {
  const checked = checkProviderAccess({
    ...valid,
    extra: "ignored",
    clients: [{ ...client(1), email: "owner@example.test" }, client(2)],
  });
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  assert.deepEqual(checked.access, valid);
  assert.equal(JSON.stringify(checked.access).includes("example.test"), false);
});

test("malformed, widened or duplicated grants fail closed", () => {
  const refused = [
    null,
    "provider-1",
    { ...valid, network: "testnet" },
    { ...valid, providerWorkspaceId: "" },
    { ...valid, providerWorkspaceId: "has space" },
    { ...valid, clients: [{ ...client(1), organizationId: "not-an-org" }] },
    { ...valid, clients: [{ ...client(1), organizationId: "A".repeat(24) }] },
    { ...valid, clients: [{ ...client(1), name: "   " }] },
    { ...valid, clients: [{ ...client(1), acceptedAt: undefined }] },
    { ...valid, clients: [{ ...client(1), acceptedAt: -1 }] },
    { ...valid, clients: [{ ...client(1), acceptedAt: "2026-12-01" }] },
    { ...valid, clients: [{ ...client(1), billingGranted: "true" }] },
    { ...valid, clients: [{ ...client(1), workspaceId: "line\nbreak" }] },
    { ...valid, clients: [client(1), client(1)] },
    {
      ...valid,
      clients: [
        client(1),
        { ...client(2), organizationId: client(1).organizationId },
      ],
    },
    { ...valid, clients: [{ ...client(1), workspaceId: "provider-1" }] },
    {
      ...valid,
      clients: Array.from({ length: MAX_PROVIDER_CLIENTS + 1 }, (_, i) =>
        client(i + 1),
      ),
    },
  ];
  for (const value of refused) {
    const checked = checkProviderAccess(value);
    assert.equal(checked.ok, false, JSON.stringify(value));
  }
});

test("a provider with no clients is valid and reads nothing", () => {
  const checked = checkProviderAccess({ ...valid, clients: [] });
  assert.equal(checked.ok, true);
  if (checked.ok) assert.deepEqual(checked.access.clients, []);
});

test("the two permissions independently default to no access", () => {
  const checked = checkProviderAccess({
    ...valid,
    clients: [
      { ...client(1), billingGranted: undefined },
      { ...client(2), operationsGranted: undefined, billingGranted: true },
    ],
  });
  assert.ok(checked.ok);
  assert.deepEqual(
    checked.access.clients.map(({ operationsGranted, billingGranted }) => [
      operationsGranted,
      billingGranted,
    ]),
    [
      [true, false],
      [false, true],
    ],
  );
});
