import {
  setNativeRetentionPolicy,
  readNativeRetentionGate,
  readNativeRetentionReceipt,
  reconcileNativeRetention,
  nativeRetentionDue,
  lockWorkspaceNativeRetention,
} from "./retention-native.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "./config.ts";
import { deriveWorkspaceKey } from "./crypto.ts";
import { claimFaucet } from "./faucet.ts";
import { confirmEmail, startSignup, type FlowResult } from "./flow.ts";
import { joinWithInvitation } from "./members.ts";
import type { WorkspaceContext } from "./session.ts";
import { DualStandIn, FAUCET_GRANT_BASE_UNITS } from "./stand-in.ts";
import { inviteTeammate } from "./team.ts";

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
  await database.query("delete from dual_retention_native_writes");
  await database.query("delete from dual_retention_native");
  await database.end();
});

beforeEach(async () => {
  await database.query("delete from dual_retention_native_writes");
  await database.query("delete from dual_retention_native");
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

const executes = (h: Harness) =>
  h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
const setPolicy = (
  h: Harness,
  token: string,
  expectedRevision: number,
  durationDays: number | null,
) =>
  setNativeRetentionPolicy(h.tenant, token, {
    confirm: true,
    expectedRevision,
    durationDays,
    effectiveAt: START,
  });

test("native retention mints one bound policy and updates the same object; only fresh Dual proof authorizes expiry", async () => {
  const h = harness(),
    owner = await createOwner(h, "Retention Fixture");
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const first = await setPolicy(h, owner.token, 0, 30);
  assert.equal(first.state, "confirmed", JSON.stringify(first));
  assert.ok(first.state === "confirmed");
  const receipt = first.receipt;
  assert.equal(receipt.policy.revision, 1);
  assert.equal(executes(h), 1);
  const beforeReads = h.standIn.requests.length;
  const gate = await readNativeRetentionGate(h.tenant, receipt, receipt);
  assert.equal(gate.allowRemoval, true, JSON.stringify(gate));
  assert.equal(nativeRetentionDue(gate, START - 31 * 86400000, START), true);
  assert.equal(nativeRetentionDue(gate, START - 29 * 86400000, START), false);
  assert.equal(
    nativeRetentionDue(gate, START - 31 * 86400000, START + 6000),
    false,
  );
  assert.ok(
    h.standIn.requests
      .slice(beforeReads)
      .every(
        (r) =>
          r.method === "GET" && r.authorization === null && r.apiKey === null,
      ),
  );
  await assert.rejects(setPolicy(h, owner.token, 0, 30), /Stale/);
  assert.equal(executes(h), 1);
  const second = await setPolicy(h, owner.token, 1, null);
  assert.ok(second.state === "confirmed", JSON.stringify(second));
  assert.equal(second.receipt.objectId, receipt.objectId);
  assert.equal(second.receipt.templateId, receipt.templateId);
  assert.equal(second.receipt.policy.revision, 2);
  assert.equal(executes(h), 2);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 1);
  assert.equal(
    (await readNativeRetentionGate(h.tenant, receipt, receipt)).allowRemoval,
    false,
  );
  assert.equal(
    (await readNativeRetentionGate(h.tenant, second.receipt, second.receipt))
      .allowRemoval,
    false,
  );
  const next = await setPolicy(h, owner.token, 2, 7);
  assert.ok(next.state === "confirmed", JSON.stringify(next));
  assert.equal(
    (await readNativeRetentionGate(h.tenant, next.receipt, next.receipt))
      .allowRemoval,
    true,
  );
  h.standIn.tamperObject(next.receipt.objectId, {
    ...next.receipt.policy,
    duration_days: 1,
  });
  assert.equal(
    (await readNativeRetentionGate(h.tenant, next.receipt, next.receipt))
      .allowRemoval,
    false,
  );
});

test("a lost native policy response is reconciled without another mint or update", async () => {
  const h = harness(),
    owner = await createOwner(h, "Lost Policy Fixture");
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
    { afterProcessing: true },
  );
  const first = await setPolicy(h, owner.token, 0, 30);
  assert.ok(first.state === "confirmed", JSON.stringify(first));
  assert.equal(executes(h), 1);
  const again = await reconcileNativeRetention(
    h.tenant,
    first.receipt.workspaceId,
  );
  assert.equal(again.state, "confirmed");
  assert.equal(executes(h), 1);
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
  );
  const pending = await setPolicy(h, owner.token, 1, 7);
  assert.equal(pending.state, "pending");
  assert.equal(executes(h), 2);
  assert.equal(
    (await readNativeRetentionGate(h.tenant, first.receipt, first.receipt))
      .allowRemoval,
    false,
  );
  const repeated = await setPolicy(h, owner.token, 1, 3);
  assert.equal(repeated.state, "pending");
  assert.equal(executes(h), 2);
  assert.equal(
    (await readNativeRetentionReceipt(database, first.receipt.workspaceId))
      ?.policy.duration_days,
    30,
  );
});

