import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence, viewerPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "./config.ts";
import {
  readOverview,
  requireActiveWorkspace,
  requireWorkspaceViewer,
} from "./console.ts";
import { deriveWorkspaceKey, sessionIdFor } from "./crypto.ts";
import { claimFaucet } from "./faucet.ts";
import {
  chooseWorkspace,
  confirmEmail,
  requestSignInCode,
  signIn,
  signOut,
  startSignup,
  type FlowResult,
} from "./flow.ts";
import { joinWithInvitation } from "./members.ts";
import { WorkspaceError } from "./protocol.ts";
import type { WorkspaceContext } from "./session.ts";
import { DualStandIn } from "./stand-in.ts";
import { inviteTeammate, readTeam } from "./team.ts";

// Teammates in a Dual workspace, against a real Postgres and the in-memory
// Dual stand-in: the owner invites, a guest with no account joins with the
// one-time link, members sign back in, and only the owner changes
// anything. Every person is fictional; nothing reaches a network. Run with
// `npm run test:db`.

let database: pg.Pool;

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  await database.end();
});

beforeEach(async () => {
  await database.query("delete from public.dual_workspace_joins");
  await database.query("delete from public.dual_workspace_invites");
  await database.query("delete from public.dual_workspace_faucet_claims");
  await database.query("delete from public.dual_workspace_sessions");
  await database.query("delete from public.dual_workspaces");
});

const START = Date.parse("2026-11-18T09:00:00Z");

function harness() {
  let clock = START;
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey("derived:members-dbtest-only-secret");
  const context: WorkspaceContext = {
    config: {
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key: key.key,
      keyId: key.keyId,
      secureCookies: true,
      standIn: true,
    },
    database,
    now: () => clock,
    sleep: (ms) =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => undefined,
    },
  };
  const tenant = tenantContextFrom(context.config, {
    database,
    now: () => clock,
    sleep: async () => undefined,
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => undefined,
    },
    workspace: context,
  });

  return {
    advance(ms: number) {
      clock += ms;
    },
    context,
    standIn,
    tenant,
  };
}

type Harness = ReturnType<typeof harness>;

function uniqueEmail(label: string) {
  return `${label}+${randomUUID().slice(0, 8)}@example.com`;
}

function tokenOf(result: FlowResult): string {
  assert.ok(result.session, "a session was expected");

  return result.session.token;
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(
    promise,
    (error) => error instanceof WorkspaceError && error.code === code,
  );
}

const invites = (h: Harness) =>
  h.standIn.count("identity", "POST", /^\/organizations\/[0-9a-f]{24}\/members$/);
const accepts = (h: Harness) =>
  h.standIn.count("identity", "GET", /^\/organizations\/[0-9a-f]{24}\/invite$/);

/** Register, verify and create, exactly as a new owner does. */
async function createOwner(h: Harness, name: string) {
  const email = uniqueEmail("owner");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: name,
  });
  const token = tokenOf(started);

  assert.equal(started.view.step, "verify");

  const created = await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });

  assert.ok(created.view.step === "active");

  return { email, organizationId: created.view.organization.id, token };
}

async function invite(
  h: Harness,
  owner: { token: string },
  email: string,
): Promise<string> {
  const result = await inviteTeammate(h.context, owner.token, {
    consent: true,
    email,
  });

  assert.equal(result.state, "sent");

  const link = h.standIn.latestCode(email, "invite");

  assert.ok(link, "Dual emailed an invitation link");

  return link;
}

async function signInByEmail(h: Harness, email: string): Promise<FlowResult> {
  const pending = await requestSignInCode(h.context, null, { email });

  return signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });
}

