import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "../../db/test-database.ts";
import type { TenantTransport } from "../../dual-tenant/client.ts";
import { newBusinessRef, TENANT_STAGES } from "../../dual-tenant/protocol.ts";
import { buildTenantSnapshot } from "../../dual-tenant/snapshot.ts";
import { readWorkspace } from "../../dual-workspace/store.ts";
import { consoleAccessFor, type ReadyProviderActor } from "../relations.ts";
import { checkProviderAccess } from "./access.ts";
import { statementCsv } from "./export.ts";
import { loadProviderOperations, type ProviderOperationsDeps } from "./load.ts";
import {
  readProviderRates,
  recordProviderRate,
  RateRecordError,
} from "./rates.ts";
import { statementPeriods } from "./statement.ts";

// Fictional fixtures only: four workspaces in one database. P is the provider,
// A and B are its two independently owned clients, and U is an unrelated
// workspace whose rows look just like the clients' and must never be read.

const DAY = 24 * 60 * 60 * 1000;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const dualId = () => hex(12);

type Workspace = {
  id: string;
  organizationId: string;
  wallet: string;
  name: string;
};

async function workspace(
  db: pg.Pool,
  name: string,
  now: number,
  status = "active",
): Promise<Workspace> {
  const id = randomUUID();
  const organizationId = dualId();
  const wallet = "0x" + hex(20);
  await db.query(
    `INSERT INTO dual_workspaces (id, wallet_id, wallet_address, organization_id, organization_name, fqdn, status, created_at, updated_at)
     VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $7)`,
    [id, wallet, organizationId, name, `${id}.example.test`, status, now],
  );
  return { id, organizationId, wallet, name };
}

async function envelope(
  db: pg.Pool,
  ws: Workspace,
  input: {
    status: string;
    title: string;
    expiresAt?: number | null;
    completed?: boolean;
  },
  now: number,
) {
  const id = randomUUID();
  const seconds = Math.floor(now / 1000);
  await db.query(
    `INSERT INTO envelopes (id, workspace_id, title, status, source_pdf_key, source_pdf_filename,
       source_pdf_size_bytes, source_pdf_hash, page_count, signed_pdf_key, signed_pdf_sha256,
       completed_at, created_at, expires_at)
     VALUES ($1, $2, $3, $4, 'private/source', 'Confidential source.pdf', 100, $5, 1,
       CASE WHEN $6 THEN 'private/final' END, CASE WHEN $6 THEN $7::text END,
       CASE WHEN $6 THEN $8::bigint END, $8::bigint, $9::bigint)`,
    [
      id,
      ws.id,
      input.title,
      input.status,
      "1".repeat(64),
      input.completed ?? false,
      "2".repeat(64),
      seconds,
      input.expiresAt ?? null,
    ],
  );
  return id;
}

/** A completed agreement whose every stage Dual confirmed by exact readback. */
async function completedAgreement(
  db: pg.Pool,
  ws: Workspace,
  now: number,
  released: boolean,
  startedAt = now,
) {
  const envelopeId = await envelope(
    db,
    ws,
    {
      status: "completed",
      title: "Confidential lease for Jane Citizen",
      completed: true,
    },
    now,
  );
  const manifest = Buffer.from("{}");
  const manifestSha256 = createHash("sha256").update(manifest).digest("hex");
  const businessRef = newBusinessRef();
  const objectId = dualId();
  await db.query(
    `INSERT INTO dual_tenant_agreements (
       envelope_id, workspace_id, organization_id, wallet_id, owner_address, business_ref,
       template_name, manifest, manifest_sha256, source_sha256, object_id, seal_key_id,
       created_at, updated_at, completion_released_at, registration
     ) VALUES ($1, $2, $3, $2, $4, $5, $6, $7, $8, $9, $10, 'test', $11, $12, $13, $14)`,
    [
      envelopeId,
      ws.id,
      ws.organizationId,
      ws.wallet,
      businessRef,
      `test-${envelopeId}`,
      manifest,
      manifestSha256,
      "1".repeat(64),
      objectId,
      startedAt,
      now,
      released ? now : null,
      released ? "{}" : null,
    ],
  );
  const actions: string[] = [];
  for (const stage of TENANT_STAGES) {
    const snapshot = buildTenantSnapshot(
      { businessRef, organizationId: ws.organizationId },
      stage,
      {
        source_sha256: "1".repeat(64),
        manifest_sha256: manifestSha256,
        first_sha256: "4".repeat(64),
        second_sha256: "5".repeat(64),
        final_sha256: "2".repeat(64),
      },
    );
    const action = dualId();
    actions.push(action);
    await db.query(
      `INSERT INTO dual_tenant_writes (
         envelope_id, step, attempt, credential, request_sha256, snapshot, dispatch, settled,
         result_id, object_id, facts, confirmed_at, created_at, updated_at
       ) VALUES ($1, $2, 1, 'session', $3, $4, 'accepted', 'confirmed', $5, $6, $7, $8, $8, $8)`,
      [
        envelopeId,
        stage,
        "1".repeat(64),
        JSON.stringify(snapshot),
        action,
        objectId,
        JSON.stringify({ action_id: action, account: ws.wallet }),
        now,
      ],
    );
  }
  return { envelopeId, actions };
}

