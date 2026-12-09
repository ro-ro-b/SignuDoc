import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { evaluateSignupRequest } from "../settings.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "./config.ts";
import { callDual } from "./client.ts";
import { requestConsoleSetupEmail } from "./console-access.ts";
import { readFunding, readList, readMainnetWorkspace, readOverview } from "./console.ts";
import { deriveWorkspaceKey, sessionIdFor } from "./crypto.ts";
import { checkClaim, claimFaucet } from "./faucet.ts";
import {
  checkOrganization,
  confirmEmail,
  connectExistingMainnetOrganization,
  connectExistingOrganization,
  createOrganization,
  readView,
  requestSignInCode,
  resendConfirmation,
  restartFlow,
  signIn,
  signOut,
  startSignup,
  type FlowResult,
} from "./flow.ts";
import { FAUCET_COOLDOWN_MS, WorkspaceError } from "./protocol.ts";
import { loadSession, saveSession, type WorkspaceContext } from "./session.ts";
import { joinWithInvitation } from "./members.ts";
import { inviteTeammate } from "./team.ts";
import { DualStandIn, FAUCET_GRANT_BASE_UNITS } from "./stand-in.ts";

// Dual workspaces end to end against a real Postgres and the in-memory Dual
// stand-in: nothing here reaches the network. Run with `npm run test:db`.

let database: pg.Pool;

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  await database.end();
});

beforeEach(async () => {
  await database.query("delete from public.dual_workspace_faucet_claims");
  await database.query("delete from public.dual_workspace_sessions");
  await database.query("delete from public.dual_workspaces");
});

const START = Date.parse("2026-11-18T09:00:00Z");
const MINUTE = 60 * 1000;

function harness() {
  let clock = START;
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey("derived:dbtest-only-secret");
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
    // Real, but short: concurrent requests wait for each other's refresh.
    sleep: (ms) =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => undefined,
    },
  };

  return {
    advance(ms: number) {
      clock += ms;
    },
    context,
    standIn,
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

async function signUpAndCreate(
  h: Harness,
  email: string,
  name: string,
): Promise<{ organizationId: string; token: string }> {
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: name,
  });
  const token = tokenOf(started);

  assert.equal(started.view.step, "verify");

  await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  const created = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: name,
  });

  assert.equal(created.view.step, "active");
  assert.ok(created.view.step === "active");

  return { organizationId: created.view.organization.id, token };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(
    promise,
    (error) => error instanceof WorkspaceError && error.code === code,
  );
}

test("a new owner may choose a Console password without changing the workspace code sign-in", async () => {
  const h = harness();
  const email = uniqueEmail("console-password");
  const registration = {
    consent: true,
    email,
    organizationName: "Console access QA",
  };
  for (const invalid of ["short", "🔒".repeat(19), false]) {
    await rejectsWith(
      startSignup(h.context, null, {
        ...registration,
        consolePassword: invalid,
      }),
      "invalid_request",
    );
  }
  assert.equal(
    h.standIn.count("identity", "POST", /^\/organizations\/wallets$/),
    0,
  );
  const password = "  exact passphrase 🔒  ";
  const started = await startSignup(h.context, null, {
    ...registration,
    consolePassword: password,
  });
  assert.equal(started.view.step, "verify");
  assert.ok(!JSON.stringify(started).includes(password));
  const owner = await confirmEmail(h.context, tokenOf(started), {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });
  assert.equal(owner.view.step, "active");
  const passwordLogin = (value: string) =>
    callDual(
      "signIn",
      { body: { email, password: value }, credential: { kind: "none" } },
      h.context.transport,
    );
  assert.equal((await passwordLogin(password.trim())).status, 401);
  assert.equal((await passwordLogin(password)).kind, "ok");
  const pending = await requestSignInCode(h.context, null, { email });
  const again = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });
  assert.equal(again.view.step, "active");
  assert.ok(!JSON.stringify(h.standIn.requests).includes(password));
  assert.equal(
    h.standIn.outbox.filter((item) => item.kind === "reset").length,
    0,
  );
});

test("a Console setup link goes once to the verified owner's network account and keeps the provider reply private", async () => {
  const h = harness();
  const email = uniqueEmail("console-link");
  const { token, organizationId } = await signUpAndCreate(
    h,
    email,
    "Console setup QA",
  );
  const input = { confirm: true, expectedEmail: email, organizationId };
  await rejectsWith(
    requestConsoleSetupEmail(h.context, null, input),
    "session_required",
  );
  await rejectsWith(
    requestConsoleSetupEmail(h.context, token, { ...input, confirm: false }),
    "invalid_request",
  );
  await rejectsWith(
    requestConsoleSetupEmail(h.context, token, {
      ...input,
      organizationId: "different",
    }),
    "readback_mismatch",
  );
  const member = uniqueEmail("member");
  await inviteTeammate(h.context, token, { consent: true, email: member });
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: h.standIn.latestCode(member, "invite"),
  });
  await rejectsWith(
    requestConsoleSetupEmail(h.context, tokenOf(joined), input),
    "forbidden",
  );
  await rejectsWith(
    requestConsoleSetupEmail(h.context, token, {
      ...input,
      expectedEmail: member,
    }),
    "readback_mismatch",
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/auth\/password$/), 0);
  assert.deepEqual(await requestConsoleSetupEmail(h.context, token, input), {
    requested: true,
  });
  assert.deepEqual(
    h.standIn.outbox.filter((item) => item.kind === "reset"),
    [{ email, kind: "reset" }],
  );
  const sent = h.standIn.requests.find(
    (request) => request.path === "/auth/password",
  );
  assert.deepEqual(sent?.body, { email });
  assert.equal(sent?.authorization, null);
  assert.equal(sent?.apiKey, null);
  assert.equal(sent?.search, "");
  const original = await loadSession(h.context, token);
  assert.ok(original);
  await saveSession(h.context, original, { secrets: { email: member } });
  await rejectsWith(
    requestConsoleSetupEmail(h.context, token, {
      ...input,
      expectedEmail: member,
    }),
    "forbidden",
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/auth\/password$/), 1);
});

test("an unconfirmed Console email request is never resent by the app", async () => {
  const h = harness();
  const email = uniqueEmail("console-lost");
  const { token, organizationId } = await signUpAndCreate(
    h,
    email,
    "Console lost answer QA",
  );
  h.standIn.inject(
    { method: "POST", path: /^\/auth\/password$/, plane: "identity" },
    "network",
    { afterProcessing: true },
  );
  await rejectsWith(
    requestConsoleSetupEmail(h.context, token, {
      confirm: true,
      expectedEmail: email,
      organizationId,
    }),
    "dual_uncertain",
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/auth\/password$/), 1);
  assert.deepEqual(
    h.standIn.outbox.filter((item) => item.kind === "reset"),
    [{ email, kind: "reset" }],
  );
});