test("the owner invites one teammate, who joins with the link and lands in the same workspace", async () => {
  const h = harness();
  const owner = await createOwner(h, "Acme Studio");
  const owned = await requireActiveWorkspace(h.context, owner.token);
  const guest = uniqueEmail("guest");

  assert.equal(h.standIn.account(guest), null);

  // Only with the person's agreement to be emailed, and only as a member.
  await rejectsWith(
    inviteTeammate(h.context, owner.token, { consent: false, email: guest }),
    "invalid_request",
  );
  await rejectsWith(
    inviteTeammate(h.context, owner.token, {
      consent: true,
      email: guest,
      role: "owner",
    }),
    "invalid_request",
  );
  assert.equal(invites(h), 0);

  const link = await invite(h, owner, guest);
  const sent = h.standIn.requests.find(
    (request) => request.method === "POST" && /\/members$/.test(request.path),
  );

  assert.deepEqual(sent?.body, { email: guest, role_name: "member" });

  // The same address again: Dual lists it as invited, so nothing is sent.
  await rejectsWith(
    inviteTeammate(h.context, owner.token, { consent: true, email: guest }),
    "invalid_request",
  );
  assert.equal(invites(h), 1);

  const team = await readTeam(h.context, owner.token);

  assert.equal(team.canInvite, true);
  assert.ok(
    team.members.state === "ok" &&
      team.members.data?.some(
        (member) => member.email === guest && member.status === "invited",
      ),
  );

  // Join only on the person's own click.
  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: false, link }),
    "invalid_request",
  );
  assert.equal(accepts(h), 0);

  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link,
  });

  assert.ok(joined.view.step === "active");
  assert.equal(joined.view.organization.id, owner.organizationId);
  assert.equal(accepts(h), 1);

  const account = h.standIn.account(guest);

  assert.ok(account, "Dual made the guest's account");

  const viewer = await requireWorkspaceViewer(h.context, tokenOf(joined));

  assert.equal(viewer.role, "member");
  assert.equal(viewer.session.row.walletId, account.id);
  // The same workspace row, its owner and address unchanged.
  assert.equal(viewer.workspace.id, owned.workspace.id);
  assert.equal(viewer.workspace.walletId, owned.workspace.walletId);
  assert.equal(viewer.workspace.walletAddress, owned.workspace.walletAddress);
  assert.notEqual(viewer.session.row.walletId, owned.workspace.walletId);

  // Nothing of the link is kept but a hash of its ids.
  const token = new URL(link).searchParams.get("token") ?? "";
  const joins = await database.query(
    "select * from public.dual_workspace_joins",
  );

  assert.equal(joins.rowCount, 1);
  assert.equal(joins.rows[0]?.state, "accepted");
  assert.equal(JSON.stringify(joins.rows).includes(token), false);

  const later = await readTeam(h.context, owner.token);

  assert.ok(
    later.members.state === "ok" &&
      later.members.data?.some(
        (member) => member.email === guest && member.status === "joined",
      ),
  );
});

test("a link is used once: replayed, wrong, for another site, or unclear, it fails closed", async () => {
  const h = harness();
  const owner = await createOwner(h, "Replay Ltd");
  const guest = uniqueEmail("replay");
  const link = await invite(h, owner, guest);

  // Not Dual's link, or not this site's workspace: refused before Dual.
  const url = new URL(link);
  const otherHost = link.replace("https://console.dual.network", "https://evil.example");
  const otherOrganization = link.replace(owner.organizationId, "0".repeat(24));

  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link: otherHost }),
    "invalid_request",
  );
  await rejectsWith(
    joinWithInvitation(h.context, null, {
      confirm: true,
      link: `${link}&redirect=https://evil.example`,
    }),
    "invalid_request",
  );
  await rejectsWith(
    joinWithInvitation(h.context, null, {
      confirm: true,
      link: otherOrganization,
    }),
    "not_found",
  );
  assert.equal(accepts(h), 0);

  // A wrong member id: Dual refuses it, and that link is spent here.
  url.searchParams.set("member_id", "f".repeat(24));
  const wrongMember = url.href;

  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link: wrongMember }),
    "invite_unusable",
  );
  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link: wrongMember }),
    "invite_unusable",
  );
  assert.equal(accepts(h), 1);

  // Dual accepts the real one, but the answer is lost: never sent again.
  h.standIn.inject(
    { method: "GET", path: /\/invite$/, plane: "identity" },
    "network",
    { afterProcessing: true },
  );

  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link }),
    "invite_unusable",
  );
  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link }),
    "invite_unusable",
  );
  assert.equal(accepts(h), 2);

  // The way back: signing in finds the workspace the link did join.
  const signedIn = await signInByEmail(h, guest);

  assert.ok(signedIn.view.step === "active");
  assert.equal(signedIn.view.organization.id, owner.organizationId);
  assert.equal(
    (await requireWorkspaceViewer(h.context, tokenOf(signedIn))).role,
    "member",
  );
});

