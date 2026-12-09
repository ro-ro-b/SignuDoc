import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { before, after, test } from "node:test";
import { PDFDocument } from "pdf-lib";
import type pg from "pg";
import { openTestDatabase } from "../db/test-database.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import {
  startSignup,
  confirmEmail,
  createOrganization,
} from "../dual-workspace/flow.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { runAgreementAction } from "./actions.ts";
import type { GeneratedAgreementType } from "./agreement-type.ts";
import { senderPresence } from "./authority.ts";
import { tenantContextFrom } from "./context.ts";
import { createTenantDraft } from "./draft.ts";
import { runKickoffWorker } from "./kickoff.ts";
import { readAgreementKickoffView } from "./kickoff-store.ts";
import { readMainnetAgreementReview } from "./mainnet-review.ts";
import { readTenantAgreement } from "./store.ts";
import { saveTenantTemplate } from "./templates.ts";
import {
  createBulkSendBatch,
  advanceBulkSendBatch,
  cancelBulkSendBatch,
  readBulkSendBatch,
  readMainnetBulkReview,
} from "./bulk-send.ts";
import { proveBulkNative, readBulkNativeRow } from "./bulk-native.ts";

// Real disposable Postgres, fictional PDFs/accounts, and injected Dual/email.
// No hosted calls, actual emails or real customer data.
let database: pg.Pool, storage: StorageService, fixtureDir: string;
const fixtureWorkspaces = new Set<string>();
const SECRET = "bulk-fixture-key-012345678901234567890123456789";
const outbox: TransactionalEmailMessage[] = [];
const email = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);
    return {
      accepted: [message.to],
      rejected: [],
      messageId: `fixture-${outbox.length}`,
    };
  },
  sendBatch: async () => [],
} as unknown as EmailService;
before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  fixtureDir = await mkdtemp(path.join(tmpdir(), "signudoc-bulk-db-"));
  Object.assign(process.env, {
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_SECRET: SECRET,
    EMAIL_DRIVER: "capture",
    EMAIL_CAPTURE_DIR: path.join(fixtureDir, "outbox"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(fixtureDir, "storage"),
  });
  storage = createStorageService();
});
after(async () => {
  if (!database) return;
  const owners = [...fixtureWorkspaces];
  try {
    const values = [owners];
    await database.query(
      `DELETE FROM dual_bulk_native_writes
      WHERE batch_id IN (SELECT id FROM dual_bulk_batches WHERE workspace_id = ANY($1::text[]))`,
      values,
    );
    await database.query(
      `DELETE FROM dual_bulk_rows
      WHERE batch_id IN (SELECT id FROM dual_bulk_batches WHERE workspace_id = ANY($1::text[]))`,
      values,
    );
    await database.query(
      "DELETE FROM dual_bulk_batches WHERE workspace_id = ANY($1::text[])",
      values,
    );
    await database.query(
      "DELETE FROM dual_tenant_agreement_templates WHERE workspace_id = ANY($1::text[])",
      values,
    );
    await database.query(
      "DELETE FROM envelopes WHERE workspace_id = ANY($1::text[])",
      values,
    );
    await database.query(
      "DELETE FROM dual_workspaces WHERE id = ANY($1::text[])",
      values,
    );
  } finally {
    await database.end();
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
  }
});
function harness(network: "sandbox" | "mainnet" = "sandbox") {
  const now = Date.now(),
    standIn = new DualStandIn({ now: () => now, network }),
    key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const workspace: WorkspaceContext = {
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
    now: () => now,
    sleep: async () => {},
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => {},
    },
  };
  const context = tenantContextFrom(workspace.config, {
    workspace,
    database,
    now: () => now,
    sleep: async () => {},
    settleDelaysMs: [0, 0, 0],
    storage: () => storage,
    email: () => email,
    transport: {
      bases: standIn.bases,
      fetch: standIn.fetch,
      sleep: async () => {},
    },
  });
  return { standIn, workspace, context };
}
async function setup(h: ReturnType<typeof harness>, version: 1 | 2 = 2, agreementType?: GeneratedAgreementType) {
  const address = `bulk-${randomUUID()}@example.test`;
  const signup = await startSignup(h.workspace, null, {
    consent: true,
    email: address,
    organizationName: "Fictional Bulk Studio",
  });
  const token = signup.session!.token;
  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(address, "confirm"),
  });
  const active = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: "Fictional Bulk Studio",
  });
  assert.ok(active.view.step === "active");
  if (h.standIn.bases.network === "mainnet") {
    // Fixture credit only: the stand-in has no live provider or faucet.
    h.standIn.spend(
      active.view.organization.id,
      `-${FAUCET_GRANT_BASE_UNITS}`,
      "mainnet",
    );
  } else
    await claimFaucet(h.workspace, token, {
      confirm: true,
      organizationId: active.view.organization.id,
      amount: FAUCET_GRANT_BASE_UNITS,
    });
  const presence = await senderPresence(h.context, token);
  fixtureWorkspaces.add(presence.workspace.id);
  const pdf = await PDFDocument.create();
  pdf.addPage([612, 792]).drawText("Fictional bulk fixture. No legal effect.");
  const source = await createTenantDraft(h.context, presence, {
    filename: "fictional.pdf",
    title: "Template source",
    recordVersion: version,
    pdf: await pdf.save(),
    guests: [
      { name: "Source A", email: `a-${randomUUID()}@example.test` },
      { name: "Source B", email: `b-${randomUUID()}@example.test` },
    ],
  }, { agreementType });
  const template = await saveTenantTemplate(
    h.context,
    presence,
    source.envelopeId,
    { name: "Fictional supply", roleNames: ["Supplier", "Buyer"] },
  );
  const input = {
    confirm: true,
    idempotencyKey: randomUUID(),
    templateId: template.id,
    expiresInDays: 7,
    rows: [1, 2].map((i) => ({
      title: `Fictional batch row ${i}`,
      guests: [
        {
          name: `Supplier ${i}`,
          email: `supplier-${i}-${randomUUID()}@example.test`,
        },
        {
          name: `Buyer ${i}`,
          email: `buyer-${i}-${randomUUID()}@example.test`,
        },
      ],
    })),
  };
  return { presence, input, source };
}
const executeCount = (h: ReturnType<typeof harness>) =>
  h.standIn.count(h.standIn.bases.network, "POST", /^\/ebus\/execute$/);