test("a new sender signs up, confirms with Dual's own code, creates their organization and lands in it", async () => {
  const h = harness();
  const email = uniqueEmail("fresh");
  const users = await database.query<{ total: number }>(
    'select count(*)::int as total from public."user"',
  );

  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "  Acme   Studio ",
  });
  const token = tokenOf(started);

  assert.deepEqual(started.view, {
    createsWorkspace: true,
    email,
    organizationName: "Acme Studio",
    step: "verify",
  });
  // Dual's own confirmation email; SignuDoc sent nothing.
  assert.equal(h.standIn.outbox.length, 1);
  // A standalone network account: no organization_id was sent.
  const signup = h.standIn.requests.find(
    (request) => request.path === "/organizations/wallets",
  );

  assert.deepEqual(signup?.body, { email });

  // Creating before the email is confirmed is not possible.
  await rejectsWith(
    createOrganization(h.context, token, {
      confirm: true,
      organizationName: "Acme Studio",
    }),
    "wrong_step",
  );

  await rejectsWith(
    confirmEmail(h.context, token, { code: "000000" }),
    "code_rejected",
  );

  const confirmed = await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  assert.deepEqual(confirmed.view, {
    email,
    organizationName: "Acme Studio",
    problem: null,
    step: "create",
  });

  // Nothing is created until the person asks.
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  await rejectsWith(
    createOrganization(h.context, token, {
      confirm: false,
      organizationName: "Acme Studio",
    }),
    "invalid_request",
  );

  const created = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Acme Studio",
  });

  assert.equal(created.view.step, "active");
  assert.ok(created.view.step === "active");

  const organization = h.standIn.organization(created.view.organization.id);
  const account = h.standIn.account(email);

  assert.equal(organization?.ownerId, account?.id);
  assert.match(
    organization?.fqdn ?? "",
    /^acme-studio-[0-9a-f]{8}\.signudoc\.test$/,
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
  assert.equal(
    h.standIn.count("identity", "POST", /^\/organizations\/switch$/),
    1,
  );

  // Switched, then read back as the switched session.
  const switchIndex = h.standIn.requests.findIndex(
    (request) => request.path === "/organizations/switch",
  );
  const readBack = h.standIn.requests
    .slice(switchIndex + 1)
    .map((request) => `${request.method} ${request.path}`);

  assert.deepEqual(readBack, [
    "GET /wallets/me",
    `GET /organizations/${created.view.organization.id}`,
  ]);

  // The workspace and the session are bound to that organization.
  const session = await loadSession(h.context, token);

  assert.equal(session?.row.stage, "active");
  assert.equal(session?.row.accessOrgId, created.view.organization.id);

  // No local account, no Better Auth session, no role.
  const usersAfter = await database.query<{ total: number }>(
    'select count(*)::int as total from public."user"',
  );

  assert.equal(usersAfter.rows[0]?.total, users.rows[0]?.total);

  // Dual's tokens and the email are sealed at rest; the cookie is stored hashed.
  const stored = await database.query<{ id: string; sealed: Buffer }>(
    "select id, sealed from public.dual_workspace_sessions",
  );

  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0]?.id, sessionIdFor(token));
  assert.notEqual(stored.rows[0]?.id, token);
  assert.equal(stored.rows[0]?.sealed.includes(Buffer.from(email)), false);
  assert.equal(
    stored.rows[0]?.sealed.includes(
      Buffer.from(session?.secrets.refreshToken ?? "missing"),
    ),
    false,
  );
});

test("a refresh or a restart resumes from the server's record", async () => {
  const h = harness();
  const email = uniqueEmail("resume");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Resume Co",
  });
  const token = tokenOf(started);

  assert.deepEqual((await readView(h.context, token)).view, {
    createsWorkspace: true,
    email,
    organizationName: "Resume Co",
    step: "verify",
  });

  await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  assert.equal((await readView(h.context, token)).view.step, "create");
  assert.deepEqual((await readView(h.context, null)).view, { step: "start" });
  assert.deepEqual((await readView(h.context, "not-a-token")).view, {
    step: "start",
  });

  // Another code can be asked for while waiting; only for the account's own address.
  const other = await startSignup(h.context, null, {
    consent: true,
    email: uniqueEmail("resend"),
    organizationName: "Other",
  });

  await resendConfirmation(h.context, tokenOf(other));
  assert.equal(
    h.standIn.outbox.filter((message) => message.kind === "confirm").length,
    3,
  );
});

test("an email that already has a Dual account is sent to sign in, and nothing new is created", async () => {
  const h = harness();
  const email = uniqueEmail("existing");

  h.standIn.seedAccount(email);

  await assert.rejects(
    startSignup(h.context, null, {
      consent: true,
      email,
      organizationName: "Second Try",
    }),
    (error) =>
      error instanceof WorkspaceError &&
      error.code === "account_exists" &&
      error.status === 409,
  );
  assert.equal(
    (await database.query("select 1 from public.dual_workspace_sessions"))
      .rowCount,
    0,
  );

  // Signing in with Dual's code, the account owns nothing yet, so the person
  // may create their workspace, by choice.
  const pending = await requestSignInCode(h.context, null, { email });

  assert.deepEqual(pending.view, {
    createsWorkspace: false,
    email,
    organizationName: null,
    step: "sign-in-code",
  });

  const signedIn = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });

  assert.equal(signedIn.view.step, "create");
  assert.notEqual(tokenOf(signedIn), tokenOf(pending));
  assert.equal(await loadSession(h.context, tokenOf(pending)), null);

  const created = await createOrganization(h.context, tokenOf(signedIn), {
    confirm: true,
    organizationName: "Existing Account Co",
  });

  assert.equal(created.view.step, "active");
});

test("an organization made elsewhere is never taken over, whoever owns it", async () => {
  const h = harness();
  const email = uniqueEmail("elsewhere");
  const theirs = h.standIn.seedOrganization(email, {
    fqdn: "made-in-console.example.com",
    name: "Made In Console",
  });
  const pending = await requestSignInCode(h.context, null, { email });
  const signedIn = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });

  assert.deepEqual(signedIn.view, {
    email,
    ownedName: "Made In Console",
    step: "owned-elsewhere",
  });

  // Asking to create does not create a second one, nor adopt the first.
  const asked = await createOrganization(h.context, tokenOf(signedIn), {
    confirm: true,
    organizationName: "Mine Please",
  });

  assert.equal(asked.view.step, "owned-elsewhere");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
  assert.equal(
    h.standIn.requests.some(
      (request) =>
        request.path === "/organizations/switch" ||
        request.path.includes(theirs.id),
    ),
    false,
  );
  await rejectsWith(readOverview(h.context, tokenOf(signedIn)), "wrong_step");
});