test("a link Dual did not get to may be tried again, once", async () => {
  const h = harness();
  const owner = await createOwner(h, "Busy Co");
  const guest = uniqueEmail("busy");
  const link = await invite(h, owner, guest);

  h.standIn.inject(
    { method: "GET", path: /\/invite$/, plane: "identity" },
    { body: { code: 14, message: "unavailable" }, status: 503 },
  );

  await rejectsWith(
    joinWithInvitation(h.context, null, { confirm: true, link }),
    "dual_unavailable",
  );

  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link,
  });

  assert.equal(joined.view.step, "active");
  assert.equal(accepts(h), 2);
});

test("a teammate signs back in by email to the workspace they joined, and no organization is made", async () => {
  const h = harness();
  const owner = await createOwner(h, "Return Partners");
  const guest = uniqueEmail("return");
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, owner, guest),
  });

  await signOut(h.context, tokenOf(joined));

  // Some answers leave the members out; Dual's role answer decides then.
  h.standIn.listOmitsMembers = true;

  const creations = h.standIn.count("identity", "POST", /^\/organizations$/);
  const signedIn = await signInByEmail(h, guest);

  assert.ok(signedIn.view.step === "active");
  assert.equal(signedIn.view.organization.id, owner.organizationId);
  assert.equal(
    h.standIn.count("identity", "POST", /^\/organizations$/),
    creations,
  );

  const viewer = await requireWorkspaceViewer(h.context, tokenOf(signedIn));

  assert.equal(viewer.role, "member");
  assert.equal(h.standIn.organizationsOwnedBy(viewer.session.row.walletId ?? "").length, 0);

  // The owner still signs in to their own workspace as before.
  await signOut(h.context, owner.token);

  const ownerAgain = await signInByEmail(h, owner.email);

  assert.ok(ownerAgain.view.step === "active");
  assert.equal(
    (await requireWorkspaceViewer(h.context, tokenOf(ownerAgain))).role,
    "owner",
  );
});

test("a teammate of two workspaces picks one by name, and the pick is checked again", async () => {
  const h = harness();
  const first = await createOwner(h, "Alpha Works");
  const second = await createOwner(h, "Beta Works");
  const guest = uniqueEmail("both");

  const joinedFirst = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, first, guest),
  });

  await signOut(h.context, tokenOf(joinedFirst));

  const joinedSecond = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, second, guest),
  });

  await signOut(h.context, tokenOf(joinedSecond));

  const signedIn = await signInByEmail(h, guest);

  assert.deepEqual(signedIn.view, {
    choices: [
      { name: "Alpha Works", organizationId: first.organizationId },
      { name: "Beta Works", organizationId: second.organizationId },
    ],
    email: guest,
    step: "choose",
  });

  const token = tokenOf(signedIn);

  await rejectsWith(
    chooseWorkspace(h.context, token, { choice: 2 }),
    "invalid_request",
  );
  await rejectsWith(
    chooseWorkspace(h.context, token, { choice: second.organizationId }),
    "invalid_request",
  );

  // Removed from Beta in the meantime: the pick is refused, not trusted.
  h.standIn.removeMember(second.organizationId, guest);
  await rejectsWith(chooseWorkspace(h.context, token, { choice: 1 }), "wrong_step");

  const chosen = await chooseWorkspace(h.context, token, { choice: 0 });

  assert.ok(chosen.view.step === "active");
  assert.equal(chosen.view.organization.id, first.organizationId);
});

