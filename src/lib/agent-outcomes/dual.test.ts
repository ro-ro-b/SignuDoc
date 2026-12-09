import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import type { DbPool } from "../db/connection.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { sha256Hex } from "../dual-tenant/snapshot.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { WorkspaceAccess } from "../dual-workspace/console.ts";
import { deriveWorkspaceKey, randomId } from "../dual-workspace/crypto.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import {
  OutcomeApprovalHeld,
  OutcomeApprovalPending,
  outcomeApprovalFingerprint,
  proveOutcomeOwner,
  publishOutcomeApproval,
  verifyOutcomeApproval,
  type OutcomeApproval,
  type OutcomeApprovalExpectation,
  type OutcomePublicationProgress,
} from "./dual.ts";

const fixedTime = 1_796_000_000_000;
const initial = (): OutcomePublicationProgress => ({
  templateClaimed: false,
  templateId: null,
  nonce: null,
  actionId: null,
  receipt: null,
});
const writes = (standIn: DualStandIn) => [
  standIn.count("sandbox", "POST", /^\/templates$/),
  standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
];
const expected = (approval: OutcomeApproval): OutcomeApprovalExpectation => ({
  approvalId: approval.approvalId,
  revision: approval.revision,
  deliverableSha256: approval.deliverableSha256,
  action: approval.action,
  issuer: approval.issuer,
  destination: approval.destination,
});

async function fixture() {
  let time = fixedTime;
  const now = () => time;
  const setTime = (value: number) => {
    time = value;
  };
  const standIn = new DualStandIn({ now });
  const { key, keyId } = deriveWorkspaceKey(
    "local outcome approval test key of sufficient length",
  );
  const context = tenantContextFrom(
    {
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key,
      keyId,
      secureCookies: true,
      standIn: true,
    },
    {
      database: {} as DbPool,
      now,
      sleep: async () => {},
      settleDelaysMs: [],
      transport: {
        bases: standIn.bases,
        fetch: standIn.fetch,
        sleep: async () => {},
      },
    },
  );
  context.workspace.transport.fetch = standIn.fetch;

  async function owner(slug: string): Promise<SenderPresence> {
    const email = `${slug}@example.test`;
    const fqdn = `${slug}.signudoc.test`;
    const post = async (
      path: string,
      body: unknown,
      token?: string,
      sandbox = false,
    ) => {
      const response = await standIn.fetch(
        new URL(path, sandbox ? standIn.bases.sandbox : standIn.bases.identity),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
      );
      assert.equal(response.status, 200);
      return response.json();
    };
    const registered = (await post("/organizations/wallets", { email })) as {
      access_token: string;
      wallet: { id: string; account: { address: string } };
    };
    await post("/auth/verify", {
      email,
      code: standIn.latestCode(email, "confirm"),
    });
    const organization = (await post(
      "/organizations",
      { fqdn, name: slug },
      registered.access_token,
    )) as { id: string };
    const scoped = (await post(
      "/organizations/switch",
      { id: organization.id },
      registered.access_token,
    )) as { access_token: string };
    await post(
      `/organizations/${organization.id}/faucet`,
      undefined,
      scoped.access_token,
      true,
    );
    const walletId = registered.wallet.id;
    const walletAddress = registered.wallet.account.address;
    const workspace = {
      id: randomId("ws"),
      organizationId: organization.id,
      organizationName: slug,
      status: "active" as const,
      fqdn,
      walletId,
      walletAddress,
      lastProblem: null,
      activatedAt: now(),
      createdAt: now(),
      updatedAt: now(),
      dispatchedAt: now(),
    };
    const session: SenderPresence["session"] = {
      row: {
        id: `test-${slug}`,
        role: "owner",
        stage: "active",
        walletId,
        workspaceId: workspace.id,
        accessOrgId: organization.id,
        accessExpiresAt: now() + 60_000,
        createdAt: now(),
        expiresAt: now() + 60_000,
        lastSeenAt: now(),
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        version: 1,
        sealed: Buffer.alloc(0),
        keyId,
      },
      secrets: {
        accessToken: scoped.access_token,
        creationConsentAt: null,
        email,
        memberChoices: null,
        organizationName: slug,
        ownedElsewhere: null,
        refreshToken: null,
        walletAddress,
      },
    };
    return {
      workspace,
      session,
      access: new WorkspaceAccess(context.workspace, session, organization.id),
    };
  }
  const [sender, receiver] = await Promise.all([
    owner("fictional-issuer"),
    owner("fictional-receiver"),
  ]);
  const [issuer, receivingOwner] = await Promise.all([
    proveOutcomeOwner(context, sender),
    proveOutcomeOwner(context, receiver),
  ]);
  const destination = { ...receivingOwner, workspaceId: randomUUID() };
  const approval = (): OutcomeApproval => ({
    approvalId: randomUUID(),
    approvedAt: fixedTime,
    expiresAt: fixedTime + 60_000,
    action: "booking_request",
    revision: 1,
    destination,
    issuer,
    deliverableSha256: sha256Hex("private proposed booking outcome"),
    salt: randomBytes(32).toString("hex"),
  });
  function journal(start = initial()) {
    let state = start;
    const save = async (next: OutcomePublicationProgress) => {
      state = structuredClone(next);
    };
    return { read: () => state, save };
  }
  return {
    approval,
    context,
    journal,
    now,
    receiver,
    sender,
    setTime,
    standIn,
  };
}