test("a local Sandbox owner can connect an existing organization only after fresh exact owner proof", async () => {
  const h = harness();
  const context: WorkspaceContext = {
    ...h.context,
    config: { ...h.context.config, sandboxOrganizationConnection: true },
  };
  const email = uniqueEmail("existing-sandbox-owner");
  const account = h.standIn.seedAccount(email);
  const owned = h.standIn.seedOrganization(email, {
    name: "Existing Sandbox studio",
    fqdn: "existing.example.test",
  });
  const other = h.standIn.seedOrganization(uniqueEmail("unrelated-owner"), {
    name: "Unrelated studio",
    fqdn: "unrelated.example.test",
  });
  const login = async () => {
    const pending = await requestSignInCode(context, null, { email });
    return signIn(context, tokenOf(pending), {
      code: h.standIn.latestCode(email, "otp"),
    });
  };
  const signedIn = await login();
  const token = tokenOf(signedIn);
  assert.deepEqual(signedIn.view, {
    step: "connect-organization",
    email,
    organizations: [{ id: owned.id, name: owned.name, connection: "available" }],
  });
  assert.deepEqual((await readView(context, token)).view, signedIn.view);

  const confirm = { organizationId: owned.id, confirm: true };
  const bind = () => connectExistingOrganization(context, token, confirm);
  await rejectsWith(connectExistingOrganization(h.context, token, confirm), "not_found");
  await rejectsWith(connectExistingOrganization(context, token, { ...confirm, confirm: false }), "invalid_request");
  await rejectsWith(connectExistingOrganization(context, token, { ...confirm, organizationId: other.id }), "forbidden");

  const owner = owned.members[0]!;
  const accepted = owner.inviteStatus;
  owner.inviteStatus = "pending";
  await rejectsWith(bind(), "forbidden");
  owner.inviteStatus = accepted;

  h.standIn.inject({ method: "GET", path: /\/myrole$/, plane: "identity" }, {
    status: 200, body: { name: "member", permissions: [] },
  });
  await rejectsWith(bind(), "readback_mismatch");
  h.standIn.inject({ method: "GET", path: /^\/wallets\/me$/, plane: "identity" }, {
    status: 200, body: {
      id: account.id, account: { address: "0x" + "1".repeat(40) }, activated: true,
      email_verified: true, disabled: false,
    },
  });
  await rejectsWith(bind(), "readback_mismatch");
  assert.equal((await database.query("select 1 from public.dual_workspaces")).rowCount, 0);

  const opened = await bind();
  assert.deepEqual(opened.view, { step: "active", organization: { id: owned.id, name: owned.name } });
  const overview = await readOverview(context, tokenOf(opened));
  assert.equal(overview.role, "owner");
  assert.equal(overview.workspace.organizationId, owned.id);
  assert.equal(overview.account.address, account.address);
  assert.equal(overview.network.name, "Dual Sandbox");
  assert.deepEqual((await login()).view, opened.view);
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 0);
});

test("Mainnet can connect a freshly proved owner to the exact existing organization after explicit consent", async () => {
  const h = harness();
  const bases = { ...h.context.config.bases, network: "mainnet" as const };
  const context = {
    ...h.context,
    config: { ...h.context.config, bases },
    transport: { ...h.context.transport, bases },
  };
  const email = uniqueEmail("mainnet-owner");
  const owned = h.standIn.seedOrganization(email, {
    name: "Owner's existing studio",
    fqdn: "studio.example.org",
  });
  const other = h.standIn.seedOrganization(uniqueEmail("other-owner"), {
    name: "Other studio",
    fqdn: "other.example.org",
  });
  const pending = await requestSignInCode(context, null, { email });
  const signed = await signIn(context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });
  assert.deepEqual(signed.view, {
    step: "connect-organization",
    email,
    organizations: [{ id: owned.id, name: owned.name, connection: "available" }],
  });
  const token = tokenOf(signed);
  await rejectsWith(
    connectExistingMainnetOrganization(h.context, token, {
      organizationId: owned.id,
      confirm: true,
    }),
    "not_found",
  );
  await rejectsWith(
    connectExistingMainnetOrganization(context, token, {
      organizationId: owned.id,
      confirm: false,
    }),
    "invalid_request",
  );
  await rejectsWith(
    connectExistingMainnetOrganization(context, token, {
      organizationId: other.id,
      confirm: true,
    }),
    "forbidden",
  );
  h.standIn.inject(
    { method: "GET", path: /\/myrole$/, plane: "identity" },
    { status: 403 },
  );
  await assert.rejects(
    connectExistingMainnetOrganization(context, token, {
      organizationId: owned.id,
      confirm: true,
    }),
  );
  assert.equal(
    (
      await database.query(
        "select count(*)::int as count from public.dual_workspaces",
      )
    ).rows[0].count,
    0,
  );
  const opened = await connectExistingMainnetOrganization(context, token, {
    organizationId: owned.id,
    confirm: true,
  });
  assert.deepEqual(opened.view, {
    step: "active",
    organization: { id: owned.id, name: owned.name },
  });
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
  assert.equal(
    h.standIn.requests.some((request) => request.plane === "sandbox"),
    false,
  );
});

