import assert from "node:assert/strict";
import test from "node:test";
import type { DbExecutor } from "../db/connection.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { tenantDataHash } from "../dual-tenant/snapshot.ts";
import type { IssuanceJournalRow } from "./journal.ts";
import { settleNativeIssuance } from "./native.ts";

const nonce = 7;
const organizationId = "1".repeat(24);
const templateId = "2".repeat(24);
const wallet = "0xb640a563bb2c436daf2401485e17223c1dd36e87";
const checksumWallet = "0xb640A563Bb2C436Daf2401485E17223C1Dd36E87";
const fingerprint = "4".repeat(64);
const publicReceiptId = "d".repeat(32);

function fixture(
  stage: "template" | "mint",
  providerCode: number,
  options: {
    actionNonce?: () => number;
    mintedCount?: () => number;
    pendingMint?: boolean;
    publicReceiptId?: string;
    read?: (url: URL) => Response | undefined;
  } = {},
) {
  const reference = "SDOC-0123456789ABCDEF0123";
  const hasTemplate = stage === "mint";
  const row: IssuanceJournalRow = {
    network: "sandbox",
    mainnet_organization_id: null,
    mainnet_fee_rate: null,
    publishing_wallet: wallet,
    workspace_id: "synthetic-workspace",
    request_id: "aa104c28-d92c-44d3-baf4-ee7bc84d8891",
    reference,
    issuer_held: false,
    pdf_bytes: Buffer.alloc(0),
    issuer_key: "synthetic-key",
    fingerprint,
    public_receipt_id: options.publicReceiptId ?? null,
    template_dispatched: hasTemplate,
    template_id: hasTemplate ? templateId : null,
    mint_nonce: options.pendingMint ? nonce : null,
    action_id: null,
    anchor: null,
    private_title: null,
    status_tracking: false,
    closing_balance_cents: null,
    document_type: "other",
    upload_sha256: fingerprint,
    proof: {
      issuer: "First Quote Studio",
      reference,
      documentType: "other",
      fileSha256: fingerprint,
      signature: "synthetic-signature",
    },
  };
  const dispatches: string[] = [];
  const writes: Array<{ template: boolean; nonce: number | null }> = [];
  const db = {
    async query(_sql: string, values: unknown[]) {
      assert.equal(values[0], row.workspace_id);
      assert.equal(values[1], row.request_id);
      writes.push({
        template: values[2] === true,
        nonce: values[4] as number | null,
      });
      return { rowCount: 1 };
    },
  } as unknown as DbExecutor;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = url.pathname;
    const currentNonce = options.actionNonce?.() ?? nonce;
    if (request.method === "POST" && path === "/ebus/prepare") {
      const { action } = await request.json();
      return Response.json({
        action,
        challenge: "synthetic-challenge",
        nonce: currentNonce,
      });
    }
    if (request.method === "POST") {
      assert.equal(path, hasTemplate ? "/ebus/execute" : "/templates");
      assert.notEqual(writes.length, 0);
      dispatches.push(path);
      return Response.json({ code: providerCode }, { status: 503 });
    }
    const reply = options.read?.(url);
    if (reply) return reply;
    if (path === "/templates") return Response.json({ templates: [] });
    if (path === "/ebus/nonce") return Response.json({ nonce: currentNonce });
    if (path === "/public/objects") return Response.json({ objects: [] });
    if (path === "/public/action-logs")
      return Response.json({ action_logs: [] });
    assert.equal(path, `/templates/${templateId}`);
    return Response.json({
      id: templateId,
      name: options.publicReceiptId
        ? `receipt-${options.publicReceiptId}`
        : `document-receipt-${fingerprint}`,
      owner: wallet,
      actions: [{ name: "mint", access: { type: "private" } }],
      factory: {
        max_supply: 1,
        minted_count: options.mintedCount?.() ?? (options.pendingMint ? 1 : 0),
      },
      object: {
        custom: { fingerprint: "" },
        metadata: {
          name: options.publicReceiptId ? "Receipt" : "Issued document receipt",
        },
      },
      public_access: { custom: ["fingerprint"] },
    });
  };
  const transport = {
    bases: {
      identity: "https://identity.example.test",
      sandbox: "https://sandbox.example.test",
    },
    fetch,
    sleep: async () => {},
  };
  const context = { transport, now: Date.now } as unknown as TenantContext;
  const presence = {
    workspace: { id: row.workspace_id, organizationId, walletAddress: wallet },
    access: {
      credential: () => ({ token: "synthetic-session", organizationId }),
    },
  } as unknown as SenderPresence;
  return {
    dispatches,
    row,
    writes,
    settle: (database: DbExecutor = db) =>
      settleNativeIssuance(context, presence, database, row),
  };
}