test("publishes one opaque commitment per approval and verifies independently on public Dual reads", async () => {
  const { approval, context, journal, now, sender, standIn } = await fixture();
  const first = approval();
  const entry = journal();
  let consent = 0;
  standIn.beforeRequest = ({ method, path, body }) => {
    if (method !== "POST") return;
    if (path === "/templates") {
      assert.equal(entry.read().templateClaimed, true);
      assert.equal(consent, 1);
      assert.equal(
        Object.keys(
          (body as { object: { custom: object } }).object.custom,
        ).join(),
        "fingerprint",
      );
    }
    if (path === "/ebus/execute") {
      assert.notEqual(entry.read().nonce, null);
      assert.equal(consent, 2);
      assert.deepEqual(body, {
        action: {
          mint: {
            template_id: entry.read().templateId,
            num: 1,
            data: {
              custom: { fingerprint: outcomeApprovalFingerprint(first) },
            },
          },
        },
        nonce: entry.read().nonce,
      });
    }
  };
  const receipt = await publishOutcomeApproval(
    context,
    sender,
    first,
    entry.read(),
    entry.save,
    async () => {
      consent++;
    },
  );
  assert.deepEqual(entry.read().receipt, receipt);
  assert.deepEqual(writes(standIn), [1, 1]);

  let publicReads = 0;
  standIn.beforeRequest = ({ method, path, authorization, apiKey }) => {
    assert.equal(method, "GET");
    assert.match(path, /^\/public\//);
    assert.equal(authorization, null);
    assert.equal(apiKey, null);
    publicReads++;
  };
  assert.deepEqual(
    await verifyOutcomeApproval(context, first, receipt, expected(first), now),
    receipt,
  );
  assert.equal(publicReads, 4);
  standIn.beforeRequest = null;

  const second = approval();
  const next = journal({
    ...initial(),
    templateClaimed: entry.read().templateClaimed,
    templateId: receipt.templateId,
  });
  const secondReceipt = await publishOutcomeApproval(
    context,
    sender,
    second,
    next.read(),
    next.save,
  );
  assert.equal(secondReceipt.templateId, receipt.templateId);
  assert.notEqual(secondReceipt.objectId, receipt.objectId);
  assert.notEqual(secondReceipt.nonce, receipt.nonce);
  assert.deepEqual(writes(standIn), [1, 2]);
  assert.deepEqual(
    await publishOutcomeApproval(
      context,
      sender,
      first,
      entry.read(),
      entry.save,
    ),
    receipt,
  );
  assert.deepEqual(writes(standIn), [1, 2]);
});

test("a receipt binds the actual bytes, issuer, desk, action, revision and current validity window", async () => {
  const { approval, context, journal, now, sender, standIn } = await fixture();
  const value = approval();
  const entry = journal();
  const receipt = await publishOutcomeApproval(
    context,
    sender,
    value,
    entry.read(),
    entry.save,
  );
  const binding = expected(value);
  for (const changed of [
    { ...binding, approvalId: randomUUID() },
    { ...binding, revision: 2 },
    { ...binding, deliverableSha256: sha256Hex("altered bytes") },
    { ...binding, action: "publishing_review" as const },
    {
      ...binding,
      destination: { ...binding.destination, workspaceId: randomUUID() },
    },
    {
      ...binding,
      destination: { ...binding.destination, organizationId: "a".repeat(24) },
    },
    {
      ...binding,
      destination: { ...binding.destination, address: "0x" + "b".repeat(40) },
    },
    { ...binding, issuer: { ...binding.issuer, workspaceId: randomId("ws") } },
    {
      ...binding,
      issuer: { ...binding.issuer, organizationId: "c".repeat(24) },
    },
    {
      ...binding,
      issuer: { ...binding.issuer, address: "0x" + "d".repeat(40) },
    },
  ]) {
    await assert.rejects(
      verifyOutcomeApproval(context, value, receipt, changed, now),
      { code: "mismatch" },
    );
    await assert.rejects(
      verifyOutcomeApproval(
        context,
        { ...value, ...changed },
        receipt,
        changed,
        now,
      ),
      { code: "mismatch" },
    );
  }
  await assert.rejects(
    verifyOutcomeApproval(
      context,
      { ...value, salt: "f".repeat(64) },
      receipt,
      binding,
      now,
    ),
    { code: "mismatch" },
  );
  await assert.rejects(
    verifyOutcomeApproval(
      context,
      { ...value, expiresAt: value.expiresAt + 1 },
      receipt,
      binding,
      now,
    ),
    { code: "mismatch" },
  );
  await assert.rejects(
    verifyOutcomeApproval(
      context,
      value,
      { ...receipt, nonce: receipt.nonce + 1 },
      binding,
      now,
    ),
    { code: "mismatch" },
  );
  await assert.rejects(
    verifyOutcomeApproval(
      context,
      value,
      receipt,
      binding,
      () => value.approvedAt - 1,
    ),
    { code: "not_ready" },
  );
  await assert.rejects(
    verifyOutcomeApproval(
      context,
      value,
      receipt,
      binding,
      () => value.expiresAt,
    ),
    { code: "not_ready" },
  );
  let reads = 0;
  await assert.rejects(
    verifyOutcomeApproval(context, value, receipt, binding, () =>
      reads++ === 0 ? now() : value.expiresAt,
    ),
    { code: "not_ready" },
  );
  standIn.tamperObject(receipt.objectId, { fingerprint: "f".repeat(64) });
  await assert.rejects(
    verifyOutcomeApproval(context, value, receipt, binding, now),
    { code: "mismatch" },
  );
  assert.deepEqual(writes(standIn), [1, 1]);
});

test("reconciles a lost template response and a lost mint response with zero repeat writes", async () => {
  const { approval, context, journal, sender, standIn } = await fixture();
  const value = approval();
  const entry = journal();
  const publish = () =>
    publishOutcomeApproval(context, sender, value, entry.read(), entry.save);
  standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/templates$/ },
    "network",
    { afterProcessing: true },
  );
  await assert.rejects(publish(), { code: "dual_uncertain" });
  assert.equal(entry.read().templateClaimed, true);
  assert.equal(entry.read().templateId, null);
  assert.deepEqual(writes(standIn), [1, 0]);

  standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
    { afterProcessing: true },
  );
  await assert.rejects(publish(), { code: "dual_uncertain" });
  assert.notEqual(entry.read().templateId, null);
  assert.equal(entry.read().actionId, null);
  assert.notEqual(entry.read().nonce, null);
  assert.deepEqual(writes(standIn), [1, 1]);

  const receipt = await publish();
  assert.deepEqual(entry.read().receipt, receipt);
  assert.deepEqual(writes(standIn), [1, 1]);
  assert.equal(standIn.actionLogs.length, 1);
});