test("two rows use one immutable template plan and native batch authorization, independently issue, and dispatch once", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    mailBefore = outbox.length;
  const saved = await createBulkSendBatch(h.context, presence, input);
  assert.equal(saved.state, "pending");
  assert.equal(executeCount(h), 0);
  const persisted = await database.query(
    "select plan from dual_bulk_batches where id=$1",
    [saved.batchId],
  );
  const encrypted = await database.query(
    "select private_payload,seal_key_id from dual_bulk_rows where batch_id=$1 order by position",
    [saved.batchId],
  );
  assert.ok(
    encrypted.rows.every(
      (r) =>
        Buffer.isBuffer(r.private_payload) &&
        r.seal_key_id === h.context.key.keyId,
    ),
  );
  for (const row of input.rows)
    for (const guest of row.guests) {
      assert.equal(JSON.stringify(persisted.rows).includes(guest.email), false);
      assert.equal(JSON.stringify(encrypted.rows).includes(guest.email), false);
    }
  const replay = await createBulkSendBatch(h.context, presence, input);
  assert.equal(replay.batchId, saved.batchId);
  await assert.rejects(
    createBulkSendBatch(h.context, presence, {
      ...input,
      rows: [...input.rows].reverse(),
    }),
    /different immutable plan/,
  );
  let waits = 0;
  h.standIn.historyLag = 1;
  h.context.settleDelaysMs = [1];
  h.context.sleep = async () => {
    waits++;
    h.standIn.historyLag = 0;
  };
  const authorized = await advanceBulkSendBatch(
    h.context,
    presence,
    saved.batchId,
    "authorize",
  );
  assert.equal(waits, 1);
  assert.equal(authorized.state, "ready");
  assert.equal(authorized.nativeReadback, "verified");
  assert.equal(authorized.native?.snapshot.prepared_count, 0);
  assert.equal(authorized.native?.snapshot.dispatched_count, 0);
  assert.ok(authorized.rows.every((row) => row.envelopeId === null));
  assert.equal(outbox.length, mailBefore);
  assert.equal(executeCount(h), 1);
  const first = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(first.rows[0]?.state, "dispatched", JSON.stringify(first));
  assert.equal(first.rows[1]?.state, "planned");
  const remaining = await database.query(
    "select private_payload from dual_bulk_rows where batch_id=$1 order by position",
    [saved.batchId],
  );
  assert.equal(remaining.rows[0].private_payload, null);
  assert.ok(Buffer.isBuffer(remaining.rows[1].private_payload));
  const second = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(second.state, "dispatched", JSON.stringify(second));
  assert.equal(second.native?.snapshot.dispatched_count, 2);
  assert.equal(
    (
      await database.query(
        "select count(*)::int as count from dual_bulk_rows where batch_id=$1 and private_payload is not null",
        [saved.batchId],
      )
    ).rows[0].count,
    0,
  );
  assert.equal(new Set(second.rows.map((r) => r.envelopeId)).size, 2);
  assert.equal(new Set(second.rows.map((r) => r.businessRef)).size, 2);
  assert.equal(
    outbox.length - mailBefore,
    2,
    "one first-guest invitation per ordered row",
  );
  const batch = await readBulkNativeRow(database, saved.batchId);
  assert.ok(batch.native_receipt);
  await proveBulkNative(h.context, batch, batch.native_receipt);
  const inspected = await readBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(inspected.nativeReadback, "verified");
  console.log(
    "BULK_FIXTURE " +
      JSON.stringify({
        evidence: "fictional-local-stand-in",
        batch: inspected,
        firstInvitationCount: outbox.length - mailBefore,
      }),
  );
  const before = executeCount(h);
  await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(executeCount(h), before);
  assert.equal(outbox.length - mailBefore, 2);
  const nativeBodies = h.standIn.requests
    .filter((r) => r.plane === "sandbox")
    .map((r) => JSON.stringify(r.body))
    .join("\n");
  for (const row of input.rows)
    for (const guest of row.guests)
      assert.equal(nativeBodies.includes(guest.email), false);
});