const objectId = "5".repeat(24);
const actionId = "6".repeat(24);
const changeId = "7".repeat(24);
const differentId = "8".repeat(24);
const issuedAt = "2026-11-30T10:08:47.928Z";
const stateHash = `0x${"a".repeat(64)}`;

function recoveryFixture(opaqueReceipt = false) {
  const otherAction = {
    account: checksumWallet,
    id: differentId,
    name: "update",
    nonce,
    status: "completed",
  };
  const mint = {
    account: checksumWallet,
    id: actionId,
    name: "mint",
    nonce,
    status: "completed",
    params: {
      data_hash: tenantDataHash({ fingerprint }),
      num: 1,
      template_id: templateId,
    },
    when_created: issuedAt,
    affected_objects: [
      {
        change_type: "create",
        id: objectId,
        next_state_hash: stateHash,
        state_change_id: changeId,
        template_id: templateId,
      },
    ],
  };
  const origin = {
    action_id: actionId,
    action_name: "mint",
    current_owner: checksumWallet,
    id: changeId,
    next_nonce: 1,
    next_state_hash: stateHash,
    object_id: objectId,
    prev_nonce: 0,
  };
  const provider = {
    actionNonce: nonce,
    mintedCount: 1,
    objects: { objects: [{ id: objectId, template_id: templateId }], next: "" },
    objectsStatus: 200,
    history: { state_changes: [origin], next: "" },
    directObject: {
      id: objectId,
      template_id: templateId,
      owner: checksumWallet,
      nonce: 1,
      custom: { fingerprint },
      metadata: { name: opaqueReceipt ? "Receipt" : "Issued document receipt" },
      state_hash: stateHash,
    },
    detail: { action_logs: [mint] } as {
      action_logs: Array<Partial<typeof mint>>;
    },
    // The wallet list cannot return the held nonce in its first 25 entries.
    activity: Array.from({ length: 26 }, (_, index) => ({
      ...otherAction,
      id: (100 + index).toString(16).padStart(24, "0"),
      nonce: nonce + 26 - index,
    })),
  };
  const reads: string[] = [];
  const recovery = fixture("mint", 15, {
    actionNonce: () => provider.actionNonce,
    mintedCount: () => provider.mintedCount,
    pendingMint: true,
    ...(opaqueReceipt && { publicReceiptId }),
    read(url) {
      const query = url.searchParams;
      switch (url.pathname) {
        case "/public/objects":
          reads.push("template objects");
          assert.equal(query.get("template_id"), templateId);
          assert.equal(query.get("limit"), "2");
          return Response.json(provider.objects, {
            status: provider.objectsStatus,
          });
        case `/public/objects/${objectId}/state-changes`:
          reads.push("creation history");
          return Response.json(provider.history);
        case `/public/objects/${objectId}`:
          reads.push("exact object");
          return Response.json(provider.directObject);
        case "/public/action-logs":
          if (query.has("id")) {
            reads.push("exact action");
            assert.equal(query.get("limit"), "1");
            return Response.json(provider.detail);
          }
          reads.push("recent wallet activity");
          assert.equal(query.get("account"), checksumWallet);
          return Response.json({ action_logs: provider.activity.slice(0, 25) });
        case "/ebus/nonce":
          return undefined;
        case `/templates/${templateId}`:
          reads.push("exact template");
          return undefined;
        default:
          throw new Error(`Unexpected request ${url.pathname}`);
      }
    },
  });
  return { ...recovery, provider, mint, origin, otherAction, reads };
}