async function sentAgreement(
  db: pg.Pool,
  ws: Workspace,
  now: number,
  expiresInMs: number,
) {
  const envelopeId = await envelope(
    db,
    ws,
    {
      status: "sent",
      title: "Confidential offer for John Citizen",
      expiresAt: Math.floor((now + expiresInMs) / 1000),
    },
    now,
  );
  await db.query(
    `INSERT INTO signers (id, envelope_id, name, email, sign_order, status, role)
     VALUES ($1, $2, 'John Citizen', 'john.citizen@example.test', 1, 'notified', 'signer')`,
    [randomUUID(), envelopeId],
  );
  return envelopeId;
}

async function issuance(
  db: pg.Pool,
  ws: Workspace,
  now: number,
  state: "template_uncertain" | "mint_uncertain" | "issued",
  startedAt = now,
) {
  const requestId = randomUUID();
  const reference = "SDOC-" + hex(10).toUpperCase();
  const templateId = state === "template_uncertain" ? null : dualId();
  const actionId = state === "issued" ? dualId() : null;
  const objectId = dualId();
  await db.query(
    `INSERT INTO signudoc_demo_statements (
       workspace_id, request_id, reference, document_type, upload_sha256, pdf_bytes, issuer_key,
       proof, fingerprint, template_dispatched, template_id, mint_nonce, action_id, anchor,
       created_at, publishing_wallet, private_title, status_tracking
     ) VALUES ($1, $2, $3, 'employment-letter', $4, $5, 'fictional-key', '{"issuer":"Fictional Issuer"}',
       $6, true, $7, $8, $9, $10, $11, $12, 'Private payroll letter for Jane Citizen', true)`,
    [
      ws.id,
      requestId,
      reference,
      hex(32),
      Buffer.from("%PDF-fictional"),
      hex(32),
      templateId,
      state === "template_uncertain" ? null : 3,
      actionId,
      actionId
        ? JSON.stringify({
            objectId,
            actionId,
            templateId,
            owner: ws.wallet,
            actor: ws.wallet,
            issuedAt: new Date(now).toISOString(),
          })
        : null,
      startedAt,
      ws.wallet,
    ],
  );
  return { requestId, reference, actionId, templateId, objectId };
}

function standIn(fees: Map<string, { account: string; fee: string }>) {
  const requests: string[] = [];
  const transport: TenantTransport = {
    bases: {
      identity: "https://identity.dual.example.test",
      sandbox: "https://sandbox.dual.example.test",
      network: "sandbox",
    },
    sleep: async () => undefined,
    fetch: async (input) => {
      const id = new URL(String(input)).searchParams.get("id") ?? "";
      requests.push(id);
      const known = fees.get(id);
      return known
        ? Response.json({
            action_logs: [
              {
                id,
                account: known.account,
                name: "update",
                status: "completed",
                total_fee_wei: known.fee,
              },
            ],
          })
        : new Response("{}", { status: 404 });
    },
  };
  return { transport, requests };
}

function loadFixtureOperations(
  input: unknown,
  options: Omit<ProviderOperationsDeps, "readCurrentAccess">,
) {
  return loadProviderOperations(input, {
    ...options,
    readCurrentAccess: async () => {
      const checked = checkProviderAccess(input);
      assert.ok(checked.ok);
      return checked.access;
    },
  });
}