test("a lost batch mint stays pending and cannot create any draft or email on replay", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    mailBefore = outbox.length;
  const saved = await createBulkSendBatch(h.context, presence, input);
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
  );
  const first = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(first.state, "pending");
  assert.ok(first.rows.every((r) => r.envelopeId === null));
  const count = executeCount(h);
  await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(executeCount(h), count);
  assert.equal(outbox.length, mailBefore);
});

test("a processed batch mint with lost response reconciles exact public history without another mint", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    saved = await createBulkSendBatch(h.context, presence, input);
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
    { afterProcessing: true },
  );
  const first = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(first.rows[0]?.state, "dispatched", JSON.stringify(first));
  const native = await readBulkNativeRow(database, saved.batchId);
  assert.ok(native.native_receipt);
  await proveBulkNative(h.context, native, native.native_receipt);
  const mints = h.standIn.requests.filter(
    (r) =>
      r.plane === "sandbox" &&
      r.method === "POST" &&
      r.path === "/ebus/execute" &&
      (r.body as { action?: { mint?: { template_id?: string } } })?.action?.mint
        ?.template_id === native.native_template_id,
  );
  assert.equal(mints.length, 1);
});

test("an interrupted draft allocation is held and never replaced", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    saved = await createBulkSendBatch(h.context, presence, input);
  await database.query(
    "update dual_bulk_rows set state='draft_intent' where batch_id=$1 and position=1",
    [saved.batchId],
  );
  const result = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(result.state, "held");
  assert.equal(result.rows[0]?.envelopeId, null);
  const count = executeCount(h);
  const again = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(again.state, "held");
  assert.equal(executeCount(h), count);
});

test("batch tampering blocks later row dispatch while previous rows stay intact", async () => {
  const h = harness(),
    { presence, input } = await setup(h, 1),
    saved = await createBulkSendBatch(h.context, presence, input);
  const first = await advanceBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(first.rows[0]?.state, "dispatched", JSON.stringify(first));
  assert.ok(first.native);
  h.standIn.tamperObject(first.native.objectId, {
    ...first.native.snapshot,
    plan_sha256: "f".repeat(64),
  });
  const mail = outbox.length,
    count = executeCount(h);
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, saved.batchId),
    /readback mismatch/,
  );
  assert.equal(outbox.length, mail);
  assert.equal(executeCount(h), count);
  const read = await readBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(read.rows[0]?.envelopeId, first.rows[0]?.envelopeId);
  assert.equal(read.rows[1]?.envelopeId, null);
  assert.equal(read.nativeReadback, "blocked");
});

test("concurrent continuations cannot allocate or dispatch the same row twice", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    saved = await createBulkSendBatch(h.context, presence, input),
    mail = outbox.length;
  const results = await Promise.all([
    advanceBulkSendBatch(h.context, presence, saved.batchId),
    advanceBulkSendBatch(h.context, presence, saved.batchId),
  ]);
  assert.ok(results.some((r) => r.rows[0]?.state === "dispatched"));
  const latest = await readBulkSendBatch(h.context, presence, saved.batchId);
  assert.equal(latest.rows.filter((r) => r.envelopeId).length, 1);
  assert.equal(outbox.length - mail, 1);
  assert.equal(
    (
      await database.query(
        "select count(*)::int n from dual_bulk_rows where batch_id=$1 and state='dispatched'",
        [saved.batchId],
      )
    ).rows[0].n,
    1,
  );
});

test("uncertain invitation delivery holds the batch and continuation never resends", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    saved = await createBulkSendBatch(h.context, presence, input);
  let attempts = 0;
  const uncertainEmail = {
    send: async () => {
      attempts += 1;
      throw new Error("fixture lost mail-provider response");
    },
    sendBatch: async () => [],
  } as unknown as EmailService;
  const uncertain = { ...h.context, email: () => uncertainEmail };
  const held = await advanceBulkSendBatch(uncertain, presence, saved.batchId);
  assert.equal(held.state, "held", JSON.stringify(held));
  assert.equal(attempts, 1);
  assert.equal(held.rows[1]?.envelopeId, null);
  const again = await advanceBulkSendBatch(uncertain, presence, saved.batchId);
  assert.equal(again.state, "held");
  assert.equal(attempts, 1);
  assert.equal(again.native?.snapshot.stage, "held");
});

test("wrong workspace and invalid batch rows produce no provider dispatch", async () => {
  const h = harness(),
    first = await setup(h),
    second = await setup(h),
    saved = await createBulkSendBatch(h.context, first.presence, first.input),
    calls = executeCount(h);
  await assert.rejects(
    advanceBulkSendBatch(h.context, second.presence, saved.batchId),
    /No such batch/,
  );
  await assert.rejects(
    createBulkSendBatch(h.context, first.presence, {
      ...first.input,
      confirm: false,
    }),
  );
  await assert.rejects(
    createBulkSendBatch(h.context, first.presence, {
      ...first.input,
      rows: [first.input.rows[0]],
    }),
  );
  await assert.rejects(
    createBulkSendBatch(h.context, first.presence, {
      ...first.input,
      rows: [first.input.rows[0], first.input.rows[0]],
    }),
  );
  assert.equal(executeCount(h), calls);
});