test("only a matching in-progress action returns the pending signal, with the original dispatch pinned", async () => {
  const { approval, context, journal, sender, standIn } = await fixture();
  const value = approval();
  const entry = journal();
  const publish = () =>
    publishOutcomeApproval(context, sender, value, entry.read(), entry.save);
  standIn.pendingReads = 10;
  await assert.rejects(
    publish(),
    (error: unknown) =>
      error instanceof OutcomeApprovalPending &&
      error.reason === "outcome_approval_pending",
  );
  const original = entry.read();
  assert.equal(original.actionId, standIn.actionLogs[0]!.id);
  assert.equal(original.nonce, standIn.actionLogs[0]!.nonce);

  let revise: (row: Record<string, unknown>) => Record<string, unknown> = (
    row,
  ) => row;
  context.transport.fetch = async (input, init) => {
    const response = await standIn.fetch(input, init);
    if (new Request(input).url.includes("/public/action-logs?")) {
      const payload = (await response.json()) as {
        action_logs: Record<string, unknown>[];
      };
      return Response.json({ action_logs: payload.action_logs.map(revise) });
    }
    return response;
  };

  for (const status of ["queued", "processing", "submitted"]) {
    revise = (row) => ({ ...row, status });
    await assert.rejects(publish(), OutcomeApprovalPending);
  }
  for (const altered of [
    { account: value.destination.address },
    { nonce: original.nonce! + 1 },
    { name: "transfer" },
    { params: { template_id: "a".repeat(24) } },
    { params: { data_hash: "0x" + "f".repeat(64) } },
    { params: { num: 2 } },
    { params: { to: value.destination.address } },
    { affected_objects: [{ id: "a".repeat(24), template_id: "b".repeat(24) }] },
  ]) {
    revise = (row) => ({ ...row, status: "pending", ...altered });
    await assert.rejects(publish(), {
      code: "mismatch",
      message: /differs from the saved approval mint/,
    });
  }
  for (const status of ["failed", "provider-added-status"]) {
    revise = (row) => ({ ...row, status });
    await assert.rejects(
      publish(),
      (error: unknown) =>
        error instanceof OutcomeApprovalHeld &&
        error.nativeStatus ===
          (status === "failed" ? "failed" : "unrecognized") &&
        /Review the saved action/.test(error.message),
    );
    assert.deepEqual(entry.read(), original);
  }
  assert.deepEqual(writes(standIn), [1, 1]);
});