test("the provider reads only its granted, active clients on its own network", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const now = Date.now();
  const P = await workspace(db, "Fictional Provider Services", now);
  const A = await workspace(db, "Fictional Aster Pty Ltd", now);
  const B = await workspace(db, "Fictional Banksia Co", now);
  const U = await workspace(db, "Unrelated Wattle Pty Ltd", now);
  const I = await workspace(db, "Inactive Fictional Client", now, "failed");

  for (const ws of [A, B, U]) await sentAgreement(db, ws, now, DAY);
  for (const ws of [A, B, U]) await sentAgreement(db, ws, now, 20 * DAY);
  const billedA = await completedAgreement(db, A, now, true);
  const heldA = await completedAgreement(db, A, now, false);
  const billedU = await completedAgreement(db, U, now, true);
  const mintA = await issuance(db, A, now, "mint_uncertain");
  const docB = await issuance(db, B, now, "issued");
  const declinedB = await issuance(db, B, now, "issued");
  await db.query(
    `INSERT INTO signudoc_document_status_changes (workspace_id, request_id, reference, action, action_nonce, not_applied)
     VALUES ($1, $2, $3, 'withdraw', 5, true)`,
    [B.id, randomUUID(), declinedB.reference],
  );
  await issuance(db, U, now, "template_uncertain");
  const jobA = randomUUID();
  for (const [ws, job] of [
    [A, jobA],
    [U, randomUUID()],
  ] as const)
    await db.query(
      `INSERT INTO private_agent_jobs (job_id, workspace_id, brief, invite_nonce, seller_key, status, created_at, updated_at)
       VALUES ($1, $2, '{"title":"Confidential valuation for Jane Citizen"}', $3, 'fictional-seller-key', 'quoted', $4, $4)`,
      [job, ws.id, randomUUID(), now],
    );
  await db.query(
    `INSERT INTO provider_billing_rates (provider_workspace_id, network, client_workspace_id, usage_kind, currency,
       unit_price_minor, unit_cost_minor, effective_from, recorded_at, recorded_by)
     VALUES ($1, 'sandbox', NULL, 'agreement_completed', 'AUD', 1500, 400, 1, 1, 'fixture'),
            ($1, 'sandbox', NULL, 'document_issued', 'AUD', 500, NULL, 1, 1, 'fixture'),
            ($1, 'sandbox', $2, 'document_issued', 'AUD', 300, 100, 1, 1, 'fixture'),
            ($3, 'sandbox', NULL, 'agreement_completed', 'AUD', 99999, NULL, 1, 1, 'fixture')`,
    [P.id, B.id, U.id],
  );

  const fees = new Map<string, { account: string; fee: string }>();
  for (const action of billedA.actions)
    fees.set(action, { account: A.wallet, fee: "10000000000000000" });
  fees.set(docB.actionId!, { account: B.wallet, fee: "20000000000000000" });
  fees.set(declinedB.actionId!, { account: "0x" + "c".repeat(40), fee: "1" });
  for (const action of billedU.actions)
    fees.set(action, { account: U.wallet, fee: "1" });
  const dual = standIn(fees);

  const grant = (
    clients: Workspace[],
    network: "sandbox" | "mainnet" = "sandbox",
  ) => ({
    providerWorkspaceId: P.id,
    network,
    clients: clients.map(({ id, organizationId, name }) => ({
      workspaceId: id,
      organizationId,
      name,
      acceptedAt: now - 1,
      operationsGranted: true,
      billingGranted: true,
    })),
  });
  const data = await loadFixtureOperations(grant([A, B]), {
    database: db,
    now: () => now,
    transport: dual.transport,
  });
  assert.equal(data.state, "ready");
  if (data.state !== "ready") return;

  // Every section was read; none fell back to an unavailable notice.
  assert.deepEqual(data.queue.unavailable, []);
  assert.ok(data.service.every(({ signals }) => signals?.length === 4));
  // Scope: both clients, nothing from the unrelated workspace or the provider's own.
  assert.deepEqual(
    data.scope.clients.map(({ workspaceId }) => workspaceId),
    [A.id, B.id],
  );
  const serialized = JSON.stringify(data, (_, value) =>
    value instanceof Map ? Object.fromEntries(value) : value,
  );
  for (const foreign of [U.id, P.id, U.wallet, billedU.envelopeId])
    assert.equal(serialized.includes(foreign), false, foreign);
  for (const secret of [
    "Confidential",
    "Jane Citizen",
    "John Citizen",
    "example.test",
    "private/",
    "Private payroll",
    docB.reference,
    mintA.reference,
  ])
    assert.equal(serialized.includes(secret), false, secret);
  assert.ok(
    data.queue.items.every(
      ({ clientWorkspaceId }) =>
        clientWorkspaceId === A.id || clientWorkspaceId === B.id,
    ),
  );

  // Queue: deadline watch, the uncertain mint, the declined status change, the held completion and the quoted job.
  const byKind = (kind: string, client: Workspace) =>
    data.queue.items.filter(
      (item) => item.kind === kind && item.clientWorkspaceId === client.id,
    );
  assert.equal(byKind("document", A)[0]?.dualWrite?.state, "uncertain");
  assert.equal(byKind("document", B)[0]?.dualWrite?.state, "failed");
  assert.equal(byKind("document", B).length, 1);
  assert.equal(byKind("job", A)[0]?.handoff, null);
  assert.ok(!serialized.includes(jobA));
  assert.equal(byKind("job", B).length, 0);
  for (const client of [A, B])
    assert.equal(
      byKind("agreement", client).filter(
        (item) =>
          item.urgency === "watch" &&
          item.deadline?.label === "Signing deadline",
      ).length,
      1,
    );
  // The held completion waits on SignuDoc's own release, which is on track
  // until it stalls; its usage stays pending in the statement meanwhile.
  assert.ok(!byKind("agreement", A).some((item) => item.next?.party === "signudoc"));
  assert.equal(data.queue.summaries.get(A.id)?.onTrack, 2);
  await db.query(
    "UPDATE envelopes SET updated_at = updated_at - 2 * 86400 WHERE id = $1",
    [heldA.envelopeId],
  );
  const stalled = await loadFixtureOperations(grant([A]), {
    database: db,
    now: () => now,
    transport: null,
  });
  assert.ok(
    stalled.state === "ready" &&
      stalled.queue.items.some(
        (item) =>
          item.kind === "agreement" &&
          item.urgency === "attention" &&
          item.next?.party === "signudoc",
      ),
  );

  // Billing: one confirmed agreement for A and one issued document for B; the held one is pending.
  assert.equal(data.billing.state, "ready");
  if (data.billing.state !== "ready") return;
  const { current } = data.billing;
  assert.deepEqual(
    current.lines.map((line) => [
      line.clientName,
      line.usageKind,
      line.quantity,
      line.chargeMinor,
      line.marginMinor,
    ]),
    [
      [A.name, "agreement_completed", 1, 1500, 1100],
      [B.name, "document_issued", 2, 600, 400],
    ],
  );
  // Unfinished items appear only as operational status.
  assert.deepEqual(current.pending, []);
  assert.equal(current.fees.reconciled, 5);
  assert.equal(current.fees.mismatch, 1);
  assert.equal(current.fees.reconciledWei, "60000000000000000");
  assert.deepEqual(
    current.totals.map(({ currency, chargeMinor }) => [currency, chargeMinor]),
    [["AUD", 2100]],
  );
  assert.equal(data.billing.rates.length, 3);
  assert.ok(!serialized.includes(`/api/workspace/agreements/${billedA.envelopeId}`));
  assert.deepEqual(
    [...dual.requests].sort(),
    [...billedA.actions, docB.actionId!, declinedB.actionId!].sort(),
  );

  // A second visit reads the kept fees and asks Dual nothing more.
  dual.requests.length = 0;
  const again = await loadFixtureOperations(grant([A, B]), {
    database: db,
    now: () => now,
    transport: dual.transport,
  });
  assert.equal(dual.requests.length, 0);
  assert.ok(again.state === "ready" && again.billing.state === "ready");
  if (again.state === "ready" && again.billing.state === "ready") {
    assert.deepEqual(
      again.billing.current.lines.map(({ quantity }) => quantity),
      [1, 2],
    );
    assert.equal(again.billing.feeReadback.cached, 6);
    assert.equal(again.billing.feeReadback.readNow, 0);
  }

  // A previous-month statement does not include this month's usage.
  const previous = statementPeriods(now).previous;
  if (data.billing.previous.period.start === previous.start)
    assert.equal(data.billing.previous.lines.length, 0);

  // A wrong organization, an inactive workspace and the wrong network read nothing.
  const wrongOrg = await loadFixtureOperations(
    {
      ...grant([A]),
      clients: [
        ...grant([A]).clients,
        { ...grant([B]).clients[0], organizationId: U.organizationId },
      ],
    },
    { database: db, now: () => now, transport: null },
  );
  assert.equal(wrongOrg.state, "ready");
  if (wrongOrg.state === "ready") {
    assert.deepEqual(
      wrongOrg.scope.clients.map(({ workspaceId }) => workspaceId),
      [A.id],
    );
    assert.deepEqual(
      wrongOrg.scope.unavailable.map(({ client }) => client.workspaceId),
      [B.id],
    );
    assert.ok(
      wrongOrg.queue.items.every(
        ({ clientWorkspaceId }) => clientWorkspaceId === A.id,
      ),
    );
  }
  const inactive = await loadFixtureOperations(grant([I]), {
    database: db,
    now: () => now,
    transport: null,
  });
  assert.equal(inactive.state, "ready");
  if (inactive.state === "ready") {
    assert.deepEqual(inactive.scope.clients, []);
    assert.equal(inactive.scope.unavailable.length, 1);
    assert.equal(inactive.queue.items.length, 0);
  }
  const mainnet = await loadFixtureOperations(grant([A, B], "mainnet"), {
    database: db,
    now: () => now,
    transport: dual.transport,
  });
  assert.equal(mainnet.state, "ready");
  if (mainnet.state === "ready") {
    assert.deepEqual(mainnet.scope.clients, []);
    assert.equal(mainnet.scope.databaseNetwork, "sandbox");
    assert.equal(mainnet.scope.unavailable.length, 2);
    assert.equal(mainnet.queue.items.length, 0);
    assert.equal(
      mainnet.billing.state === "ready" && mainnet.billing.current.lines.length,
      0,
    );
  }

  // Unauthorized shapes are refused before any read.
  for (const bad of [
    {
      ...grant([A]),
      clients: [
        { workspaceId: P.id, organizationId: P.organizationId, name: P.name },
      ],
    },
    { ...grant([A]), network: "testnet" },
    { ...grant([A]), providerWorkspaceId: undefined },
    null,
  ])
    assert.equal(
      (
        await loadFixtureOperations(bad, {
          database: db,
          now: () => now,
          transport: null,
        })
      ).state,
      "unavailable",
    );
});