test("pending row ciphertext cannot be moved between positions or opened under a different tenant key", async () => {
  const h = harness(),
    { presence, input } = await setup(h),
    saved = await createBulkSendBatch(h.context, presence, input),
    mail = outbox.length;
  const before = await database.query(
    "select private_payload from dual_bulk_rows where batch_id=$1 order by position",
    [saved.batchId],
  );
  await database.query(
    "update dual_bulk_rows set private_payload=$2 where batch_id=$1 and position=1",
    [saved.batchId, before.rows[1].private_payload],
  );
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, saved.batchId),
    /ciphertext or binding/,
  );
  assert.equal(outbox.length, mail);
  assert.ok(
    (await readBulkSendBatch(h.context, presence, saved.batchId)).rows.every(
      (r) => r.envelopeId === null,
    ),
  );
  await database.query(
    "update dual_bulk_rows set private_payload=$2 where batch_id=$1 and position=1",
    [saved.batchId, before.rows[0].private_payload],
  );
  const wrong = {
    ...h.context,
    key: { key: Buffer.alloc(32, 7), keyId: "different-key" },
  };
  await assert.rejects(
    advanceBulkSendBatch(wrong, presence, saved.batchId),
    /tenant key/,
  );
  assert.equal(outbox.length, mail);
});

async function authorizedBatch() {
  const h = harness(),
    { presence, input } = await setup(h);
  const saved = await createBulkSendBatch(h.context, presence, input);
  const authorized = await advanceBulkSendBatch(
    h.context,
    presence,
    saved.batchId,
    "authorize",
  );
  assert.equal(authorized.state, "ready");
  return { h, presence, input, id: saved.batchId, authorized };
}
async function pendingPayloadCount(id: string) {
  return (
    await database.query(
      "select count(*)::int as n from dual_bulk_rows where batch_id=$1 and private_payload is not null",
      [id],
    )
  ).rows[0].n as number;
}

test("owner cancellation updates the exact native batch, erases pending contact payload, and is terminal without drafts or mail", async () => {
  const { h, presence, input, id, authorized } = await authorizedBatch(),
    mail = outbox.length;
  assert.equal(await pendingPayloadCount(id), 2);
  const result = await cancelBulkSendBatch(h.context, presence, id, true);
  assert.equal(result.state, "cancelled");
  assert.equal(result.canContinue, false);
  assert.equal(result.nativeReadback, "verified");
  assert.equal(result.native?.snapshot.stage, "cancelled");
  assert.equal(result.native?.objectId, authorized.native?.objectId);
  assert.equal(result.native?.snapshot.revision, 2);
  assert.notEqual(result.native?.actionId, authorized.native?.actionId);
  assert.equal(result.native?.previousStateHash, authorized.native?.stateHash);
  const batch = await readBulkNativeRow(database, id);
  assert.ok(batch.native_receipt);
  await proveBulkNative(h.context, batch, batch.native_receipt);
  assert.deepEqual(batch.cancel_authorization, authorized.native);
  const journal = await database.query(
    "select revision,receipt from dual_bulk_native_writes where batch_id=$1 order by revision",
    [id],
  );
  assert.equal(journal.rowCount, 2);
  assert.equal(journal.rows[0].receipt.actionId, authorized.native?.actionId);
  assert.equal(journal.rows[1].receipt.actionId, result.native?.actionId);
  assert.equal(await pendingPayloadCount(id), 0);
  assert.ok(
    result.rows.every((r) => r.state === "planned" && r.envelopeId === null),
  );
  for (const row of input.rows)
    for (const guest of row.guests)
      assert.equal(JSON.stringify(batch).includes(guest.email), false);
  const writes = executeCount(h);
  assert.equal(
    (await cancelBulkSendBatch(h.context, presence, id, true)).state,
    "cancelled",
  );
  assert.equal(
    (await advanceBulkSendBatch(h.context, presence, id, "send")).canContinue,
    false,
  );
  assert.equal(
    (await advanceBulkSendBatch(h.context, presence, id, "authorize")).state,
    "cancelled",
  );
  assert.equal(
    (await readBulkSendBatch(h.context, presence, id)).nativeReadback,
    "verified",
  );
  assert.equal(executeCount(h), writes);
  assert.equal(outbox.length, mail);
  console.log(
    "BULK_CANCEL_FIXTURE " +
      JSON.stringify({
        kind: "fictional-local-stand-in",
        result,
        priorAuthorization: authorized.native,
        pendingPayloads: 0,
        nativeWrites: writes,
        mailDelta: outbox.length - mail,
      }),
  );
});

