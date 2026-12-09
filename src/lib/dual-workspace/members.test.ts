import assert from "node:assert/strict";
import { test } from "node:test";

import { callDual, type DualTransport } from "./client.ts";
import { accessTokenOrganization } from "./contract.ts";
import { invitationLinkKey, parseInvitationLink } from "./members.ts";

// The invitation link from Dual's email, read strictly, and the one GET
// that accepts it, sent once. Nothing here reaches a network.

const ORG = "0123456789abcdef01234567";
const MEMBER = "89abcdef0123456789abcdef";
const TOKEN = "Zm9vYmFyLXRva2VuLTAxMjM0NTY3";
const LINK = `https://api.dual.network/organizations/${ORG}/invite?member_id=${MEMBER}&token=${TOKEN}`;

const transport = (fetchImpl: typeof fetch): DualTransport => ({
  bases: {
    identity: "https://api.dual.network",
    sandbox: "https://api-sandbox.dual.network",
  },
  fetch: fetchImpl,
  sleep: async () => undefined,
});

const accept = {
  credential: { kind: "none" as const },
  params: { organizationId: ORG },
  query: { member_id: MEMBER, token: TOKEN },
};

test("only Dual's own invitation link, exactly, is read", () => {
  const parts = { memberId: MEMBER, organizationId: ORG, token: TOKEN };

  assert.deepEqual(parseInvitationLink(`  ${LINK}\n`), parts);
  assert.deepEqual(
    parseInvitationLink(
      `https://api.dual.network/organizations/${ORG}/invite?token=${TOKEN}&member_id=${MEMBER}`,
    ),
    parts,
  );

  const path = `/organizations/${ORG}/invite?member_id=${MEMBER}&token=${TOKEN}`;

  for (const value of [
    `http://api.dual.network${path}`,
    `https://evil.example${path}`,
    `https://api.dual.network.evil.example${path}`,
    `https://api-sandbox.dual.network${path}`,
    `https://API.DUAL.NETWORK${path}`,
    `https://api.dual.network:443${path}`,
    `https://me@api.dual.network${path}`,
    `https://api.dual.network/organizations/${ORG}/invite/?member_id=${MEMBER}&token=${TOKEN}`,
    `https://api.dual.network/organizations/${ORG}/members?member_id=${MEMBER}&token=${TOKEN}`,
    `https://api.dual.network/organizations/${ORG.toUpperCase()}/invite?member_id=${MEMBER}&token=${TOKEN}`,
    `${LINK}&redirect=https://evil.example`,
    `${LINK}&member_id=${MEMBER}`,
    `${LINK}#more`,
    `https://api.dual.network/organizations/${ORG}/invite?member_id=${MEMBER}`,
    `https://api.dual.network/organizations/${ORG}/invite?member_id=nope&token=${TOKEN}`,
    `https://api.dual.network/organizations/${ORG}/invite?member_id=${MEMBER}&token=short`,
    `https://api.dual.network/organizations/${ORG}/invite?member_id=${MEMBER}&token=${"a".repeat(2100)}`,
    `${LINK} ${LINK}`,
    "javascript:alert(1)",
    "",
    42,
    null,
  ]) {
    assert.equal(parseInvitationLink(value), null, String(value).slice(0, 90));
  }
});

test("what is recorded about a link is a digest of the invitation details", () => {
  const parts = parseInvitationLink(LINK);

  assert.ok(parts);

  const key = invitationLinkKey(parts);

  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(key.includes(TOKEN), false);
  assert.notEqual(
    key,
    invitationLinkKey({ ...parts, token: "another-token-0123456789" }),
  );
  assert.notEqual(key, invitationLinkKey({ ...parts, memberId: ORG }));
});

test("the acceptance goes to Dual's fixed endpoint, never the pasted host", async () => {
  const seen: string[] = [];

  await callDual(
    "confirmInvite",
    accept,
    transport((async (url: string | URL | Request) => {
      seen.push(String(url));

      return new Response(
        JSON.stringify({
          access_token: "access-token-0123456789",
          refresh_token: "refresh-token-0123456789",
        }),
        { status: 200 },
      );
    }) as typeof fetch),
  );

  assert.equal(seen.length, 1);

  const url = new URL(seen[0] ?? "");

  assert.equal(url.origin, "https://api.dual.network");
  assert.equal(url.pathname, `/organizations/${ORG}/invite`);
  assert.deepEqual([...url.searchParams.keys()].sort(), ["member_id", "token"]);
});

test("the acceptance is sent once, like a write: an unclear answer is uncertain", async () => {
  let calls = 0;
  const lost = transport((async () => {
    calls += 1;
    throw new TypeError("connection reset");
  }) as typeof fetch);

  assert.equal((await callDual("confirmInvite", accept, lost)).kind, "uncertain");
  assert.equal(calls, 1);

  calls = 0;

  const failing = transport((async () => {
    calls += 1;

    return new Response("{}", { status: 502 });
  }) as typeof fetch);

  assert.equal(
    (await callDual("confirmInvite", accept, failing)).kind,
    "uncertain",
  );
  assert.equal(calls, 1);

  // "Not taken" from Dual is the one answer that may be tried again.
  const notTaken = transport((async () =>
    new Response(JSON.stringify({ code: 14 }), { status: 503 })) as typeof fetch);

  assert.equal(
    (await callDual("confirmInvite", accept, notTaken)).kind,
    "unavailable",
  );

  // A plain read is still retried.
  calls = 0;
  assert.equal(
    (
      await callDual(
        "readMyRole",
        {
          credential: { kind: "access", organizationId: ORG, token: "t".repeat(20) },
          params: { organizationId: ORG },
        },
        failing,
      )
    ).kind,
    "unavailable",
  );
  assert.equal(calls, 3);
});

test("a token that names another organization is noticed; one that names none is not trusted either way", () => {
  const jwt = (payload: Record<string, unknown>) =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;

  assert.equal(accessTokenOrganization(jwt({ organization_id: ORG })), ORG);
  assert.equal(accessTokenOrganization(jwt({ org_id: MEMBER })), MEMBER);
  assert.equal(accessTokenOrganization(jwt({ sub: "someone" })), null);
  assert.equal(accessTokenOrganization("an-opaque-token-value"), null);
});