test("absent, unavailable and mismatched bindings cannot authorize removal", async () => {
  const h = harness(),
    owner = await createOwner(h, "Closed Policy Fixture");
  const presence = await senderPresence(h.tenant, owner.token);
  const binding = {
    workspaceId: presence.workspace.id,
    organizationId: owner.organizationId,
    ownerAddress: presence.workspace.walletAddress!,
  };
  assert.equal(
    (await readNativeRetentionGate(h.tenant, binding, null)).allowRemoval,
    false,
  );
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const result = await setPolicy(h, owner.token, 0, 7);
  assert.ok(result.state === "confirmed", JSON.stringify(result));
  assert.equal(
    (
      await readNativeRetentionGate(
        h.tenant,
        { ...binding, organizationId: "f".repeat(24) },
        result.receipt,
      )
    ).allowRemoval,
    false,
  );
  h.standIn.inject(
    { plane: "sandbox", method: "GET", path: /^\/public\/objects\// },
    "network",
    { times: 10 },
  );
  assert.equal(
    (await readNativeRetentionGate(h.tenant, binding, result.receipt))
      .allowRemoval,
    false,
  );
});

test("lost template creation is recovered by name once, never duplicated", async () => {
  const h = harness(),
    owner = await createOwner(h, "Template Loss Fixture");
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/templates$/ },
    "network",
    { afterProcessing: true },
  );
  const result = await setPolicy(h, owner.token, 0, 30);
  assert.ok(result.state === "confirmed", JSON.stringify(result));
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 1);
  assert.equal(executes(h), 1);
});

test("simultaneous owner clicks create at most one policy object", async () => {
  const h = harness(),
    owner = await createOwner(h, "Concurrent Policy Fixture");
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const results = await Promise.allSettled([
    setPolicy(h, owner.token, 0, 30),
    setPolicy(h, owner.token, 0, 7),
  ]);
  assert.ok(
    results.some(
      (result) =>
        result.status === "fulfilled" && result.value.state === "confirmed",
    ),
  );
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 1);
  assert.equal(executes(h), 1);
  assert.equal(
    (
      await database.query(
        "select count(*)::int n from dual_retention_native_writes",
      )
    ).rows[0].n,
    1,
  );
});

test("a member cannot publish a retention policy and a mismatched prepared action never dispatches", async () => {
  const h = harness(),
    owner = await createOwner(h, "Owner Policy Fixture");
  const joined = await joinWithInvitation(h.context, null, {
    confirm: true,
    link: await invite(h, owner, uniqueEmail("member")),
  });
  await assert.rejects(setPolicy(h, tokenOf(joined), 0, 1));
  assert.equal(executes(h), 0);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 0);
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/prepare$/ },
    {
      status: 200,
      body: {
        nonce: 0,
        challenge: "fixture",
        action: { burn: { id: "f".repeat(24) } },
      },
    },
  );
  await assert.rejects(setPolicy(h, owner.token, 0, 30), /different action/);
  assert.equal(executes(h), 0);
});

test("archive transaction holds the policy against concurrent owner changes", async () => {
  const h = harness(),
    owner = await createOwner(h, "Locked Sweeper Fixture");
  await claimFaucet(h.context, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const saved = await setPolicy(h, owner.token, 0, 30);
  assert.ok(saved.state === "confirmed");
  const tx = await database.connect();
  try {
    await tx.query("begin");
    assert.equal(
      await lockWorkspaceNativeRetention(tx, saved.receipt.workspaceId),
      true,
    );
    const gate = await readNativeRetentionGate(
      { ...h.tenant, database: tx },
      saved.receipt,
      saved.receipt,
    );
    assert.equal(gate.allowRemoval, true);
    const attempted = await setPolicy(h, owner.token, 1, null);
    assert.equal(attempted.state, "pending");
    assert.equal(executes(h), 1);
    await tx.query("commit");
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
  const forever = await setPolicy(h, owner.token, 1, null);
  assert.ok(forever.state === "confirmed");
  assert.equal(
    (await readNativeRetentionGate(h.tenant, forever.receipt, forever.receipt))
      .allowRemoval,
    false,
  );
});