test("uncertain cancellation blocks every advance and retains ciphertext without issuing again", async () => {
  const { h, presence, id } = await authorizedBatch(),
    mail = outbox.length;
  h.standIn.inject(
    { plane: "sandbox", method: "POST", path: /^\/ebus\/execute$/ },
    "network",
  );
  const pending = await cancelBulkSendBatch(h.context, presence, id, true);
  assert.equal(pending.state, "cancel_pending");
  assert.equal(pending.canContinue, false);
  const writes = executeCount(h);
  assert.equal(await pendingPayloadCount(id), 2);
  assert.equal(
    (await advanceBulkSendBatch(h.context, presence, id)).state,
    "cancel_pending",
  );
  assert.equal(
    (await cancelBulkSendBatch(h.context, presence, id, true)).state,
    "cancel_pending",
  );
  assert.equal(
    (await readBulkSendBatch(h.context, presence, id)).nativeReadback,
    "blocked",
  );
  assert.equal(executeCount(h), writes);
  assert.equal(outbox.length, mail);
});

test("lagging cancellation history reconciles read-only before erasure, while concurrent send stays blocked", async () => {
  const { h, presence, id } = await authorizedBatch(),
    mail = outbox.length;
  let reached!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => {
    reached = r;
  });
  const waiting = new Promise<void>((r) => {
    release = r;
  });
  const original = h.context.transport.fetch!;
  h.context.settleDelaysMs = [];
  h.context.transport.fetch = async (input, init) => {
    if (
      String(input).endsWith("/ebus/execute") &&
      String(init?.body).includes('"cancelled"')
    ) {
      reached();
      await waiting;
      const response = await original(input, init);
      h.standIn.historyLag = 1;
      return response;
    }
    return original(input, init);
  };
  const cancellation = cancelBulkSendBatch(h.context, presence, id, true);
  await entered;
  const raced = await advanceBulkSendBatch(h.context, presence, id);
  assert.equal(raced.state, "cancel_pending");
  assert.equal(raced.canContinue, false);
  assert.equal(await pendingPayloadCount(id), 2);
  release();
  assert.equal((await cancellation).state, "cancel_pending");
  assert.equal(await pendingPayloadCount(id), 2);
  const writes = executeCount(h);
  h.standIn.historyLag = 0;
  const reconciled = await cancelBulkSendBatch(h.context, presence, id, true);
  assert.equal(reconciled.state, "cancelled");
  assert.equal(reconciled.nativeReadback, "verified");
  assert.equal(await pendingPayloadCount(id), 0);
  assert.equal(executeCount(h), writes);
  assert.equal(outbox.length, mail);
});

test("cancellation rejects missing confirmation, another workspace owner, unauthorised plan and already-started rows", async () => {
  const { h, presence, id } = await authorizedBatch();
  const other = await setup(h),
    writes = executeCount(h);
  await assert.rejects(
    cancelBulkSendBatch(h.context, presence, id, false),
    /Confirm withdrawal/,
  );
  await assert.rejects(
    cancelBulkSendBatch(h.context, other.presence, id, true),
    /No such batch/,
  );
  const unapproved = await createBulkSendBatch(
    h.context,
    other.presence,
    other.input,
  );
  await assert.rejects(
    cancelBulkSendBatch(h.context, other.presence, unapproved.batchId, true),
    /existing confirmed native/,
  );
  await database.query(
    "update dual_bulk_rows set state='draft_intent' where batch_id=$1 and position=1",
    [id],
  );
  await assert.rejects(
    cancelBulkSendBatch(h.context, presence, id, true),
    /never begun processing/,
  );
  assert.equal(executeCount(h), writes);
  assert.equal(await pendingPayloadCount(id), 2);
});

test("a cancellation intent interrupted before native prepare holds rather than issuing on replay", async () => {
  const { h, presence, id, authorized } = await authorizedBatch(),
    writes = executeCount(h);
  await database.query(
    "update dual_bulk_batches set cancel_requested_at=$2,cancel_authorization=$3 where id=$1",
    [id, h.context.now(), JSON.stringify(authorized.native)],
  );
  const result = await cancelBulkSendBatch(h.context, presence, id, true);
  assert.equal(result.state, "cancel_pending");
  assert.equal(result.canContinue, false);
  assert.equal(await pendingPayloadCount(id), 2);
  assert.equal(
    (await advanceBulkSendBatch(h.context, presence, id)).state,
    "cancel_pending",
  );
  assert.equal(executeCount(h), writes);
});

test("mismatched current native authorization cannot accept cancellation or erase contact payload", async () => {
  const { h, presence, id, authorized } = await authorizedBatch(),
    writes = executeCount(h);
  assert.ok(authorized.native);
  h.standIn.tamperObject(authorized.native.objectId, {
    ...authorized.native.snapshot,
    plan_sha256: "e".repeat(64),
  });
  await assert.rejects(
    cancelBulkSendBatch(h.context, presence, id, true),
    /readback mismatch/,
  );
  assert.equal(
    (await readBulkNativeRow(database, id)).cancel_requested_at,
    null,
  );
  assert.equal(await pendingPayloadCount(id), 2);
  assert.equal(executeCount(h), writes);
});