test("only the owner changes anything; a teammate reads, and loses access when Dual says so", async () => {
  const h = harness();
  const owner = await createOwner(h, "Guarded Inc");
  const guest = uniqueEmail("member");
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, owner, guest),
  });
  const memberToken = tokenOf(joined);

  // Reads: yes, as a member, with no token of the owner's.
  const reader = await viewerPresence(h.tenant, memberToken);

  assert.equal(reader.role, "member");
  assert.notEqual(reader.session.row.walletId, reader.workspace.walletId);

  // Every change and every owner tool: no.
  await rejectsWith(senderPresence(h.tenant, memberToken), "forbidden");
  await rejectsWith(requireActiveWorkspace(h.context, memberToken), "forbidden");
  await rejectsWith(readOverview(h.context, memberToken), "forbidden");
  await rejectsWith(
    claimFaucet(h.context, memberToken, {
      amount: "1",
      confirm: true,
      organizationId: owner.organizationId,
    }),
    "forbidden",
  );
  await rejectsWith(
    inviteTeammate(h.context, memberToken, {
      consent: true,
      email: uniqueEmail("friend"),
    }),
    "forbidden",
  );
  await rejectsWith(readTeam(h.context, memberToken), "forbidden");
  assert.equal(invites(h), 1);

  // The owner is unaffected.
  assert.ok(await senderPresence(h.tenant, owner.token));

  // Given another role in Dual Console: not a member any more here.
  h.standIn.setMemberRole(owner.organizationId, guest, "admin");
  await rejectsWith(
    requireWorkspaceViewer(h.context, memberToken),
    "membership_ended",
  );

  const rows = await database.query(
    "select 1 from public.dual_workspace_sessions where id = $1",
    [sessionIdFor(memberToken)],
  );

  assert.equal(rows.rowCount, 0, "the member's session ended");
});

test("a removed teammate is turned away on the next request", async () => {
  const h = harness();
  const owner = await createOwner(h, "Revoke Ltd");
  const guest = uniqueEmail("revoked");
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, owner, guest),
  });
  const memberToken = tokenOf(joined);

  assert.equal((await viewerPresence(h.tenant, memberToken)).role, "member");

  h.standIn.removeMember(owner.organizationId, guest);

  await rejectsWith(viewerPresence(h.tenant, memberToken), "membership_ended");
  await rejectsWith(
    requireWorkspaceViewer(h.context, memberToken),
    "session_required",
  );

  // Signing in again finds no workspace to join; nothing is made for them.
  const signedIn = await signInByEmail(h, guest);

  assert.equal(signedIn.view.step, "create");
  assert.equal(h.standIn.organizationsOwnedBy(h.standIn.account(guest)?.id ?? "").length, 0);
});

test("an invitation whose answer was lost is settled by reading, never sent twice", async () => {
  const h = harness();
  const owner = await createOwner(h, "Uncertain Co");
  const guest = uniqueEmail("lost");

  h.standIn.inject(
    { method: "POST", path: /\/members$/, plane: "identity" },
    "network",
    { afterProcessing: true },
  );

  const result = await inviteTeammate(h.context, owner.token, {
    consent: true,
    email: guest,
  });

  // Read back at once: Dual lists the invitation.
  assert.equal(result.state, "sent");
  assert.equal(invites(h), 1);

  // An ambiguous dispatch stays held while the provider cannot confirm it.
  const other = uniqueEmail("lost-twice");

  h.standIn.inject(
    { method: "POST", path: /\/members$/, plane: "identity" },
    "network",
  );

  const unclear = await inviteTeammate(h.context, owner.token, {
    consent: true,
    email: other,
  });

  assert.equal(unclear.state, "uncertain");
  assert.equal(invites(h), 2);

  h.advance(5 * 60 * 1000);

  await rejectsWith(
    inviteTeammate(h.context, owner.token, { consent: true, email: other }),
    "dual_uncertain",
  );

  assert.equal(invites(h), 2);
  assert.equal(
    h.standIn.outbox.filter(
      (message) => message.kind === "invite" && message.email === other,
    ).length,
    0,
  );
});

async function ownerWhoJoined(h: Harness) {
  const owner = await createOwner(h, "Alpha Owned");
  const other = await createOwner(h, "Beta Joined");
  const link = await invite(h, other, owner.email);

  await signOut(h.context, owner.token);
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link,
  });
  await signOut(h.context, tokenOf(joined));

  return { owner, other };
}