test("provider rates are append-only, scoped to the grant and never backdated", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const now = Date.now();
  const P = await workspace(db, "Fictional Provider Services", now);
  const A = await workspace(db, "Fictional Aster Pty Ltd", now);
  const U = await workspace(db, "Unrelated Wattle Pty Ltd", now);
  const authority = {
    providerWorkspaceId: P.id,
    network: "sandbox" as const,
    verifiedClientWorkspaceIds: new Set([A.id]),
    recordedBy: "fixture-owner",
  };
  const rate = {
    clientWorkspaceId: A.id,
    usageKind: "agreement_completed" as const,
    currency: "AUD" as const,
    unitPriceMinor: 1500,
    unitCostMinor: 300,
    effectiveFrom: now,
  };
  await assert.rejects(
    recordProviderRate(
      db,
      { ...authority, verifiedClientWorkspaceIds: new Set() },
      { ...rate, clientWorkspaceId: null },
      now,
    ),
    RateRecordError,
  );
  const saved = await recordProviderRate(db, authority, rate, now);
  assert.equal(saved.unitPriceMinor, 1500);
  await assert.rejects(
    recordProviderRate(
      db,
      authority,
      { ...rate, clientWorkspaceId: U.id },
      now,
    ),
    RateRecordError,
  );
  await assert.rejects(
    recordProviderRate(db, authority, { ...rate, effectiveFrom: now - 1 }, now),
    RateRecordError,
  );
  await assert.rejects(
    recordProviderRate(db, authority, rate, now),
    RateRecordError,
  );
  await assert.rejects(
    recordProviderRate(
      db,
      { ...authority, network: "mainnet" },
      { ...rate, effectiveFrom: now + 1 },
      now,
    ),
    RateRecordError,
  );
  await assert.rejects(
    db.query(
      "UPDATE provider_billing_rates SET unit_price_minor = 1 WHERE id = $1",
      [saved.id],
    ),
    /immutable/,
  );
  assert.deepEqual(
    (await readProviderRates(db, P.id, "sandbox", [A.id])).map(({ id }) => id),
    [saved.id],
  );
  assert.deepEqual(await readProviderRates(db, P.id, "mainnet", [A.id]), []);
  assert.deepEqual(await readProviderRates(db, U.id, "sandbox", [A.id]), []);
});