function mainnetMailFixture(t: { after: (fn: () => void) => void }) {
  // Delivery eligibility is configured; all actual mail remains the injected
  // outbox and all Dual requests remain the in-memory stand-in.
  const env = {
    SIGNUDOC_MAINNET_DELIVERY: "on",
    EMAIL_DRIVER: "resend",
    RESEND_API_KEY: "fixture-not-a-real-key",
    RESEND_FROM_EMAIL: "signing@example.test",
  };
  const prior = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("Mainnet bulk requires exact batch and per-row consent, prepares locally, rejects changed intents and never replays a paid row", async (t) => {
  mainnetMailFixture(t);
  const h = harness("mainnet"),
    { presence, input } = await setup(h);
  const beforeMail = outbox.length;
  const batch = await createBulkSendBatch(h.context, presence, input);
  const id = batch.batchId;
  assert.equal(executeCount(h), 0);
  const unapproved = await advanceBulkSendBatch(
    h.context,
    presence,
    id,
    "prepare",
  );
  assert.equal(unapproved.state, "pending");
  assert.ok(unapproved.rows.every((row) => row.envelopeId === null));
  const review = await readMainnetBulkReview(
    h.context,
    presence,
    id,
    "authorize",
  );
  assert.deepEqual(
    review.rows.map(({ title, guests }) => ({ title, guests })),
    input.rows,
  );
  assert.equal(executeCount(h), 0);
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, id, "authorize"),
    /review and confirm/i,
  );
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, id, "authorize", {
      confirm: true,
      digest: "0".repeat(64),
    }),
    /operation changed/i,
  );
  assert.equal(executeCount(h), 0);
  const consent = { confirm: true, digest: review.digest };
  await advanceBulkSendBatch(h.context, presence, id, "authorize", consent);
  await advanceBulkSendBatch(h.context, presence, id, "authorize", consent);
  assert.equal(executeCount(h), 1);
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, id, "send", consent),
    /prepare the next local draft/i,
  );
  for (const position of [1, 2]) {
    const beforePrepare = executeCount(h);
    const prepared = await advanceBulkSendBatch(
      h.context,
      presence,
      id,
      "prepare",
    );
    assert.equal(prepared.rows[position - 1]?.state, "draft_ready");
    assert.equal(executeCount(h), beforePrepare);
    const rowReview = await readMainnetBulkReview(
      h.context,
      presence,
      id,
      "send",
    );
    assert.equal(rowReview.agreement?.title, input.rows[position - 1].title);
    assert.equal(rowReview.maximumBatchActions, 2);
    assert.equal(rowReview.agreement?.plannedActions.total, 4);
    await assert.rejects(
      advanceBulkSendBatch(h.context, presence, id, "send"),
      /review and confirm/i,
    );
    await assert.rejects(
      advanceBulkSendBatch(h.context, presence, id, "send", consent),
      /operation changed/i,
    );
    assert.equal(executeCount(h), beforePrepare);
    const rowConsent = { confirm: true, digest: rowReview.digest };
    const sent = await advanceBulkSendBatch(
      h.context,
      presence,
      id,
      "send",
      rowConsent,
    );
    assert.equal(
      sent.rows[position - 1]?.state,
      "dispatched",
      JSON.stringify(sent),
    );
    assert.equal(
      sent.rows.filter((row) => row.state === "dispatched").length,
      position,
    );
    const paid = executeCount(h),
      mail = outbox.length;
    await assert.rejects(
      advanceBulkSendBatch(h.context, presence, id, "send", rowConsent),
      /prepare the next local draft/i,
    );
    assert.equal(executeCount(h), paid);
    assert.equal(outbox.length, mail);
  }
  assert.equal(
    (await readBulkSendBatch(h.context, presence, id)).state,
    "dispatched",
  );
  assert.equal(outbox.length - beforeMail, 2);
  assert.equal(
    (
      await database.query(
        "select count(*)::int as count from signudoc_mainnet_operation_fee_reviews where workspace_id=$1",
        [presence.workspace.id],
      )
    ).rows[0].count,
    3,
  );
});

test("Mainnet row review rejects a changed prepared document before native mutation or mail", async (t) => {
  mainnetMailFixture(t);
  const h = harness("mainnet"),
    { presence, input } = await setup(h);
  const { batchId: id } = await createBulkSendBatch(h.context, presence, input);
  const review = await readMainnetBulkReview(
    h.context,
    presence,
    id,
    "authorize",
  );
  await advanceBulkSendBatch(h.context, presence, id, "authorize", {
    confirm: true,
    digest: review.digest,
  });
  const prepared = await advanceBulkSendBatch(
    h.context,
    presence,
    id,
    "prepare",
  );
  const rowReview = await readMainnetBulkReview(
    h.context,
    presence,
    id,
    "send",
  );
  const paid = executeCount(h),
    mail = outbox.length;
  await database.query(
    "update envelopes set title='Changed after review' where id=$1",
    [prepared.rows[0].envelopeId],
  );
  await assert.rejects(
    advanceBulkSendBatch(h.context, presence, id, "send", {
      confirm: true,
      digest: rowReview.digest,
    }),
    /draft changed/i,
  );
  assert.equal(executeCount(h), paid);
  assert.equal(outbox.length, mail);
});