test("an owner who joined another workspace chooses either with their exact role", async () => {
  const h = harness();
  const { owner, other } = await ownerWhoJoined(h);

  for (const [choice, organizationId, role] of [
    [0, owner.organizationId, "owner"],
    [1, other.organizationId, "member"],
  ] as const) {
    const signedIn = await signInByEmail(h, owner.email);
    assert.deepEqual(signedIn.view, {
      choices: [
        { name: "Alpha Owned", organizationId: owner.organizationId },
        { name: "Beta Joined", organizationId: other.organizationId },
      ],
      email: owner.email,
      step: "choose",
    });
    assert.equal(signedIn.session?.row.stage, "create");
    assert.equal(signedIn.session?.row.workspaceId, null);
    const before = h.standIn.requests.length;
    const chosen = await chooseWorkspace(h.context, tokenOf(signedIn), {
      choice,
    });

    assert.ok(chosen.view.step === "active");
    assert.equal(chosen.view.organization.id, organizationId);
    assert.equal(chosen.session?.row.role, role);
    assert.equal(
      chosen.session?.row.walletId,
      h.standIn.account(owner.email)?.id,
    );
    assert.equal(chosen.session?.row.accessOrgId, organizationId);
    assert.equal(chosen.session?.secrets.memberChoices, null);
    const requests = h.standIn.requests.slice(before);
    const switchIndex = requests.findIndex(
      (request) => request.path === "/organizations/switch",
    );
    const reads = requests
      .slice(switchIndex + 1)
      .map((request) => request.path);
    assert.ok(reads.includes("/wallets/me"));
    assert.ok(reads.includes(`/organizations/${organizationId}`));
    assert.ok(reads.includes(`/organizations/${organizationId}/myrole`));
    if (role === "member") {
      await rejectsWith(senderPresence(h.tenant, tokenOf(chosen)), "forbidden");
    } else {
      assert.ok(await senderPresence(h.tenant, tokenOf(chosen)));
    }
    await signOut(h.context, tokenOf(chosen));
  }
});

test("an owner chooser refuses a revoked joined workspace and keeps owner access available", async () => {
  const h = harness();
  const { owner, other } = await ownerWhoJoined(h);
  const signedIn = await signInByEmail(h, owner.email);
  const token = tokenOf(signedIn);

  await rejectsWith(
    chooseWorkspace(h.context, token, { choice: owner.organizationId }),
    "invalid_request",
  );
  h.standIn.removeMember(other.organizationId, owner.email);
  const switches = h.standIn.count(
    "identity",
    "POST",
    /^\/organizations\/switch$/,
  );
  await rejectsWith(
    chooseWorkspace(h.context, token, { choice: 1 }),
    "wrong_step",
  );
  assert.equal(
    h.standIn.count("identity", "POST", /^\/organizations\/switch$/),
    switches,
  );
  const chosen = await chooseWorkspace(h.context, token, { choice: 0 });
  assert.ok(chosen.view.step === "active");
  assert.equal(chosen.view.organization.id, owner.organizationId);
  assert.equal(chosen.session?.row.role, "owner");
});

test("an owner chooser fails closed when Dual reads back a different role", async () => {
  const h = harness();
  const { owner } = await ownerWhoJoined(h);
  const signedIn = await signInByEmail(h, owner.email);
  const token = tokenOf(signedIn);
  h.standIn.inject(
    {
      method: "GET",
      path: new RegExp(`^/organizations/${owner.organizationId}/myrole$`),
      plane: "identity",
    },
    { status: 200, body: { name: "member", permissions: [] } },
  );
  await rejectsWith(
    chooseWorkspace(h.context, token, { choice: 0 }),
    "readback_mismatch",
  );
  const stored = await database.query(
    "select stage, workspace_id, access_org_id from dual_workspace_sessions where id = $1",
    [sessionIdFor(token)],
  );
  assert.equal(stored.rows[0]?.stage, "create");
  assert.equal(stored.rows[0]?.workspace_id, null);
  assert.equal(stored.rows[0]?.access_org_id, null);
});