test("operations metadata and billing consent grant independent, time-bounded views", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const now = Date.UTC(2026, 11, 14, 12);
  const acceptedAt = now - DAY;
  const provider = await workspace(db, "Fictional Provider", acceptedAt - DAY);
  const wattle = await workspace(
    db,
    "Fictional Wattle Operations",
    acceptedAt - DAY,
  );
  const banksia = await workspace(
    db,
    "Fictional Banksia Billing",
    acceptedAt - DAY,
  );
  const billingOnly = await workspace(
    db,
    "Fictional Spring Billing",
    acceptedAt - DAY,
  );

  const wattleJob = randomUUID();
  await db.query(
    `INSERT INTO private_agent_jobs (job_id, workspace_id, brief, invite_nonce, seller_key, status, created_at, updated_at)
     VALUES ($1, $2, '{"title":"Private job fixture"}', $3, 'fixture-seller-key', 'quoted', $4, $4)`,
    [wattleJob, wattle.id, randomUUID(), now],
  );
  const wattlePending = await issuance(db, wattle, now, "mint_uncertain");
  const wattleIssued = await issuance(db, wattle, now, "issued");
  const banksiaBefore = await issuance(db, banksia, acceptedAt - 1, "issued");
  const banksiaDelayed = await issuance(
    db,
    banksia,
    acceptedAt + 1,
    "issued",
    acceptedAt - 1,
  );
  const banksiaPriorPending = await issuance(
    db,
    banksia,
    now,
    "mint_uncertain",
    acceptedAt - 1,
  );
  const banksiaAt = await issuance(db, banksia, acceptedAt, "issued");
  const banksiaPending = await issuance(db, banksia, now, "mint_uncertain");
  const banksiaReleasedLate = await completedAgreement(
    db,
    banksia,
    acceptedAt + 1,
    true,
    acceptedAt - 1,
  );
  const banksiaAgreement = await completedAgreement(
    db,
    banksia,
    acceptedAt,
    true,
  );
  const springIssued = await issuance(db, billingOnly, now, "issued");
  await issuance(db, billingOnly, now, "template_uncertain");

  await db.query(
    `INSERT INTO provider_billing_rates (provider_workspace_id, network, client_workspace_id, usage_kind, currency,
       unit_price_minor, unit_cost_minor, effective_from, recorded_at, recorded_by)
     VALUES ($1, 'sandbox', NULL, 'agreement_completed', 'AUD', 500, 200, 1, 1, 'fixture'),
            ($1, 'sandbox', NULL, 'document_issued', 'AUD', 300, 100, 1, 1, 'fixture'),
            ($1, 'sandbox', $2, 'document_issued', 'AUD', 99999, NULL, 1, 1, 'fixture'),
            ($1, 'sandbox', $3, 'document_issued', 'AUD', 400, 100, 1, 1, 'fixture')`,
    [provider.id, wattle.id, banksia.id],
  );

  const dual = standIn(
    new Map([[banksiaAt.actionId!, { account: banksia.wallet, fee: "42" }]]),
  );
  const grant = (
    ws: Workspace,
    operationsGranted: boolean,
    billingGranted?: boolean,
  ) => ({
    workspaceId: ws.id,
    organizationId: ws.organizationId,
    name: ws.name,
    acceptedAt,
    operationsGranted,
    billingGranted,
  });
  const access = {
    providerWorkspaceId: provider.id,
    network: "sandbox",
    clients: [
      grant(wattle, true, false),
      grant(banksia, true, true),
      grant(billingOnly, false, true),
    ],
  };
  const options = { database: db, now: () => now, transport: dual.transport };
  const active = await loadFixtureOperations(access, options);
  assert.ok(active.state === "ready" && active.billing.state === "ready");
  assert.deepEqual(
    active.service.map(({ clientWorkspaceId }) => clientWorkspaceId),
    [wattle.id, banksia.id],
  );
  assert.ok(!active.queue.summaries.has(billingOnly.id));
  const queueWattle = active.queue.items.filter(
    (item) => item.clientWorkspaceId === wattle.id,
  );
  assert.equal(queueWattle.length, 2);
  assert.ok(
    queueWattle.some(
      (item) => item.kind === "job" && item.next?.party === "client_owner",
    ),
  );
  assert.ok(
    queueWattle.every(
      (item) =>
        item.evidence.length === 0 &&
        item.handoff === null &&
        item.handle === "",
    ),
  );
  assert.ok(!JSON.stringify(queueWattle).includes(wattleJob));
  assert.ok(!JSON.stringify(queueWattle).includes(wattlePending.templateId!));
  const queueBanksia = active.queue.items.filter(
    ({ clientWorkspaceId }) => clientWorkspaceId === banksia.id,
  );
  assert.ok(queueBanksia.length);
  assert.ok(queueBanksia.every(({ evidence, handoff, handle }) =>
    !evidence.length && handoff === null && handle === "",
  ));
  for (const privateReference of [banksiaPending.requestId, banksiaPending.templateId]) {
    assert.ok(privateReference);
    assert.ok(!JSON.stringify(queueBanksia).includes(privateReference));
  }

  const billed = active.billing.current;
  assert.deepEqual(
    billed.clients.map(({ workspaceId }) => workspaceId),
    [banksia.id, billingOnly.id],
  );
  assert.deepEqual(
    billed.lines.map(({ quantity, chargeMinor }) => [quantity, chargeMinor]),
    [
      [1, 500],
      [1, 400],
      [1, 300],
    ],
  );
  assert.deepEqual(
    billed.lines.flatMap(({ items }) => items.map(({ itemId }) => itemId)),
    [banksiaAgreement.envelopeId, banksiaAt.requestId, springIssued.requestId],
  );
  assert.deepEqual(billed.pending, []);
  assert.equal(billed.fees.reconciledWei, "42");
  assert.equal(billed.fees.pending, banksiaAgreement.actions.length + 1);
  assert.deepEqual(active.billing.previous.lines, []);
  assert.ok(
    active.billing.rates.every(
      ({ clientWorkspaceId }) => clientWorkspaceId !== wattle.id,
    ),
  );

  const expected = [
    ...banksiaAgreement.actions,
    banksiaAt.actionId!,
    springIssued.actionId!,
  ];
  assert.deepEqual([...dual.requests].sort(), expected.sort());
  const csv = statementCsv(billed);
  for (const excluded of [
    wattle.name,
    wattleIssued.actionId!,
    wattlePending.templateId!,
    banksiaBefore.actionId!,
    banksiaDelayed.actionId!,
    banksiaPriorPending.requestId,
    banksiaPending.requestId,
    banksiaPending.templateId!,
    ...banksiaReleasedLate.actions,
  ]) {
    assert.ok(!csv.includes(excluded), excluded);
    assert.ok(!JSON.stringify(billed).includes(excluded), excluded);
  }

  dual.requests.length = 0;
  for (const clients of [
    [grant(wattle, true)],
    [grant(wattle, true), grant(banksia, true, false)],
    [],
  ]) {
    const noBilling = await loadFixtureOperations(
      { ...access, clients },
      options,
    );
    assert.ok(
      noBilling.state === "ready" && noBilling.billing.state === "ready",
    );
    assert.deepEqual(noBilling.billing.rates, []);
    assert.deepEqual(noBilling.billing.current.clients, []);
    assert.deepEqual(noBilling.billing.current.lines, []);
    assert.deepEqual(noBilling.billing.current.pending, []);
    assert.ok(
      noBilling.queue.items.every(
        (item) => item.evidence.length === 0 && item.handoff === null,
      ),
    );
  }
  assert.deepEqual(dual.requests, []);
});