test("Mainnet connects an existing organization with a missing owner ID after scoped owner proof", async () => {
  const h = harness();
  const bases = { ...h.context.config.bases, network: "mainnet" as const };
  const context = {
    ...h.context,
    config: { ...h.context.config, bases },
    transport: { ...h.context.transport, bases },
  };
  const email = uniqueEmail("mainnet-legacy-owner");
  const legacy = h.standIn.seedOrganization(email, {
    name: "Legacy example",
    fqdn: "legacy.example.org",
  });
  legacy.omitOwnerId = true;
  const normal = h.standIn.seedOrganization(email, {
    name: "Example studio",
    fqdn: "studio.example.org",
  });
  const other = h.standIn.seedOrganization(uniqueEmail("unrelated"), {
    name: "Unrelated organization",
    fqdn: "unrelated.example.org",
  });
  const switchPath = /^\/organizations\/switch$/;
  const rolePath = new RegExp(`^/organizations/${legacy.id}/myrole$`);
  const organizationPath = new RegExp(`^/organizations/${legacy.id}$`);
  const bind = (token: string) =>
    connectExistingMainnetOrganization(context, token, {
      confirm: true,
      organizationId: legacy.id,
    });
  const login = async () => {
    const pending = await requestSignInCode(context, null, { email });
    return signIn(context, tokenOf(pending), {
      code: h.standIn.latestCode(email, "otp"),
    });
  };
  const signed = await login();
  const token = tokenOf(signed);
  const candidate = (organization: { id: string; name: string }) => ({
    connection: "available",
    id: organization.id,
    name: organization.name,
  });
  assert.deepEqual(signed.view, {
    step: "connect-organization",
    email,
    organizations: [candidate(legacy), candidate(normal)],
  });
  assert.deepEqual((await readView(context, token)).view, signed.view);
  assert.equal(h.standIn.count("identity", "POST", switchPath), 0);

  legacy.omitOwnerId = false;
  legacy.ownerId = other.ownerId;
  await rejectsWith(bind(token), "forbidden");
  assert.equal(h.standIn.count("identity", "POST", switchPath), 0);
  legacy.ownerId = normal.ownerId;
  legacy.omitOwnerId = true;

  h.standIn.inject({ method: "GET", path: rolePath, plane: "identity" }, {
    status: 200,
    body: { name: "member", permissions: [] },
  });
  await rejectsWith(bind(token), "readback_mismatch");
  h.standIn.inject({ method: "GET", path: organizationPath, plane: "identity" }, {
    status: 200,
    body: { id: other.id, name: other.name, fqdn: legacy.fqdn },
  });
  await rejectsWith(bind(token), "readback_mismatch");
  assert.equal(
    (await database.query("select count(*)::int as count from public.dual_workspaces")).rows[0].count,
    0,
  );

  const opened = await bind(token);
  assert.deepEqual(opened.view, {
    step: "active",
    organization: { id: legacy.id, name: legacy.name },
  });
  const liveWorkspace = await readMainnetWorkspace(context, tokenOf(opened));
  assert.equal(liveWorkspace.workspace.organizationId, legacy.id);
  await signOut(context, tokenOf(opened));
  const reopened = await login();
  assert.deepEqual(reopened.view, opened.view);
  assert.deepEqual(
    (await database.query("select organization_id from public.dual_workspaces")).rows,
    [{ organization_id: legacy.id }],
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
  const switches = h.standIn.requests.filter(({ path }) => switchPath.test(path));
  assert.ok(switches.length > 0);
  assert.ok(switches.every(({ body }) => (body as { id: string }).id === legacy.id));
});

test("Mainnet self-service opens the verified owner's new workspace and reopens it on sign-in", async (t) => {
  for (const [name, value] of Object.entries({
    SIGNUDOC_MAINNET_PILOT_ORG_ID: "000000000000000000000001",
    SIGNUDOC_MAINNET_PUBLIC_WORKSPACES: "1",
  })) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  const h = harness();
  const bases = { ...h.context.config.bases, network: "mainnet" as const };
  const context = {
    ...h.context,
    config: { ...h.context.config, bases },
    transport: { ...h.context.transport, bases },
  };
  const email = uniqueEmail("mainnet-workspace-owner");
  const started = await startSignup(context, null, {
    consent: true,
    email,
    organizationName: "Mainnet Workspace Example",
  });
  assert.equal(started.view.step, "verify");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  const created = await confirmEmail(context, tokenOf(started), {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });
  assert.ok(created.view.step === "active");
  const { organization } = created.view;
  assert.equal(organization.name, "Mainnet Workspace Example");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
  assert.ok(
    h.standIn.requests.some(
      ({ method, path }) =>
        method === "GET" && path === `/organizations/${organization.id}/myrole`,
    ),
  );

  await signOut(context, tokenOf(created));
  const pending = await requestSignInCode(context, null, { email });
  const reopened = await signIn(context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });
  assert.deepEqual(reopened.view, created.view);
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
  assert.ok(h.standIn.requests.every(({ plane }) => plane === "identity"));
});

test("Mainnet invitation eligibility is shown after sign-in, on refresh and checked again on connect", async (t) => {
  const h = harness();
  const bases = { ...h.context.config.bases, network: "mainnet" as const };
  const context = {
    ...h.context,
    config: { ...h.context.config, bases },
    transport: { ...h.context.transport, bases },
  };
  const email = uniqueEmail("pilot-owner");
  const owned = h.standIn.seedOrganization(email, { name: "Outside studio", fqdn: "outside.example.org" });
  const invited = h.standIn.seedOrganization(uniqueEmail("invited"), { name: "Invited studio", fqdn: "invited.example.org" });
  const priorPilot = process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID;
  t.after(() => {
    if (priorPilot === undefined) delete process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID;
    else process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = priorPilot;
  });
  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = invited.id;
  async function login(address: string) {
    const pending = await requestSignInCode(context, null, { email: address });
    return signIn(context, tokenOf(pending), { code: h.standIn.latestCode(address, "otp") });
  }

  const signed = await login(email);
  const token = tokenOf(signed);
  const status = (connection: string) => ({
    email, step: "connect-organization", organizations: [{ id: owned.id, name: owned.name, connection }],
  });
  assert.deepEqual(signed.view, status("not-invited"));
  assert.deepEqual((await readView(context, token)).view, signed.view);
  await rejectsWith(connectExistingMainnetOrganization(context, token, { organizationId: owned.id, confirm: true }), "forbidden");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations\/switch$/), 0);

  const empty = uniqueEmail("no-pilot-org");
  h.standIn.seedAccount(empty);
  const noOrg = await login(empty);
  assert.deepEqual(noOrg.view, { email: empty, organizations: [], step: "connect-organization" });
  assert.deepEqual((await readView(context, tokenOf(noOrg))).view, noOrg.view);
  await rejectsWith(createOrganization(context, tokenOf(noOrg), {
    confirm: true, organizationName: "Uninvited workspace",
  }), "forbidden");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = owned.id;
  assert.deepEqual((await readView(context, token)).view, status("available"));
  const connected = await connectExistingMainnetOrganization(context, token, { organizationId: owned.id, confirm: true });
  assert.equal(connected.view.step, "active");

  process.env.SIGNUDOC_MAINNET_PILOT_ORG_ID = invited.id;
  assert.equal((await readView(context, tokenOf(connected))).view.step, "connect-organization");
  assert.deepEqual((await login(email)).view, status("not-invited"));
});

test("an existing Sandbox session can read Mainnet without changing its network or sending a network mutation", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("cross-network"),
    "Network Studio",
  );
  h.standIn.organization(organizationId)!.balances.mainnet = BigInt(
    "1230000000000000000",
  );
  await rejectsWith(readMainnetWorkspace(h.context, null), "session_required");
  const data = await readMainnetWorkspace(h.context, token);
  assert.equal(data.workspace.organizationId, organizationId);
  assert.equal(data.network.name, "Dual Mainnet");
  assert.ok(data.balance.state === "ok");
  assert.equal(data.balance.data.display, "1.23");
  const reads = h.standIn.requests.filter(
    (request) => request.plane === "mainnet",
  );
  assert.ok(
    reads.every(
      (request) =>
        request.method === "GET" &&
        request.authorization?.startsWith("Bearer "),
    ),
  );
  assert.deepEqual(
    reads.map((request) => request.path).sort(),
    [
      "/ebus/action-logs",
      "/objects",
      `/organizations/${organizationId}/balance`,
      "/templates",
    ].sort(),
  );
  assert.equal(
    (await readOverview(h.context, token)).network.name,
    "Dual Sandbox",
  );
});