test("Mainnet batch authorization reconciles an uncertain execute without duplicate fees and cancellation needs separate consent", async () => {
  const h = harness("mainnet"),
    { presence, input } = await setup(h);
  const { batchId: id } = await createBulkSendBatch(h.context, presence, input);
  const review = await readMainnetBulkReview(
    h.context,
    presence,
    id,
    "authorize",
  );
  const consent = { confirm: true, digest: review.digest };
  h.standIn.historyLag = 1;
  const pending = await advanceBulkSendBatch(
    h.context,
    presence,
    id,
    "authorize",
    consent,
  );
  assert.equal(pending.state, "pending");
  assert.equal(executeCount(h), 1);
  await advanceBulkSendBatch(h.context, presence, id, "authorize", consent);
  assert.equal(executeCount(h), 1);
  h.standIn.historyLag = 0;
  assert.equal(
    (await advanceBulkSendBatch(h.context, presence, id, "authorize", consent))
      .state,
    "ready",
  );
  const paid = executeCount(h);
  await assert.rejects(
    cancelBulkSendBatch(h.context, presence, id, true),
    /review and confirm/i,
  );
  await assert.rejects(
    cancelBulkSendBatch(h.context, presence, id, true, consent),
    /operation changed/i,
  );
  assert.equal(executeCount(h), paid);
  const cancelReview = await readMainnetBulkReview(
    h.context,
    presence,
    id,
    "cancel",
  );
  const cancelConsent = { confirm: true, digest: cancelReview.digest };
  const original = h.context.transport.fetch!;
  h.context.transport.fetch = async (input, init) => {
    const response = await original(input, init);
    if (
      String(input).endsWith("/ebus/execute") &&
      String(init?.body).includes('"cancelled"')
    )
      h.standIn.historyLag = 1;
    return response;
  };
  assert.equal(
    (await cancelBulkSendBatch(h.context, presence, id, true, cancelConsent))
      .state,
    "cancel_pending",
  );
  await cancelBulkSendBatch(h.context, presence, id, true, cancelConsent);
  assert.equal(executeCount(h), paid + 1);
  h.standIn.historyLag = 0;
  assert.equal(
    (await cancelBulkSendBatch(h.context, presence, id, true, cancelConsent))
      .state,
    "cancelled",
  );
  assert.equal(
    (await cancelBulkSendBatch(h.context, presence, id, true, cancelConsent))
      .state,
    "cancelled",
  );
  assert.equal(executeCount(h), paid + 1);
});

test("Mainnet pending row issuance and uncertain invitation delivery cannot be retried into duplicate fees or mail", async (t) => {
  mainnetMailFixture(t);
  for (const outcome of ["issuance", "invitation"] as const) {
    const h = harness("mainnet"),
      { presence, input } = await setup(h);
    const { batchId: id } = await createBulkSendBatch(
      h.context,
      presence,
      input,
    );
    const authorization = await readMainnetBulkReview(
      h.context,
      presence,
      id,
      "authorize",
    );
    await advanceBulkSendBatch(h.context, presence, id, "authorize", {
      confirm: true,
      digest: authorization.digest,
    });
    await advanceBulkSendBatch(h.context, presence, id, "prepare");
    const review = await readMainnetBulkReview(h.context, presence, id, "send");
    const consent = { confirm: true, digest: review.digest };
    let mailAttempts = 0;
    if (outcome === "issuance") {
      h.standIn.inject(
        { plane: "mainnet", method: "POST", path: /^\/ebus\/execute$/ },
        "network",
      );
    } else {
      h.context.email = () =>
        ({
          send: async () => {
            mailAttempts++;
            throw new Error("fixture lost response");
          },
          sendBatch: async () => [],
        }) as unknown as EmailService;
    }
    const first = await advanceBulkSendBatch(
      h.context,
      presence,
      id,
      "send",
      consent,
    );
    const paid = executeCount(h);
    if (outcome === "issuance") {
      assert.equal(first.rows[0].state, "record_pending");
      const again = await advanceBulkSendBatch(
        h.context,
        presence,
        id,
        "send",
        consent,
      );
      assert.equal(again.rows[0].state, "record_pending");
    } else {
      assert.equal(first.rows[0].state, "held");
      assert.equal(first.native?.snapshot.stage, "held");
      await assert.rejects(
        advanceBulkSendBatch(h.context, presence, id, "send", consent),
        /prepare the next local draft/i,
      );
      assert.equal(mailAttempts, 1);
    }
    assert.equal(executeCount(h), paid);
    assert.equal(first.rows[1].envelopeId, null);
  }
});