test("Operations discards stale consent before reading or returning financial data", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const now = Date.UTC(2026, 11, 14, 12);
  const provider = await workspace(db, "Fictional Provider", now - DAY);
  const client = await workspace(db, "Fictional Client", now - DAY);
  const providerWorkspace = await readWorkspace(db, provider.id);
  assert.ok(providerWorkspace?.organizationId);
  const actor: ReadyProviderActor = {
    email: "provider@example.test",
    network: "sandbox",
    profile: { createdAt: now, updatedAt: now, displayName: provider.name, supportContact: null },
    role: "owner",
    walletId: providerWorkspace.walletId,
    workspace: { ...providerWorkspace, organizationId: providerWorkspace.organizationId },
  };
  const invitationId = randomUUID();
  const grantId = randomUUID();
  await db.query(
    `INSERT INTO managed_provider_invitations (
      id, provider_workspace_id, provider_organization_id, network, code_hash,
      code_hint, client_label, requested_scopes, collaborators, state,
      created_by_wallet_id, created_at, expires_at, resolved_at
     ) VALUES ($1, $2, $3, 'sandbox', $4, 'ABCD', $5,
       array['operations:metadata','billing:usage'], 'owner', 'accepted', $2, $6, $7, $8)`,
    [invitationId, provider.id, provider.organizationId, hex(32), client.name, now - DAY, now + DAY, now - 1],
  );
  await db.query(
    `INSERT INTO managed_provider_relationships (
      id, network, provider_workspace_id, provider_organization_id,
      provider_owner_wallet_id, client_workspace_id, client_organization_id,
      client_owner_wallet_id, scopes, collaborators, status, invitation_id,
      approved_at, approved_by_wallet_id, updated_at
     ) VALUES ($1, 'sandbox', $2, $3, $2, $4, $5, $4,
       array['operations:metadata','billing:usage'], 'owner', 'active', $6, $7, $4, $7)`,
    [grantId, provider.id, provider.organizationId, client.id, client.organizationId, invitationId, now - 1],
  );
  const document = await issuance(db, client, now, "issued");
  const pending = await issuance(db, client, now, "mint_uncertain");
  await db.query(
    `INSERT INTO dual_workspace_faucet_claims (
      id, workspace_id, organization_id, network, state, amount,
      balance_before, balance_after, balance_readback, dispatched_at,
      confirmed_at, created_at, updated_at
    ) VALUES ($1, $2, $3, 'sandbox', 'confirmed', '2000000000000000000',
      '97500000000000000000', '99500000000000000000', '99500000000000000000',
      $4, $4, $4, $4)`,
    [randomUUID(), client.id, client.organizationId, now],
  );
  const access = await consoleAccessFor(db, actor);
  assert.equal(access.clients[0]?.grantId, grantId);
  const options: ProviderOperationsDeps = {
    database: db,
    now: () => now,
    readCurrentAccess: (database) => consoleAccessFor(database, actor),
    transport: null,
  };
  const ready = await loadProviderOperations(access, options);
  assert.ok(ready.state === "ready" && ready.billing.state === "ready");
  assert.match(JSON.stringify(ready.service), /Latest faucet claim: Credited and confirmed/);
  assert.doesNotMatch(JSON.stringify(ready.service), /99\.5|99500000000000000000|Balance read back/);
  const csv = statementCsv(ready.billing.current);
  assert.ok(document.actionId && csv.includes(document.actionId));
  assert.ok(pending.templateId && !csv.includes(pending.templateId));
  assert.doesNotMatch(csv, /Pending:/);

  await db.query(
    "UPDATE managed_provider_relationships SET scopes = array['operations:metadata'] WHERE id = $1",
    [grantId],
  );
  const narrowed = await loadProviderOperations(access, options);
  assert.equal(narrowed.state, "unavailable");
  const current = await consoleAccessFor(db, actor);
  const metadata = await loadProviderOperations(current, options);
  assert.ok(metadata.state === "ready" && metadata.billing.state === "ready");
  assert.deepEqual(metadata.billing.current.lines, []);

  // Restore only the fixture so a concurrent client revocation can interrupt
  // an exact public fee request before the response or fee cache is presented.
  await db.query(
    "UPDATE managed_provider_relationships SET scopes = array['operations:metadata','billing:usage'] WHERE id = $1",
    [grantId],
  );
  const dual = standIn(new Map([[document.actionId, { account: client.wallet, fee: "42" }]]));
  const interrupted = await loadProviderOperations(access, {
    ...options,
    transport: {
      ...dual.transport,
      fetch: async (input, init) => {
        await db.query(
          `UPDATE managed_provider_relationships SET status = 'revoked',
             closed_at = $2, closed_by_side = 'client', closed_by_wallet_id = $3
           WHERE id = $1`,
          [grantId, now, client.id],
        );
        return dual.transport.fetch!(input, init);
      },
    },
  });
  assert.equal(interrupted.state, "unavailable");
  assert.deepEqual(dual.requests, [document.actionId]);
  assert.deepEqual((await consoleAccessFor(db, actor)).clients, []);
  assert.equal((await db.query(
    "SELECT 1 FROM provider_dual_fee_readbacks WHERE action_id = $1",
    [document.actionId],
  )).rowCount, 0);
});