test("a returning sender signs in to their own workspace, found by Dual account id", async () => {
  const h = harness();
  const email = uniqueEmail("returning");
  const { organizationId, token } = await signUpAndCreate(
    h,
    email,
    "Return Ltd",
  );

  await signOut(h.context, token);
  assert.equal(await loadSession(h.context, token), null);
  // Dual was told, with the refresh token.
  const logout = h.standIn.requests.find(
    (request) => request.path === "/auth/logout",
  );

  assert.match(logout?.authorization ?? "", /^Bearer rt_/);

  const pending = await requestSignInCode(h.context, null, {
    email: email.toUpperCase(),
  });
  const code = h.standIn.latestCode(email, "otp");
  assert.ok(code);
  assert.match(code, /[a-z]/);
  assert.match(code, /[A-Z]/);

  await rejectsWith(
    signIn(h.context, tokenOf(pending), { code: code.toUpperCase() }),
    "code_rejected",
  );

  const signedIn = await signIn(h.context, tokenOf(pending), {
    code,
  });

  assert.deepEqual(signedIn.view, {
    organization: { id: organizationId, name: "Return Ltd" },
    step: "active",
  });
  // Still exactly one organization, the same one.
  assert.equal(
    h.standIn.organizationsOwnedBy(h.standIn.account(email)?.id ?? "").length,
    1,
  );
});

test("an expired pending sign-in makes no login call and a deliberate new code restarts it", async () => {
  const h = harness();
  const email = uniqueEmail("expired-sign-in");
  const { token } = await signUpAndCreate(h, email, "Return Again");
  await signOut(h.context, token);
  const pending = await requestSignInCode(h.context, null, { email });
  const code = h.standIn.latestCode(email, "otp");
  h.advance(16 * MINUTE);
  const before = h.standIn.requests.length;
  await rejectsWith(
    signIn(h.context, tokenOf(pending), { code }),
    "session_required",
  );
  assert.equal(h.standIn.requests.length, before);
  const fresh = await requestSignInCode(h.context, tokenOf(pending), { email });
  const signedIn = await signIn(h.context, tokenOf(fresh), {
    code: h.standIn.latestCode(email, "otp"),
  });
  assert.equal(signedIn.view.step, "active");
});

test("a creation whose answer was lost is settled by reading, never sent twice", async () => {
  const h = harness();
  const email = uniqueEmail("lost");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Lost Answer",
  });
  const token = tokenOf(started);

  await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  // Dual creates the organization, but the answer never arrives; and the
  // first look at the memberships fails too.
  h.standIn.inject(
    { method: "POST", path: /^\/organizations$/, plane: "identity" },
    "network",
    { afterProcessing: true },
  );

  h.standIn.inject(
    { method: "GET", path: /^\/organizations$/, plane: "identity" },
    { body: { code: 13 }, status: 500 },
    { times: 4 },
  );

  // The membership read before the creation fails: nothing is sent.
  await rejectsWith(
    createOrganization(h.context, token, {
      confirm: true,
      organizationName: "Lost Answer",
    }),
    "dual_unavailable",
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  // Now the creation goes out once; its answer is lost; the immediate
  // check finds the organization by the domain recorded beforehand.
  const created = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Lost Answer",
  });

  assert.ok(h.standIn.count("identity", "GET", /^\/organizations$/) >= 2);
  assert.equal(created.view.step, "active");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
});

test("an uncertain creation that did not happen goes back to the person, with the same domain", async () => {
  const h = harness();
  const email = uniqueEmail("not-created");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Never Made",
  });
  const token = tokenOf(started);

  await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  // Lost before Dual acted, and the check right after cannot read either
  // (the membership read before the creation goes through).
  h.standIn.inject(
    { method: "POST", path: /^\/organizations$/, plane: "identity" },
    "network",
  );
  h.standIn.inject(
    { method: "GET", path: /^\/organizations$/, plane: "identity" },
    { body: { code: 13 }, status: 500 },
    { skip: 1, times: 3 },
  );

  const first = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Never Made",
  });

  assert.equal(first.view.step, "checking");

  const { rows } = await database.query<{ fqdn: string; status: string }>(
    "select fqdn, status from public.dual_workspaces",
  );

  assert.equal(rows[0]?.status, "dispatched");

  // While it is being checked, "create" never sends again.
  const again = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Never Made",
  });

  assert.equal(again.view.step, "create");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);

  const checked = await checkOrganization(h.context, token);

  assert.equal(checked.view.step, "create");

  const retried = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Never Made",
  });

  assert.equal(retried.view.step, "active");

  const after = await database.query<{ fqdn: string }>(
    "select fqdn from public.dual_workspaces",
  );

  // The domain recorded before the first try is the one used.
  assert.equal(after.rows[0]?.fqdn, rows[0]?.fqdn);
  assert.equal(
    h.standIn.organizationsOwnedBy(h.standIn.account(email)?.id ?? "").length,
    1,
  );
});

test("Dual's rate limits and refusals are passed on, and nothing is half-done", async () => {
  const h = harness();
  const email = uniqueEmail("limited");

  h.standIn.inject(
    { method: "POST", path: /^\/organizations\/wallets$/ },
    { body: { code: 8 }, headers: { "retry-after": "20" }, status: 429 },
  );

  await assert.rejects(
    startSignup(h.context, null, {
      consent: true,
      email,
      organizationName: "Busy",
    }),
    (error) =>
      error instanceof WorkspaceError &&
      error.code === "dual_rate_limited" &&
      error.retryAfterSeconds === 20,
  );

  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Busy",
  });
  const token = tokenOf(started);

  await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });
  h.standIn.inject(
    { method: "POST", path: /^\/organizations$/ },
    { body: { code: 8 }, status: 429 },
  );
  await rejectsWith(
    createOrganization(h.context, token, {
      confirm: true,
      organizationName: "Busy",
    }),
    "dual_rate_limited",
  );

  // Not processed, so the person may simply try again.
  const created = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Busy",
  });

  assert.equal(created.view.step, "active");
});

test("an expired token is refreshed once for many reads, and a dead session ends cleanly", async () => {
  const h = harness();
  const email = uniqueEmail("refresh");
  const { token } = await signUpAndCreate(h, email, "Refresh Co");

  h.advance(16 * MINUTE);

  const mark = h.standIn.requests.length;
  const [overview, again] = await Promise.all([
    readOverview(h.context, token),
    readOverview(h.context, token),
  ]);
  const since = h.standIn.requests.slice(mark);

  assert.equal(overview.balance.state, "ok");
  assert.equal(again.balance.state, "ok");
  // Two requests, seven reads each: still one refresh.
  assert.equal(
    since.filter((request) => request.path === "/auth/refresh-token").length,
    1,
  );

  // Every network read went to the Sandbox, with this organization's token.
  const network = since.filter((request) => request.plane === "sandbox");

  assert.equal(network.length, 10);
  assert.equal(
    since.some(
      (request) =>
        request.plane === "identity" &&
        /\/(balance|faucet)$|^\/(objects|templates|ebus)/.test(request.path),
    ),
    false,
  );

  // Dual ends every session of the account: the next read finds out once,
  // and the session here is gone.
  h.standIn.revokeSessions(email);
  h.advance(16 * MINUTE);
  await rejectsWith(readOverview(h.context, token), "session_ended");
  assert.equal(await loadSession(h.context, token), null);
});