test("enterprise member sign-in binds the Dual session to one Auth0 subject and checks current provider status on every protected request", async (t) => {
  const { createHash } = await import("node:crypto");
  const { generateKeyPair, exportJWK, SignJWT } = await import("jose");
  const { startEnterprise, finishEnterprise } = await import("./enterprise.ts");
  const {
    checkEnterpriseMemberAccess,
    setEnterprisePolicy,
    getEnterprisePolicy,
  } = await import("./enterprise-policy.ts");
  const { requireEnterpriseChallengeMember } = await import("./console.ts");
  const { readView } = await import("./flow.ts");
  const h = harness();
  h.advance(Date.now() - h.context.now());
  const fixtureKey = "idp-test-only-key-with-more-than-32-characters";
  Object.assign(
    h.context.config,
    deriveWorkspaceKey("dedicated:" + fixtureKey),
  );
  const owner = await createOwner(h, "Identity Studio"),
    other = await createOwner(h, "Other Studio");
  const email = uniqueEmail("staff");
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, owner, email),
  });
  const id = tokenOf(joined),
    walletId = h.standIn.account(email)!.id;
  const issuer = "https://identity-fixture.au.auth0.com/",
    subject = "auth0|staff-17";
  const app = "https://workspace.example.test";
  const env = {
    DUAL_WORKSPACE_SECRET: fixtureKey,
    DUAL_ENTERPRISE_ISSUER: issuer,
    DUAL_ENTERPRISE_CLIENT_ID: "web-client",
    DUAL_ENTERPRISE_CLIENT_SECRET: "web-fixture",
    DUAL_ENTERPRISE_MANAGEMENT_CLIENT_ID: "management",
    DUAL_ENTERPRISE_MANAGEMENT_CLIENT_SECRET: "management-fixture",
    DUAL_ENTERPRISE_ORGANIZATION_ID: owner.organizationId,
    APP_URL: app,
  };
  const beforeEnv = Object.fromEntries(
    Object.keys(env).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(beforeEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "fixture",
    alg: "RS256",
    use: "sig",
  };
  let status: "active" | "blocked" | "gone" | "offline" = "active",
    reads = 0,
    exchanges = 0,
    challenge: URL,
    issuedSubject = subject;
  let onStatusRead: (() => Promise<void>) | null = null;
  h.context.enterpriseFetch = async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin, new URL(issuer).origin);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.redirect, "error");
    if (target.pathname === "/.well-known/jwks.json")
      return Response.json({ keys: [jwk] });
    if (target.pathname === "/oauth/token") {
      const body = init?.body as URLSearchParams;
      if (body.get("grant_type") === "client_credentials") {
        assert.equal(body.get("scope"), "read:users");
        assert.equal(body.get("audience"), issuer + "api/v2/");
        return Response.json({
          token_type: "Bearer",
          access_token: "stand-in-token",
          expires_in: 3600,
        });
      }
      ++exchanges;
      assert.equal(
        body.get("redirect_uri"),
        app + "/api/workspace/enterprise/callback",
      );
      assert.equal(
        createHash("sha256")
          .update(body.get("code_verifier")!)
          .digest("base64url"),
        challenge.searchParams.get("code_challenge"),
      );
      const at = Math.floor(h.context.now() / 1000);
      const token = await new SignJWT({
        nonce: challenge.searchParams.get("nonce"),
        email,
      })
        .setProtectedHeader({ alg: "RS256", kid: "fixture" })
        .setIssuer(issuer)
        .setSubject(issuedSubject)
        .setAudience("web-client")
        .setIssuedAt(at)
        .setExpirationTime(at + 120)
        .sign(privateKey);
      return Response.json({ id_token: token });
    }
    assert.equal(
      target.pathname,
      "/api/v2/users/" + encodeURIComponent(subject),
    );
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer stand-in-token",
    );
    reads++;
    if (onStatusRead) {
      const run = onStatusRead;
      onStatusRead = null;
      await run();
    }
    if (status === "offline") return new Response(null, { status: 503 });
    if (status === "gone") return new Response(null, { status: 404 });
    return Response.json({
      user_id: subject,
      ...(status === "blocked" ? { blocked: true } : {}),
    });
  };
  const presence = () => senderPresence(h.tenant, owner.token);
  const access = async () =>
    checkEnterpriseMemberAccess(h.tenant, await presence(), { walletId });
  assert.equal(
    (
      await getEnterprisePolicy(
        h.tenant,
        await senderPresence(h.tenant, other.token),
      )
    ).available,
    false,
  );
  const bind = {
    confirm: true,
    revision: null,
    walletId,
    subject,
    action: "bind",
  };
  assert.equal((await access()).status, "dual_only");
  assert.equal(
    (
      await checkEnterpriseMemberAccess(h.tenant, await presence(), {
        walletId: "0".repeat(24),
      })
    ).status,
    "not_member",
  );
  await assert.rejects(
    setEnterprisePolicy(h.tenant, await presence(), {
      ...bind,
      walletId: "0".repeat(24),
    }),
  );
  await setEnterprisePolicy(h.tenant, await presence(), bind);
  assert.equal((await access()).status, "provider_active");
  await assert.rejects(setEnterprisePolicy(h.tenant, await presence(), bind));
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  assert.deepEqual((await readView(h.context, id)).view, {
    step: "enterprise",
  });
  const another = await signInByEmail(h, email),
    anotherToken = tokenOf(another);
  assert.deepEqual(another.view, { step: "enterprise" });
  const storedKeys = await database.query(
    "select key_id from dual_workspace_sessions where id=any($1)",
    [[sessionIdFor(id), sessionIdFor(anotherToken)]],
  );
  assert.equal(storedKeys.rows.length, 2);
  assert.ok(storedKeys.rows.every(row=>row.key_id==="enterprise-v1:"+h.context.config.keyId));
  const member = await requireEnterpriseChallengeMember(h.context, id),
    second = await requireEnterpriseChallengeMember(h.context, anotherToken);
  const begin = async () => {
    challenge = new URL(
      await startEnterprise(h.context, member.workspace, member.session),
    );
    assert.equal(challenge.origin, new URL(issuer).origin);
    assert.equal(challenge.searchParams.get("code_challenge_method"), "S256");
    return new URLSearchParams({
      code: "test-code",
      state: challenge.searchParams.get("state")!,
    });
  };
  let cb = await begin();
  await assert.rejects(
    finishEnterprise(h.context, second.workspace, second.session, cb),
  );
  assert.equal(exchanges, 0);
  issuedSubject = "auth0|different-subject";
  await assert.rejects(
    finishEnterprise(h.context, member.workspace, member.session, cb),
  );
  issuedSubject = subject;
  await assert.rejects(
    finishEnterprise(h.context, member.workspace, member.session, cb),
  );
  assert.equal(exchanges, 1);
  cb = await begin();
  await finishEnterprise(h.context, member.workspace, member.session, cb);
  await assert.rejects(
    finishEnterprise(h.context, member.workspace, member.session, cb),
  );
  const at = reads;
  assert.equal((await viewerPresence(h.tenant, id)).role, "member");
  assert.equal((await requireWorkspaceViewer(h.context, id)).role, "member");
  assert.equal(reads, at + 2);
  await rejectsWith(senderPresence(h.tenant, id), "forbidden");
  status = "offline";
  await rejectsWith(access(), "dual_unavailable");
  await rejectsWith(requireWorkspaceViewer(h.context, id), "dual_unavailable");
  status = "blocked";
  assert.equal((await access()).status, "provider_inactive");
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  await assert.rejects(
    startEnterprise(h.context, second.workspace, second.session),
  );
  status = "active";
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  cb = await begin();
  await finishEnterprise(h.context, member.workspace, member.session, cb);
  status = "gone";
  assert.equal((await access()).status, "provider_inactive");
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  status = "active";
  cb = await begin();
  await finishEnterprise(h.context, member.workspace, member.session, cb);
  const policy = await getEnterprisePolicy(h.tenant, await presence());
  assert.ok(policy.available);
  onStatusRead = async () => {
    await setEnterprisePolicy(h.tenant, await presence(), {
      confirm: true,
      revision: policy.revision,
      action: "remove",
      walletId,
    });
  };
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  await rejectsWith(
    requireWorkspaceViewer(h.context, id),
    "enterprise_required",
  );
  const changed = await getEnterprisePolicy(h.tenant, await presence());
  assert.ok(changed.available);
  assert.equal((await access()).status, "binding_required");
  await setEnterprisePolicy(h.tenant, await presence(), {
    confirm: true,
    revision: changed.revision,
    action: "bind",
    walletId,
    subject,
  });
  Object.assign(member, await requireEnterpriseChallengeMember(h.context, id));
  cb = await begin();
  await finishEnterprise(h.context, member.workspace, member.session, cb);
  await database.query(
    "update dual_enterprise_sessions set expires_at=$2 where session_id=$1",
    [sessionIdFor(id), h.context.now() + 10],
  );
  onStatusRead = async () => h.advance(11);
  await rejectsWith(requireWorkspaceViewer(h.context, id), "enterprise_required");
  // Exercise the browser-facing transport with the real Strict cookie and
  // fixed provider and Dual stand-ins. All other network destinations fail.
  const { registerHooks } = await import("node:module");
  const source = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", ctx);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, ctx);
      return next(specifier, ctx);
    },
  });
  t.after(() => hooks.deregister());
  globalThis.__signudocPgPool = database;
  t.after(() => {
    globalThis.__signudocPgPool = undefined;
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(issuer))
        return h.context.enterpriseFetch!(input, init);
      for (const [base, stand] of [
        ["https://api.dual.network", h.standIn.bases.identity],
        ["https://api-sandbox.dual.network", h.standIn.bases.sandbox],
      ]) {
        if (url.startsWith(base + "/"))
          return h.standIn.fetch(stand + url.slice(base.length), init);
      }
      throw Error("Unexpected request in enterprise identity fixture");
    },
  );
  const startRoute =
    await import("../../app/api/workspace/enterprise/start/route.ts");
  const callback =
    await import("../../app/api/workspace/enterprise/callback/route.ts");
  const accessRoute =
    await import("../../app/api/workspace/enterprise/policy/check/route.ts");
  const api = app + "/api/workspace/enterprise/";
  const cookie = "__Host-signudoc-dual=" + id;
  const checkAccess = (auth: string, origin = app) =>
    accessRoute.POST(
      new Request(api + "policy/check", {
        method: "POST",
        headers: { origin, cookie: auth, "content-type": "application/json" },
        body: JSON.stringify({ walletId }),
      }),
    );
  const ownerCookie = "__Host-signudoc-dual=" + owner.token;
  assert.equal((await checkAccess(cookie)).status, 403);
  assert.equal(
    (await checkAccess(ownerCookie, "https://elsewhere.example")).status,
    403,
  );
  const accessResponse = await checkAccess(ownerCookie);
  assert.equal(accessResponse.status, 200, await accessResponse.clone().text());
  assert.match(accessResponse.headers.get("cache-control")!, /no-store/);
  assert.deepEqual(Object.keys(await accessResponse.clone().json()).sort(), [
    "checkedAt",
    "status",
  ]);
  assert.equal((await accessResponse.json()).status, "provider_active");
  const started = await startRoute.POST(
    new Request(api + "start", {
      method: "POST",
      headers: { origin: app, cookie, "content-type": "application/json" },
      body: "{}",
    }),
  );
  assert.equal(started.status, 200, await started.clone().text());
  challenge = new URL((await started.json()).url);
  cb = new URLSearchParams({
    state: challenge.searchParams.get("state")!,
    code: "test-code",
  });
  const bridge = callback.GET(new Request(api + "callback?" + cb));
  assert.equal(bridge.status, 200);
  assert.match(bridge.headers.get("cache-control")!, /no-store/);
  assert.match(await bridge.text(), /method="post"/);
  const post = (cookieValue: string, origin: string) =>
    callback.POST(
      new Request(api + "callback", {
        method: "POST",
        headers: {
          origin,
          cookie: cookieValue,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: cb.toString(),
      }),
    );
  assert.equal((await post("", app)).status, 403);
  const opaqueOrigin = await post(cookie, "null");
  assert.equal(opaqueOrigin.status, 403);
  assert.equal(opaqueOrigin.headers.get("referrer-policy"), "no-referrer");
  assert.equal((await post(cookie, "https://elsewhere.example")).status, 403);
  const finished = await post(cookie, app);
  assert.equal(finished.status, 303);
  assert.equal(finished.headers.get("location"), app + "/workspace");
  assert.equal((await post(cookie, app)).status, 403);
  h.standIn.setMemberRole(owner.organizationId, email, "admin");
  await rejectsWith(requireWorkspaceViewer(h.context, id), "membership_ended");
  delete process.env.DUAL_ENTERPRISE_CLIENT_SECRET;
  const last = await getEnterprisePolicy(h.tenant, await presence());
  assert.ok(last.available);
  await setEnterprisePolicy(h.tenant, await presence(), {
    action: "disable",
    confirm: true,
    revision: last.revision,
  });
  assert.equal((await presence()).workspace.enterprisePolicy, undefined);
});