test("recovers the original mint after 26 newer actions without another mint", async () => {
  const { provider, reads, row, dispatches, settle } = recoveryFixture();
  assert.equal(provider.activity.length, 26);
  assert.ok(provider.activity.every((entry) => entry.nonce > nonce));
  await settle();
  assert.deepEqual(reads, [
    "template objects",
    "creation history",
    "exact action",
    "exact object",
    "exact template",
  ]);
  assert.deepEqual(row.anchor, {
    objectId,
    actionId,
    templateId,
    owner: wallet,
    actor: wallet,
    issuedAt,
  });
  assert.equal(row.action_id, actionId);
  assert.equal(row.mint_nonce, nonce);
  assert.deepEqual(dispatches, []);
});

const held = { name: "TenantError", code: "dual_uncertain", status: 503 };

test("opaque issuance requires the generic public object metadata and recovers without reminting", async () => {
  const { provider, row, dispatches, settle } = recoveryFixture(true);
  Object.assign(provider.directObject.metadata, { category: "other" });
  await assert.rejects(settle, held);
  assert.equal(row.anchor, null);

  provider.directObject.metadata = { name: "Issued document receipt" };
  await assert.rejects(settle, held);
  assert.equal(row.anchor, null);

  provider.directObject.metadata = { name: "Receipt" };
  await settle();
  assert.equal(row.public_receipt_id, publicReceiptId);
  assert.deepEqual(row.anchor, {
    objectId,
    actionId,
    templateId,
    owner: wallet,
    actor: wallet,
    issuedAt,
  });
  assert.deepEqual(dispatches, []);
});

test("missing or nonterminal readback stays held and can settle later", async () => {
  const { provider, origin, mint, settle, dispatches, row, writes } =
    recoveryFixture();
  provider.history.state_changes = [];
  await assert.rejects(settle, held);
  provider.history.state_changes = [origin];
  provider.detail.action_logs = [{ ...mint, status: "pending" }];
  await assert.rejects(settle, held);
  assert.equal(row.action_id, null);
  assert.equal(row.mint_nonce, nonce);
  assert.deepEqual(writes, []);
  provider.detail.action_logs = [mint];
  await settle();
  assert.equal(row.anchor?.actionId, actionId);
  assert.deepEqual(dispatches, []);
});

for (const [condition, alter] of Object.entries({
  "an unreadable object list": ({ provider }) => {
    provider.objectsStatus = 503;
  },
  "a delayed object outside recent wallet activity": ({ provider }) => {
    provider.objects.objects = [];
  },
  "an unrelated template": ({ provider }) => {
    provider.objects.objects[0]!.template_id = differentId;
  },
  "a second object": ({ provider }) => {
    provider.objects.objects.push({ id: differentId, template_id: templateId });
  },
  "an incomplete object list": ({ provider }) => {
    provider.objects.next = "after-object";
  },
  "a history that refers to another object": ({ origin }) => {
    origin.object_id = differentId;
  },
  "a malformed history": ({ origin }) => {
    Object.assign(origin, { action_id: 123 });
  },
  "a history with the wrong state-change ID": ({ origin }) => {
    origin.id = differentId;
  },
  "a history with another page": ({ provider }) => {
    provider.history.next = "after-history";
  },
  "an action response that names another ID": ({ mint }) => {
    mint.id = differentId;
  },
  "an action with the wrong recipient": ({ mint }) => {
    Object.assign(mint.params, { to: `0x${"b".repeat(40)}` });
  },
  "an action with the wrong data hash": ({ mint }) => {
    mint.params.data_hash = stateHash;
  },
  "a current object with the wrong owner": ({ provider }) => {
    provider.directObject.owner = `0x${"b".repeat(40)}`;
  },
  "an inexact competing receipt": ({ provider, otherAction }) => {
    provider.objects.objects = [];
    provider.activity = [otherAction];
    provider.detail.action_logs = [{ ...otherAction, nonce: nonce + 1 }];
  },
  "a completed conflict while the template already has an object": ({
    provider,
    otherAction,
  }) => {
    provider.objects.objects = [];
    provider.activity = [otherAction];
    provider.detail.action_logs = [otherAction];
  },
  "a completed conflict when prepare gives the original nonce again": ({
    provider,
    otherAction,
  }) => {
    provider.objects.objects = [];
    provider.mintedCount = 0;
    provider.activity = [otherAction];
    provider.detail.action_logs = [otherAction];
  },
} satisfies Record<
  string,
  (setup: ReturnType<typeof recoveryFixture>) => void
>)) {
  test(`retains the original nonce when Dual returns ${condition}`, async () => {
    const recovery = recoveryFixture();
    alter(recovery);
    const { settle, dispatches, row, writes } = recovery;
    await assert.rejects(settle, held);
    assert.equal(row.mint_nonce, nonce);
    assert.equal(row.action_id, null);
    assert.equal(row.anchor, null);
    assert.deepEqual(writes, []);
    assert.deepEqual(dispatches, []);
  });
}