test("sessions expire on the server's clock: idle, absolute and unfinished", async () => {
  const h = harness();
  const { token } = await signUpAndCreate(h, uniqueEmail("idle"), "Idle Co");

  h.advance(13 * 60 * MINUTE);
  assert.equal(await loadSession(h.context, token), null);

  const pending = await requestSignInCode(h.context, null, {
    email: uniqueEmail("pending"),
  });

  h.advance(16 * MINUTE);
  assert.equal(await loadSession(h.context, tokenOf(pending)), null);
  await rejectsWith(
    signIn(h.context, tokenOf(pending), { code: "123456" }),
    "session_required",
  );
});

test("each workspace sees only its own organization", async () => {
  const h = harness();
  const a = await signUpAndCreate(h, uniqueEmail("tenant-a"), "Tenant A");
  const b = await signUpAndCreate(h, uniqueEmail("tenant-b"), "Tenant B");

  assert.notEqual(a.organizationId, b.organizationId);

  const mark = h.standIn.requests.length;
  const overviewA = await readOverview(h.context, a.token);

  assert.equal(overviewA.workspace.organizationId, a.organizationId);
  assert.ok(overviewA.organization.state === "ok");
  assert.equal(overviewA.organization.data.id, a.organizationId);

  // B's organization cannot be named from A's session.
  const before = h.standIn.count("sandbox", "POST", /\/faucet$/);

  await rejectsWith(
    claimFaucet(h.context, a.token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId: b.organizationId,
    }),
    "organization_mismatch",
  );
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), before);

  const lists = await readList(h.context, a.token, "objects");

  assert.equal(lists.workspace.organizationId, a.organizationId);

  // Nothing A's session asked for named B's organization, and every read
  // was answered (the stand-in refuses a token scoped to another one).
  const fromA = h.standIn.requests.slice(mark);

  assert.ok(fromA.length > 0);
  assert.equal(
    fromA.some((request) => request.path.includes(b.organizationId)),
    false,
  );
  assert.ok(lists.items.state === "ok");
});

test("funding: one confirmed click, one POST to the Sandbox, read back", async () => {
  const h = harness();
  const email = uniqueEmail("funded");
  const { organizationId, token } = await signUpAndCreate(
    h,
    email,
    "Funded Co",
  );
  const before = await readFunding(h.context, token);

  assert.ok(before.balance.state === "ok" && before.faucet.state === "ok");
  assert.equal(before.balance.data.baseUnits, "0");
  assert.equal(before.faucet.data.eligible, true);
  assert.equal(before.faucet.data.amount.display, "10,000");
  assert.equal(before.network.host, "api-sandbox.dual.network");

  // Without the person's confirmation, nothing is sent.
  await rejectsWith(
    claimFaucet(h.context, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: false,
      organizationId,
    }),
    "invalid_request",
  );
  // Not the amount they confirmed: nothing is sent.
  await rejectsWith(
    claimFaucet(h.context, token, {
      amount: "5000000000000000000000",
      confirm: true,
      organizationId,
    }),
    "faucet_amount_changed",
  );
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), 0);

  const result = await claimFaucet(h.context, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  });

  assert.equal(result.claim.state, "confirmed");
  assert.equal(result.claim.balanceBefore?.baseUnits, "0");
  assert.equal(result.claim.balanceAfterClaim?.display, "10,000");
  assert.equal(result.claim.balanceReadback?.display, "10,000");
  assert.equal(result.claim.balancesDiffer, false);
  assert.ok(result.faucet.state === "ok");
  assert.equal(result.faucet.data.eligible, false);

  const posts = h.standIn.requests.filter(
    (request) => request.method === "POST" && request.path.endsWith("/faucet"),
  );

  assert.equal(posts.length, 1);
  assert.equal(posts[0]?.plane, "sandbox");
  assert.equal(posts[0]?.hasBody, false);

  // The next claim is refused here before Dual is asked.
  await rejectsWith(
    claimFaucet(h.context, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId,
    }),
    "faucet_not_eligible",
  );
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), 1);

  // Seven days later the session has long ended; signed in again, Dual
  // offers the faucet once more.
  h.advance(FAUCET_COOLDOWN_MS + MINUTE);
  assert.equal(await loadSession(h.context, token), null);

  const pending = await requestSignInCode(h.context, null, { email });
  const signedIn = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
  });
  const next = await readFunding(h.context, tokenOf(signedIn));

  assert.ok(next.faucet.state === "ok");
  assert.equal(next.faucet.data.eligible, true);
});

test("funding: two clicks at once send one claim", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("double"),
    "Double Click",
  );
  const input = {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  };
  const results = await Promise.allSettled([
    claimFaucet(h.context, token, input),
    claimFaucet(h.context, token, input),
  ]);

  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.equal(
    results.filter(
      (result) =>
        result.status === "rejected" &&
        result.reason instanceof WorkspaceError &&
        ["claim_in_progress", "faucet_not_eligible"].includes(
          result.reason.code,
        ),
    ).length,
    1,
  );
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), 1);
});

test("funding: a stale eligible read cannot claim after another request already settled", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("stale-claim"),
    "Stale Claim",
  );
  const input = {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  };
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let held = false;
  const delayedContext: WorkspaceContext = {
    ...h.context,
    transport: {
      ...h.context.transport,
      fetch: async (input, init) => {
        const response = await h.standIn.fetch(input, init);
        const request = new Request(input, init);
        if (
          !held &&
          request.method === "GET" &&
          new URL(request.url).pathname.endsWith("/faucet")
        ) {
          held = true;
          paused.resolve();
          await resume.promise;
        }
        return response;
      },
    },
  };
  const delayed = claimFaucet(delayedContext, token, input);
  await paused.promise;
  try {
    const winner = await claimFaucet(h.context, token, input);
    assert.equal(winner.claim.state, "confirmed");
  } finally {
    resume.resolve();
  }
  await rejectsWith(delayed, "faucet_not_eligible");
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), 1);
});

