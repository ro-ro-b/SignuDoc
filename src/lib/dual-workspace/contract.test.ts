import assert from "node:assert/strict";
import { test } from "node:test";

import {
  accessTokenExpiry,
  parseFaucetClaim,
  parseFaucetStatus,
  parseLogin,
  parseObjects,
  parseOrganizationList,
  parseRole,
  parseSwitch,
} from "./contract.ts";
import { WorkspaceError } from "./protocol.ts";

const wallet = {
  account: {
    address: "0xf07cbC3dd6c2682A795699Fa757ca6ec34D1845E",
    controller: { address: "0x0", custody: "custodial", type: "SECP256K1" },
    smart_account: {},
    type: "SMART_WALLET",
  },
  activated: false,
  disabled: false,
  email: "jane@example.com",
  email_verified: false,
  fqdn: "network",
  id: "6aafb4630b597dfef445a001",
  language: "en",
  when_created: "2026-11-17T00:00:00Z",
  when_modified: "2026-11-17T00:00:00Z",
};

test("a sign-in answer gives the account and both tokens (LoginOut)", () => {
  const parsed = parseLogin({
    access_token: "a".repeat(40),
    refresh_token: "r".repeat(40),
    wallet,
  });

  assert.deepEqual(parsed.account, {
    activated: false,
    address: "0xf07cbC3dd6c2682A795699Fa757ca6ec34D1845E",
    disabled: false,
    email: "jane@example.com",
    emailVerified: false,
    id: "6aafb4630b597dfef445a001",
  });
  assert.equal(parsed.tokens.refreshToken, "r".repeat(40));
});

test("an answer missing what this app relies on is refused, not guessed at", () => {
  assert.throws(
    () => parseLogin({ access_token: "a".repeat(40), wallet }),
    WorkspaceError,
  );
  assert.throws(
    () => parseFaucetStatus({ amount: "1.5", eligible: true }),
    WorkspaceError,
  );
  assert.throws(
    () =>
      parseFaucetClaim({ amount: "1", balance: "1", next_claim_at: "never" }),
    WorkspaceError,
  );
  assert.throws(
    () =>
      parseSwitch({
        access_token: "a".repeat(40),
        organization: { id: "nope", name: "x" },
      }),
    WorkspaceError,
  );
});

test("memberships carry owner, domain and member roles (ListOrganizationsOut)", () => {
  const list = parseOrganizationList({
    next: "",
    organizations: [
      {
        fqdn: "acme-1a2b3c4d.sign.example.com",
        id: "6aafb4630b597dfef445a99b",
        members: [
          {
            email: "jane@example.com",
            id: "m1",
            invite_status: "accepted",
            role_name: "owner",
            wallet_id: "6aafb4630b597dfef445a001",
          },
        ],
        name: "Acme",
        owner_id: "6aafb4630b597dfef445a001",
        roles: [],
        when_created: "2026-11-17T00:00:00Z",
      },
    ],
  });

  assert.equal(list.next, null);
  assert.equal(list.organizations[0]?.ownerId, "6aafb4630b597dfef445a001");
  assert.equal(list.organizations[0]?.members?.[0]?.roleName, "owner");
});

test("the faucet's eligibility and next claim time are read as given", () => {
  assert.deepEqual(
    parseFaucetStatus({ amount: "10000000000000000000000", eligible: true }),
    { amount: "10000000000000000000000", eligible: true, nextClaimAt: null },
  );
  assert.deepEqual(
    parseFaucetClaim({
      amount: "10000000000000000000000",
      balance: "10000000000000000000000",
      next_claim_at: "2026-11-24T10:00:00Z",
    }),
    {
      amount: "10000000000000000000000",
      balance: "10000000000000000000000",
      nextClaimAt: Date.parse("2026-11-24T10:00:00Z"),
    },
  );
});

test("a role becomes the permissions the console shows honestly", () => {
  const crud = (read: boolean, update = false) => ({
    create: false,
    delete: false,
    read,
    update,
  });

  assert.deepEqual(
    parseRole({
      name: "member",
      permissions: [
        { crud: crud(true), resource: "organizations" },
        { crud: crud(true), resource: "objects" },
        { crud: crud(false), resource: "templates" },
      ],
    }).permissions,
    {
      inviteMembers: false,
      readActions: false,
      readBalance: true,
      readObjects: true,
      readTemplates: false,
      updateOrganization: false,
    },
  );

  // Inviting a teammate takes exactly organizations.members create.
  assert.equal(
    parseRole({
      name: "owner",
      permissions: [
        {
          crud: { create: true, delete: false, read: true, update: false },
          resource: "organizations.members",
        },
      ],
    }).permissions.inviteMembers,
    true,
  );
});

test("objects are read from the current or the older list shape", () => {
  const object = {
    id: "o1",
    metadata: { name: "Ticket" },
    owner: "0xabc",
    template_id: "t1",
  };

  assert.equal(parseObjects({ objects: [object] })[0]?.name, "Ticket");
  assert.equal(parseObjects({ items: [{ object }] })[0]?.templateId, "t1");
  assert.throws(() => parseObjects({}), WorkspaceError);
});

test("an access token's expiry is read from its payload but never trusted beyond the limit", () => {
  const issuedAt = Date.parse("2026-11-17T10:00:00Z");
  const jwt = (exp: number) =>
    `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
  const limits = { assumedMs: 10 * 60 * 1000, maxMs: 20 * 60 * 1000 };

  assert.equal(
    accessTokenExpiry(jwt(issuedAt / 1000 + 900), issuedAt, limits),
    issuedAt + 900_000,
  );
  assert.equal(
    accessTokenExpiry(jwt(issuedAt / 1000 + 86_400), issuedAt, limits),
    issuedAt + limits.maxMs,
  );
  assert.equal(
    accessTokenExpiry("opaque-token", issuedAt, limits),
    issuedAt + limits.assumedMs,
  );
});
