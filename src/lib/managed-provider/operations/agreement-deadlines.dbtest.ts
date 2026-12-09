import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

import { openTestDatabase } from "../../db/test-database.ts";
import { readClientAgreementQueue } from "./agreements.ts";
import { PER_CLIENT_LIMIT } from "./queue.ts";

const DAY_SECONDS = 24 * 60 * 60;

test("the agreement queue examines expired and near deadlines before distant ones", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const now = Date.now();
  const seconds = Math.floor(now / 1000);
  const workspaceId = randomUUID();
  const organizationId = randomBytes(12).toString("hex");
  const walletAddress = `0x${randomBytes(20).toString("hex")}`;
  const name = "Fictional Rivergum Services";
  await db.query(
    `INSERT INTO dual_workspaces (id, wallet_id, wallet_address, organization_id,
       organization_name, fqdn, status, created_at, updated_at)
     VALUES ($1, $1, $2, $3, $4, $5, 'active', $6, $6)`,
    [
      workspaceId,
      walletAddress,
      organizationId,
      name,
      `${workspaceId}.example.test`,
      now,
    ],
  );
  const expired = randomUUID();
  const expiring = randomUUID();
  await db.query(
    `WITH deadlines (id, days) AS (
       SELECT gen_random_uuid()::text, 20 FROM generate_series(1, $4::int)
       UNION ALL VALUES ($2::text, -1), ($3::text, 1)
     ), seeded AS (
       INSERT INTO envelopes (id, workspace_id, title, status, source_pdf_key,
         source_pdf_filename, source_pdf_size_bytes, source_pdf_hash, page_count,
         sent_at, created_at, updated_at, expires_at)
       SELECT id, $1, 'Fictional agreement', 'sent', 'private/source', 'Fixture.pdf',
         100, repeat('1', 64), 1, $5, $5, $5, $6::bigint + $7::int * days
       FROM deadlines RETURNING id
     )
     INSERT INTO signers (id, envelope_id, name, email, sign_order, status, role)
     SELECT gen_random_uuid(), id, 'Fictional signer', 'signer@example.test', 1, 'notified', 'signer'
     FROM seeded`,
    [
      workspaceId,
      expired,
      expiring,
      PER_CLIENT_LIMIT,
      seconds - 2 * DAY_SECONDS,
      seconds,
      DAY_SECONDS,
    ],
  );

  const queue = await readClientAgreementQueue(
    db,
    "sandbox",
    {
      workspaceId,
      organizationId,
      name,
      acceptedAt: now,
      operationsGranted: true,
      billingGranted: false,
      walletId: workspaceId,
      walletAddress,
    },
    now,
  );
  assert.deepEqual(
    queue.items.map((item) => [item.handoff?.path, item.stage, item.urgency]),
    [
      [`/workspace/agreements/${expired}`, "Expired", "attention"],
      [`/workspace/agreements/${expiring}`, "Out for signature", "watch"],
    ],
  );
  assert.equal(queue.summaries.get(workspaceId)?.notExamined, 2);
});