test("funding: a claim whose answer was lost is settled by reading the faucet", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("lost-claim"),
    "Lost Claim",
  );

  // Dual credits it, but the answer is lost; the reads right after fail too.
  h.standIn.inject(
    { method: "POST", path: /\/faucet$/, plane: "sandbox" },
    "network",
    { afterProcessing: true },
  );
  h.standIn.inject(
    { method: "GET", path: /\/faucet$/, plane: "sandbox" },
    { body: { code: 13 }, status: 500 },
    // The read before the claim goes through.
    { skip: 1, times: 3 },
  );

  const result = await claimFaucet(h.context, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  });

  assert.equal(result.claim.state, "uncertain");
  assert.equal(result.claim.open, true);

  // While it is open, no other claim starts.
  await rejectsWith(
    claimFaucet(h.context, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId,
    }),
    "claim_in_progress",
  );

  const checked = await checkClaim(h.context, token, {
    claimId: result.claim.id,
  });

  assert.equal(checked.claim.state, "confirmed");
  assert.equal(checked.claim.balanceReadback?.display, "10,000");
  assert.equal(h.standIn.count("sandbox", "POST", /\/faucet$/), 1);
});

test("funding: a claim lost before Dual acted is settled as not credited", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("not-applied"),
    "Not Applied",
  );

  h.standIn.inject(
    { method: "POST", path: /\/faucet$/, plane: "sandbox" },
    "network",
  );

  const result = await claimFaucet(h.context, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  });

  assert.equal(result.claim.state, "not_applied");
  assert.equal(result.claim.open, false);
  assert.ok(result.balance.state === "ok");
  assert.equal(result.balance.data.baseUnits, "0");
});

test("funding: Dual's 429 is a cooldown, and a different balance on read-back is shown, not hidden", async () => {
  const h = harness();
  const { organizationId, token } = await signUpAndCreate(
    h,
    uniqueEmail("cooldown"),
    "Cooldown Co",
  );

  h.standIn.inject(
    { method: "POST", path: /\/faucet$/, plane: "sandbox" },
    { body: { code: 8 }, status: 429 },
  );

  const cooled = await claimFaucet(h.context, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  });

  assert.equal(cooled.claim.state, "cooldown");

  // Fees are spent between Dual's answer and the read-back.
  const original = h.standIn.fetch;

  h.context.transport.fetch = async (input, init) => {
    const response = await original(input, init);
    const request = new Request(input, init);

    if (
      request.method === "POST" &&
      new URL(request.url).pathname.endsWith("/faucet")
    ) {
      h.standIn.spend(organizationId, "10000000000000000");
    }

    return response;
  };

  const claimed = await claimFaucet(h.context, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId,
  });

  assert.equal(claimed.claim.state, "confirmed");
  assert.equal(claimed.claim.balanceAfterClaim?.display, "10,000");
  assert.equal(claimed.claim.balanceReadback?.display, "9,999.99");
  assert.equal(claimed.claim.balancesDiffer, true);
  assert.ok(claimed.balance.state === "ok");
  assert.equal(claimed.balance.data.display, "9,999.99");
});

test("a new sign-up verifies and creates in one click; a code request or a refresh never creates", async () => {
  const h = harness();
  const email = uniqueEmail("one-click");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "One Click Co",
  });
  const token = tokenOf(started);

  // Asking for another code, and reading where things stand, create nothing.
  await resendConfirmation(h.context, token);
  await readView(h.context, token);
  await readView(h.context, token);
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  const mark = h.standIn.requests.length;
  const done = await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });

  assert.equal(done.view.step, "active");
  assert.ok(done.view.step === "active");
  assert.equal(done.view.organization.name, "One Click Co");

  // Verified, then the canonical creation: memberships, one creation, the
  // switch, and the read-back as the switched session.
  const calls = h.standIn.requests
    .slice(mark)
    .map((request) => `${request.method} ${request.path}`);

  assert.deepEqual(calls.slice(0, 3), [
    "POST /auth/verify",
    "POST /auth/refresh-token",
    "GET /wallets/me",
  ]);
  assert.equal(
    calls.filter((call) => call === "POST /organizations").length,
    1,
  );
  assert.equal(
    calls.filter((call) => call === "POST /organizations/switch").length,
    1,
  );
  assert.deepEqual(calls.slice(-2), [
    "GET /wallets/me",
    `GET /organizations/${done.view.organization.id}`,
  ]);

  const session = await loadSession(h.context, token);

  assert.equal(session?.row.stage, "active");
  assert.equal(session?.secrets.creationConsentAt, null);
});

test("without a sign-up's own consent, or without the click, verifying never creates", async () => {
  const h = harness();

  // The click without the flag: verified, and the Create step waits.
  const plainEmail = uniqueEmail("no-flag");
  const plain = await startSignup(h.context, null, {
    consent: true,
    email: plainEmail,
    organizationName: "No Flag",
  });
  const plainView = await confirmEmail(h.context, tokenOf(plain), {
    code: h.standIn.latestCode(plainEmail, "confirm"),
  });

  assert.equal(plainView.view.step, "create");

  // The flag without the stored consent: the same.
  const email = uniqueEmail("no-consent");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "No Consent",
  });
  const loaded = await loadSession(h.context, tokenOf(started));

  assert.ok(loaded);
  await saveSession(h.context, loaded, {
    secrets: { creationConsentAt: null },
  });

  const viewed = await readView(h.context, tokenOf(started));

  assert.ok(viewed.view.step === "verify");
  assert.equal(viewed.view.createsWorkspace, false);

  const confirmed = await confirmEmail(h.context, tokenOf(started), {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });

  assert.equal(confirmed.view.step, "create");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
});

test("when the creation in verify-and-create is turned away, the email stays verified and Create retries it", async () => {
  const h = harness();
  const email = uniqueEmail("one-click-busy");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Busy One Click",
  });
  const token = tokenOf(started);

  h.standIn.inject(
    { method: "POST", path: /^\/organizations$/ },
    { body: { code: 8 }, status: 429 },
  );

  const turnedAway = await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });

  assert.equal(turnedAway.view.step, "create");
  assert.ok(turnedAway.view.step === "create");
  assert.match(turnedAway.view.problem ?? "", /too many requests/);
  assert.equal(turnedAway.view.organizationName, "Busy One Click");
  assert.equal(h.standIn.account(email)?.verified, true);

  // A refresh does not try again; the person's click does.
  await readView(h.context, token);
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);

  const created = await createOrganization(h.context, token, {
    confirm: true,
    organizationName: "Busy One Click",
  });

  assert.equal(created.view.step, "active");
});

test("an uncertain creation in verify-and-create is checked, not repeated", async () => {
  const h = harness();
  const email = uniqueEmail("one-click-lost");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Lost One Click",
  });
  const token = tokenOf(started);

  h.standIn.inject(
    { method: "POST", path: /^\/organizations$/, plane: "identity" },
    "network",
    { afterProcessing: true },
  );
  h.standIn.inject(
    { method: "GET", path: /^\/organizations$/, plane: "identity" },
    { body: { code: 13 }, status: 500 },
    { skip: 1, times: 3 },
  );

  const uncertain = await confirmEmail(h.context, token, {
    code: h.standIn.latestCode(email, "confirm"),
    createWorkspace: true,
  });

  assert.equal(uncertain.view.step, "checking");

  const checked = await checkOrganization(h.context, token);

  assert.equal(checked.view.step, "active");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
});