test("a displaced nonce cannot dispatch a second mint for a legacy copy of the same PDF", async () => {
  const { otherAction, provider, settle, row, dispatches, writes } =
    recoveryFixture();
  provider.objects.objects = [];
  provider.activity = [otherAction];
  provider.detail.action_logs = [otherAction];
  provider.mintedCount = 0;
  provider.actionNonce = nonce + 1;
  const sibling = {
    request_id: "other-request",
    reference: "SDOC-FEDCBA9876543210ABCD",
  };
  const db = {
    async query(_sql: string, values: unknown[]) {
      assert.deepEqual(values, [
        row.workspace_id,
        row.upload_sha256,
        false,
        row.request_id,
        "sandbox",
      ]);
      return { rows: [sibling] };
    },
  } as unknown as DbExecutor;
  await assert.rejects(settle(db), { code: "duplicate_document", status: 409 });
  assert.equal(row.mint_nonce, nonce);
  assert.deepEqual(writes, []);
  assert.deepEqual(dispatches, []);
});

test("a confirmed other action permits one new dispatch at a greater nonce on an unminted template", async () => {
  const { otherAction, provider, settle, row, dispatches, writes } =
    recoveryFixture();
  Object.assign(row, { source_guarded: true });
  provider.objects.objects = [];
  provider.activity = [otherAction];
  provider.detail.action_logs = [otherAction];
  provider.mintedCount = 0;
  provider.actionNonce = nonce + 1;
  await assert.rejects(settle, held);
  assert.equal(row.mint_nonce, nonce + 1);
  assert.deepEqual(writes, [{ template: true, nonce: nonce + 1 }]);
  assert.deepEqual(dispatches, ["/ebus/execute"]);
});

for (const stage of ["template", "mint"] as const) {
  const before = { template: stage === "mint", nonce: null };
  const during = { template: true, nonce: stage === "mint" ? nonce : null };

  test(`${stage} preserves eligibility after Dual explicitly refuses to take the request`, async () => {
    const { dispatches, writes, settle } = fixture(stage, 14);
    await assert.rejects(settle, {
      name: "TenantError",
      code: "dual_unavailable",
      status: 503,
    });
    assert.equal(dispatches.length, 1);
    assert.deepEqual(writes, [during, before]);
  });

  test(`${stage} keeps an ambiguous 503 held for check-only reconciliation`, async () => {
    const { dispatches, writes, settle } = fixture(stage, 15);
    const uncertain = (error: unknown) =>
      error instanceof TenantError && error.code === "dual_uncertain";
    await assert.rejects(settle, uncertain);
    await assert.rejects(settle, uncertain);
    assert.equal(dispatches.length, 1);
    assert.deepEqual(writes, [during]);
  });
}