test("pins a recovered in-progress or failed mint before returning its status", async (t) => {
  for (const status of ["pending", "failed"] as const) {
    await t.test(status, async () => {
      const { approval, context, journal, sender, standIn } = await fixture();
      const value = approval();
      const entry = journal();
      const publish = () =>
        publishOutcomeApproval(
          context,
          sender,
          value,
          entry.read(),
          entry.save,
        );
      standIn.pendingReads = 1;
      standIn.inject(
        { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
        "network",
        { afterProcessing: true },
      );
      await assert.rejects(publish(), { code: "dual_uncertain" });
      assert.equal(entry.read().actionId, null);
      standIn.actionLogs[0]!.status = status;

      await assert.rejects(
        publish(),
        status === "pending" ? OutcomeApprovalPending : OutcomeApprovalHeld,
      );
      assert.equal(entry.read().actionId, standIn.actionLogs[0]!.id);
      assert.equal(entry.read().nonce, standIn.actionLogs[0]!.nonce);
      assert.equal(entry.read().receipt, null);
      assert.deepEqual(writes(standIn), [1, 1]);

      if (status === "pending") {
        await assert.rejects(publish(), OutcomeApprovalPending);
        assert.equal((await publish()).actionId, entry.read().actionId);
      } else {
        await assert.rejects(publish(), OutcomeApprovalHeld);
        assert.equal(entry.read().receipt, null);
      }
      assert.deepEqual(writes(standIn), [1, 1]);
    });
  }
});

test("missing nonce readback stays pending until a different completed native action occupies that nonce", async () => {
  const { approval, context, journal, sender, standIn } = await fixture();
  const first = journal();
  const receipt = await publishOutcomeApproval(
    context,
    sender,
    approval(),
    first.read(),
    first.save,
  );
  const value = approval();
  const entry = journal({
    ...initial(),
    templateClaimed: true,
    templateId: receipt.templateId,
  });
  const publish = () =>
    publishOutcomeApproval(context, sender, value, entry.read(), entry.save);
  standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
  );
  await assert.rejects(publish(), { code: "dual_uncertain" });
  const heldNonce = entry.read().nonce;
  await assert.rejects(publish(), { code: "dual_uncertain" });
  assert.equal(entry.read().nonce, heldNonce);
  assert.deepEqual(writes(standIn), [1, 2]);
  standIn.transferObject(receipt.objectId, value.destination.address);
  const recovered = await publish();
  assert.notEqual(recovered.nonce, heldNonce);
  assert.deepEqual(writes(standIn), [1, 3]);
});

test("Mainnet, a different owner, an expired approval and a failed checkpoint cause zero native writes", async () => {
  const { approval, context, journal, receiver, sender, setTime, standIn } =
    await fixture();
  const value = approval();
  const entry = journal();
  const mainnet = {
    ...context,
    transport: {
      ...context.transport,
      bases: { ...context.transport.bases, network: "mainnet" as const },
    },
  };
  await assert.rejects(
    publishOutcomeApproval(mainnet, sender, value, entry.read(), entry.save),
    { code: "forbidden" },
  );
  await assert.rejects(
    publishOutcomeApproval(context, receiver, value, entry.read(), entry.save),
    { code: "mismatch" },
  );
  await assert.rejects(
    publishOutcomeApproval(context, sender, value, entry.read(), async () => {
      throw Error("checkpoint unavailable");
    }),
    /checkpoint unavailable/,
  );
  await assert.rejects(
    publishOutcomeApproval(
      context,
      sender,
      value,
      entry.read(),
      async (next) => {
        await entry.save(next);
        if (next.templateClaimed) setTime(value.expiresAt);
      },
    ),
    { code: "not_ready" },
  );
  assert.equal(entry.read().templateClaimed, false);
  assert.deepEqual(writes(standIn), [0, 0]);
});