test("a sign-up confirming with a sign-in code instead still verifies and creates on its own click", async () => {
  const h = harness();
  const email = uniqueEmail("fallback");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Carried Over",
  });
  const registered = h.standIn.account(email);

  assert.ok(registered);

  // "Confirm with a sign-in code instead", then "Send a new code": the
  // consent travels with the same address, and nothing is created.
  const first = await requestSignInCode(h.context, tokenOf(started), { email });
  const pending = await requestSignInCode(h.context, tokenOf(first), { email });

  assert.equal(await loadSession(h.context, tokenOf(started)), null);
  assert.equal(await loadSession(h.context, tokenOf(first)), null);
  assert.deepEqual(pending.view, {
    createsWorkspace: true,
    email,
    organizationName: "Carried Over",
    step: "sign-in-code",
  });
  assert.deepEqual(
    (await readView(h.context, tokenOf(pending))).view,
    pending.view,
  );
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);

  const done = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
    createWorkspace: true,
  });

  assert.ok(done.view.step === "active");
  assert.equal(done.view.organization.name, "Carried Over");
  assert.equal(h.standIn.organizationsOwnedBy(registered.id).length, 1);
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 1);
});

test("the sign-in code fallback creates only on the click, and only for the account the sign-up registered", async () => {
  const h = harness();

  // Without the click: signed in, the name offered, and the Create step
  // waits for its own button.
  const plainEmail = uniqueEmail("fallback-plain");
  const plain = await startSignup(h.context, null, {
    consent: true,
    email: plainEmail,
    organizationName: "Plain Fallback",
  });
  const plainPending = await requestSignInCode(h.context, tokenOf(plain), {
    email: plainEmail,
  });
  const plainSignedIn = await signIn(h.context, tokenOf(plainPending), {
    code: h.standIn.latestCode(plainEmail, "otp"),
  });

  assert.deepEqual(plainSignedIn.view, {
    email: plainEmail,
    organizationName: "Plain Fallback",
    problem: null,
    step: "create",
  });
  assert.equal(
    (await loadSession(h.context, tokenOf(plainSignedIn)))?.secrets
      .creationConsentAt,
    null,
  );

  // Another address in the same mailbox is another Dual account: the name
  // is offered, the consent stays behind, and the click creates nothing.
  const local = `fallback${randomUUID().slice(0, 8)}`;
  const signUpAddress = `${local}+signudoc@gmail.com`;
  const otherAddress = `${local}@gmail.com`;

  h.standIn.seedAccount(otherAddress);

  const variant = await startSignup(h.context, null, {
    consent: true,
    email: signUpAddress,
    organizationName: "Variant Co",
  });
  const variantPending = await requestSignInCode(h.context, tokenOf(variant), {
    email: otherAddress,
  });

  assert.deepEqual(variantPending.view, {
    createsWorkspace: false,
    email: otherAddress,
    organizationName: "Variant Co",
    step: "sign-in-code",
  });

  const variantSignedIn = await signIn(h.context, tokenOf(variantPending), {
    code: h.standIn.latestCode(otherAddress, "otp"),
    createWorkspace: true,
  });

  assert.equal(variantSignedIn.view.step, "create");

  // A returning person who never consented here: the flag is ignored.
  const returning = uniqueEmail("returning-flag");

  h.standIn.seedAccount(returning);

  const returningPending = await requestSignInCode(h.context, null, {
    email: returning,
  });
  const returningSignedIn = await signIn(h.context, tokenOf(returningPending), {
    code: h.standIn.latestCode(returning, "otp"),
    createWorkspace: true,
  });

  assert.equal(returningSignedIn.view.step, "create");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
});

test("the consent is bound to the account the sign-up registered: a sign-in for another account never creates", async () => {
  const h = harness();
  const email = uniqueEmail("bound");
  const started = await startSignup(h.context, null, {
    consent: true,
    email,
    organizationName: "Bound Co",
  });
  const pending = await requestSignInCode(h.context, tokenOf(started), {
    email,
  });

  // The pending sign-in is for the account the sign-up registered; should
  // Dual answer for another account id, the consent does not apply.
  const loaded = await loadSession(h.context, tokenOf(pending));

  assert.ok(loaded);
  await saveSession(h.context, loaded, {
    walletId: "0123456789abcdef01234567",
  });

  const signedIn = await signIn(h.context, tokenOf(pending), {
    code: h.standIn.latestCode(email, "otp"),
    createWorkspace: true,
  });

  assert.equal(signedIn.view.step, "create");
  assert.equal(h.standIn.count("identity", "POST", /^\/organizations$/), 0);
});

test("workspaces leave local accounts, the administrator and the sign-up rule alone", async () => {
  const h = harness();
  const adminId = `admin-${randomUUID()}`;
  const adminEmail = uniqueEmail("sole-admin");

  await database.query(
    `insert into public."user" (id, name, email, "emailVerified", role)
     values ($1, 'Sole Admin', $2, true, 'admin')`,
    [adminId, adminEmail],
  );

  try {
    const sessionsBefore = await database.query<{ total: number }>(
      "select count(*)::int as total from public.session",
    );
    const signupRuleBefore = await evaluateSignupRequest(
      uniqueEmail("x"),
      {},
      database,
    );

    // The administrator's own email starts a Dual workspace like any other,
    // and gets nothing of the local account.
    const { token } = await signUpAndCreate(h, adminEmail, "Admin's Own Org");
    const admin = await database.query<{ email: string; role: string }>(
      'select role, email from public."user" where id = $1',
      [adminId],
    );
    const sameEmail = await database.query<{ total: number }>(
      'select count(*)::int as total from public."user" where lower(email) = lower($1)',
      [adminEmail],
    );
    const sessionsAfter = await database.query<{ total: number }>(
      "select count(*)::int as total from public.session",
    );

    assert.deepEqual(admin.rows[0], { email: adminEmail, role: "admin" });
    assert.equal(sameEmail.rows[0]?.total, 1);
    assert.equal(sessionsAfter.rows[0]?.total, sessionsBefore.rows[0]?.total);
    assert.deepEqual(
      await evaluateSignupRequest(uniqueEmail("x"), {}, database),
      signupRuleBefore,
    );

    const workspaceSession = await loadSession(h.context, token);

    assert.equal(workspaceSession?.row.stage, "active");

    // "Use a different email" is not a way out of a signed-in workspace.
    await rejectsWith(restartFlow(h.context, token), "already_active");
  } finally {
    await database.query('delete from public."user" where id = $1', [adminId]);
  }
});