test("Mainnet automatic kickoff requires the existing issuance fee and a separate exact optional closure fee", async (t) => {
  mainnetMailFixture(t);
  const h = harness("mainnet");
  const { presence, source } = await setup(h, 2, "service_quote");
  const envelopeId = source.envelopeId;
  const mailBefore = outbox.length;
  const closureDeadline = Math.floor(h.context.now() / 1000) + 7 * 86400;
  const kickoff = { confirm: true, expiresInDays: 7, closureDeadline };
  let deferred = 0;
  const run = (body: Record<string, unknown>) =>
    runAgreementAction(h.context, presence, envelopeId, body, {
      ipAddress: null, userAgent: null,
    }, () => { deferred += 1; });

  await assert.rejects(run({ action: "record", kickoff }), /approve.*Mainnet/i);
  assert.equal(executeCount(h), 0);
  const review = await readMainnetAgreementReview(h.context, presence, envelopeId);
  await run({ action: "record", kickoff, mainnetReviewSha256: review.digest });
  assert.equal(executeCount(h), 1);
  assert.equal(outbox.length, mailBefore);
  const agreement = await readTenantAgreement(database, envelopeId);
  assert.ok(agreement?.objectId && agreement.templateId);
  assert.equal(JSON.parse(agreement.manifest.toString("utf8")).agreement_type, "service_quote");
  const publicObject = await h.standIn.fetch(`${h.standIn.bases.mainnet}/public/objects/${agreement.objectId}`);
  const publicTemplate = await h.standIn.fetch(`${h.standIn.bases.mainnet}/public/templates/${agreement.templateId}`);
  assert.equal(publicObject.status, 200);
  assert.equal(publicTemplate.status, 200);
  const nativeObject = await publicObject.json();
  const nativeTemplate = await publicTemplate.json();
  assert.deepEqual(Object.keys(nativeObject.custom), ["fingerprint"]);
  assert.match(nativeObject.custom.fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(nativeObject.metadata, { name: "Receipt" });
  assert.match(nativeTemplate.name, /^receipt-[0-9a-f]{32}$/);
  assert.deepEqual(nativeTemplate.object.custom, { fingerprint: "" });
  assert.deepEqual(nativeTemplate.object.metadata, { name: "Receipt" });
  await runKickoffWorker(h.context);
  assert.equal(executeCount(h), 1);
  assert.equal(outbox.length, mailBefore);
  assert.equal((await readAgreementKickoffView(database, envelopeId, "draft"))?.requiresOwnerClosure, true);
  await assert.rejects(run({ action: "resume_kickoff", confirm: true }), /authorize the additional Mainnet fees/i);
  const preview = await run({ action: "review_fees", request: { action: "resume_kickoff" } });
  assert.ok(preview.feeReview);
  assert.equal(preview.feeReview.operation, "closure_policy");
  assert.equal(preview.feeReview.maximumActions, 1);
  await assert.rejects(run({ action: "resume_kickoff", confirm: true, mainnetReviewSha256: "0".repeat(64) }), /operation changed/i);
  const result = await run({ action: "resume_kickoff", confirm: true, mainnetReviewSha256: preview.feeReview.digest });
  assert.equal(result.sent?.delivery, "sent");
  assert.equal(result.sent?.expiresAt, closureDeadline);
  assert.equal(deferred, 0, "the owner-authorized closure stays with the owner request");
  assert.equal(executeCount(h), 2);
  assert.equal(outbox.length, mailBefore + 1);
  const closure = await database.query(
    `SELECT public_template_name, template_id FROM dual_tenant_closure_actions WHERE actor = $1`,
    [agreement.ownerAddress],
  );
  assert.equal(closure.rowCount, 1);
  assert.match(closure.rows[0].public_template_name, /^receipt-[0-9a-f]{32}$/);
  const closureTemplate = await h.standIn.fetch(`${h.standIn.bases.mainnet}/public/templates/${closure.rows[0].template_id}`);
  assert.equal(closureTemplate.status, 200);
  const nativeClosureTemplate = await closureTemplate.json();
  assert.equal(nativeClosureTemplate.name, closure.rows[0].public_template_name);
  assert.deepEqual(nativeClosureTemplate.object.metadata, { name: "Receipt" });
  await runKickoffWorker(h.context);
  assert.equal(executeCount(h), 2);
  assert.equal(outbox.length, mailBefore + 1);
});

test("Mainnet automatic kickoff releases ordinary invitations after delayed exact issuance without a second fee", async (t) => {
  mainnetMailFixture(t);
  const h = harness("mainnet");
  const { presence, source } = await setup(h);
  const envelopeId = source.envelopeId;
  const mailBefore = outbox.length;
  const review = await readMainnetAgreementReview(h.context, presence, envelopeId);

  h.standIn.pendingReads = 80;
  const result = await runAgreementAction(h.context, presence, envelopeId, {
    action: "record",
    kickoff: { confirm: true, expiresInDays: 14 },
    mainnetReviewSha256: review.digest,
  }, { ipAddress: null, userAgent: null });
  assert.equal(result.sent, undefined);
  assert.equal(executeCount(h), 1);
  assert.equal(outbox.length, mailBefore);
  await database.query("DELETE FROM dual_workspace_sessions WHERE id=$1", [presence.session.row.id]);
  for (const log of h.standIn.actionLogs) log.pendingReadsLeft = 0;
  await runKickoffWorker(h.context);
  assert.equal(executeCount(h), 1);
  assert.equal(outbox.length, mailBefore + 1);
  assert.equal((await readAgreementKickoffView(database, envelopeId, "sent"))?.state, "started");
  await runKickoffWorker(h.context);
  assert.equal(outbox.length, mailBefore + 1);
});
