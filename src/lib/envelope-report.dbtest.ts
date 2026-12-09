import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import {
  countEnvelopesForUser,
  getEnvelopeReport,
  readEnvelopeReportCsv,
  REPORT_CSV_COLUMNS,
} from "./envelope-report.ts";

// The sender's status report against a real Postgres: the counts, every
// filter, paging, scoping to one sender, and a CSV that a spreadsheet
// cannot run. Run with `npm run test:db`.

const NOW = 1_800_000_000;
const DAY = 86_400;

let database: pg.Pool;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  await seed();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createUser(): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return userId;
}

type SignerSeed = {
  email: string;
  name: string;
  /** A copy recipient: in the signers table, but never a signer. */
  role?: "cc" | "signer";
  status: "declined" | "notified" | "pending" | "signed";
};

let createdAtCounter = NOW - 1_000_000;

async function addEnvelope(
  userId: string,
  input: {
    expiresAt?: number | null;
    signers?: SignerSeed[];
    status: "completed" | "declined" | "draft" | "sent" | "voided";
    title: string;
  },
): Promise<string> {
  const id = randomUUID();

  createdAtCounter += 60;

  const createdAt = createdAtCounter;
  const sent = input.status !== "draft";

  await database.query(
    `
      insert into envelopes (
        id, user_id, title, status, source_pdf_key, source_pdf_filename,
        source_pdf_size_bytes, page_count, source_pdf_hash, sent_at,
        completed_at, declined_at, voided_at, expires_at, created_at, updated_at
      ) values ($1, $2, $3, $4, 'k', 'f.pdf', 10, 1, $5, $6, $7, $8, $9, $10, $11, $11)
    `,
    [
      id,
      userId,
      input.title,
      input.status,
      "a".repeat(64),
      sent ? createdAt + 5 : null,
      input.status === "completed" ? createdAt + 50 : null,
      input.status === "declined" ? createdAt + 50 : null,
      input.status === "voided" ? createdAt + 50 : null,
      input.expiresAt ?? null,
      createdAt,
    ],
  );

  for (const [index, signer] of (input.signers ?? []).entries()) {
    await database.query(
      `
        insert into signers (id, envelope_id, name, email, sign_order, status, signed_at, declined_at, role)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `,
      [
        randomUUID(),
        id,
        signer.name,
        signer.email,
        signer.role === "cc" ? 500 + index + 1 : index + 1,
        signer.status,
        signer.status === "signed" ? createdAt + 20 : null,
        signer.status === "declined" ? createdAt + 30 : null,
        signer.role ?? "signer",
      ],
    );
  }

  return id;
}

const ids: Record<string, string> = {};
let sender = "";
let otherSender = "";

async function seed() {
  sender = await createUser();
  otherSender = await createUser();

  ids.draft = await addEnvelope(sender, {
    signers: [{ email: "dana@example.com", name: "Dana", status: "pending" }],
    status: "draft",
    title: "Draft NDA",
  });
  ids.soon = await addEnvelope(sender, {
    expiresAt: NOW + 2 * DAY,
    signers: [
      {
        email: "riley@example.com",
        name: "Riley Recipient",
        status: "notified",
      },
      { email: "sam@example.com", name: "Sam Second", status: "pending" },
      // A copy recipient: never counted as a signer, never "waited on".
      {
        email: "copy@example.com",
        name: "Copy Riley",
        role: "cc",
        status: "pending",
      },
    ],
    status: "sent",
    title: "Lease renewal",
  });
  ids.later = await addEnvelope(sender, {
    expiresAt: NOW + 10 * DAY,
    signers: [
      { email: "ola@example.com", name: "Ola First", status: "signed" },
      { email: "casey@example.com", name: "Casey Current", status: "notified" },
    ],
    status: "sent",
    title: "Supplier terms",
  });
  ids.expired = await addEnvelope(sender, {
    expiresAt: NOW - DAY,
    signers: [
      { email: "max@example.com", name: "Max Late", status: "notified" },
    ],
    status: "sent",
    title: "Old quote",
  });
  ids.legacy = await addEnvelope(sender, {
    expiresAt: null,
    signers: [
      { email: "lee@example.com", name: "Lee Legacy", status: "notified" },
    ],
    status: "sent",
    title: "Legacy request",
  });
  ids.completed = await addEnvelope(sender, {
    signers: [
      { email: "a@example.com", name: "A", status: "signed" },
      { email: "b@example.com", name: "B", status: "signed" },
      { email: "c@example.com", name: "C copy", role: "cc", status: "pending" },
    ],
    status: "completed",
    title: "Signed MSA",
  });
  ids.declined = await addEnvelope(sender, {
    signers: [
      { email: "dee@example.com", name: "Dee Clined", status: "declined" },
    ],
    status: "declined",
    title: "Rejected offer",
  });
  ids.voided = await addEnvelope(sender, {
    status: "voided",
    title: "Cancelled",
  });
  ids.formula = await addEnvelope(sender, {
    expiresAt: NOW + 20 * DAY,
    signers: [{ email: "@evil.example", name: "-2+3", status: "notified" }],
    status: "sent",
    title: '=HYPERLINK("http://evil.example","Open me")',
  });

  // Another sender's envelopes, waiting on someone with the same name.
  await addEnvelope(otherSender, {
    expiresAt: NOW + DAY,
    signers: [
      {
        email: "riley@example.com",
        name: "Riley Recipient",
        status: "notified",
      },
    ],
    status: "sent",
    title: "Someone else's lease",
  });
}

async function report(filters: Parameters<typeof getEnvelopeReport>[1] = {}) {
  return getEnvelopeReport(sender, filters, { database, now: NOW });
}

function titles(result: Awaited<ReturnType<typeof report>>) {
  return result.rows.map((row) => row.title);
}

test("the counts are real, by state, and only the sender's own", async () => {
  const result = await report();

  assert.deepEqual(result.counts, {
    all: 9,
    completed: 1,
    declined: 1,
    draft: 1,
    expired: 1,
    voided: 1,
    waiting: 4,
  });
  assert.equal(result.matchingCount, 9);
  assert.equal(await countEnvelopesForUser(sender, database), 9);
  assert.ok(!titles(result).includes("Someone else's lease"));

  const other = await getEnvelopeReport(
    otherSender,
    {},
    { database, now: NOW },
  );

  assert.deepEqual(titles(other), ["Someone else's lease"]);
});

test("each row says where it stands, who it waits on and when it runs out", async () => {
  const rows = new Map((await report()).rows.map((row) => [row.id, row]));
  const soon = rows.get(ids.soon!)!;

  assert.equal(soon.stateLabel, "Out for signature");
  assert.equal(soon.progressLabel, "0 of 2 signed");
  assert.equal(soon.currentName, "Riley Recipient");
  assert.deepEqual(soon.deadline, {
    at: NOW + 2 * DAY,
    kind: "soon",
    relative: "in 2 days",
  });
  assert.equal(rows.get(ids.later!)!.deadline.kind, "open");
  assert.equal(rows.get(ids.expired!)!.state, "expired");
  assert.equal(rows.get(ids.expired!)!.deadline.kind, "passed");
  assert.equal(rows.get(ids.legacy!)!.deadline.kind, "none");
  assert.equal(rows.get(ids.completed!)!.progressLabel, "All 2 signed");
  assert.equal(rows.get(ids.declined!)!.declinedByName, "Dee Clined");
  assert.equal(rows.get(ids.draft!)!.progressLabel, "1 signer added");
});

test("status, deadline, current recipient and title filters narrow it", async () => {
  assert.deepEqual(titles(await report({ status: "waiting" })), [
    '=HYPERLINK("http://evil.example","Open me")',
    "Legacy request",
    "Supplier terms",
    "Lease renewal",
  ]);
  assert.deepEqual(titles(await report({ status: "expired" })), ["Old quote"]);
  assert.deepEqual(titles(await report({ deadline: "next_3_days" })), [
    "Lease renewal",
  ]);
  // Soonest first when looking ahead.
  assert.deepEqual(titles(await report({ deadline: "next_30_days" })), [
    "Lease renewal",
    "Supplier terms",
    '=HYPERLINK("http://evil.example","Open me")',
  ]);
  assert.deepEqual(titles(await report({ deadline: "passed" })), ["Old quote"]);
  assert.deepEqual(titles(await report({ deadline: "none" })), [
    "Legacy request",
  ]);
  // Only the signer whose turn it is counts: Ola has signed already.
  assert.deepEqual(titles(await report({ recipient: "RILEY" })), [
    "Lease renewal",
  ]);
  assert.deepEqual(titles(await report({ recipient: "ola" })), []);
  // A copy recipient is never the one an envelope waits on.
  assert.deepEqual(titles(await report({ recipient: "Copy Riley" })), []);
  assert.deepEqual(titles(await report({ recipient: "casey@" })), [
    "Supplier terms",
  ]);
  assert.deepEqual(titles(await report({ title: "LEASE" })), ["Lease renewal"]);
  // LIKE wildcards in what was typed are plain characters.
  assert.deepEqual(titles(await report({ title: "%" })), []);
  assert.deepEqual(titles(await report({ recipient: "_" })), []);

  // Counts follow the other filters, so the tabs say what each would show.
  const filtered = await report({ deadline: "next_30_days", status: "draft" });

  assert.equal(filtered.matchingCount, 0);
  assert.equal(filtered.counts.waiting, 3);
  assert.equal(filtered.counts.draft, 0);
});

test("pages are honest: a real total, and a page past the end shows the last", async () => {
  const pagingSender = await createUser();

  for (let index = 0; index < 30; index += 1) {
    await addEnvelope(pagingSender, {
      status: "draft",
      title: `Draft ${String(index + 1).padStart(2, "0")}`,
    });
  }

  const first = await getEnvelopeReport(
    pagingSender,
    {},
    { database, now: NOW },
  );

  assert.equal(first.matchingCount, 30);
  assert.equal(first.pageCount, 2);
  assert.equal(first.rows.length, 25);
  assert.equal(first.rows[0]?.title, "Draft 30");

  const past = await getEnvelopeReport(
    pagingSender,
    { page: 99 },
    { database, now: NOW },
  );

  assert.equal(past.page, 2);
  assert.equal(past.rows.length, 5);
  assert.equal(past.rows.at(-1)?.title, "Draft 01");
});

test("the CSV holds every match, the sender's own only, and nothing runs", async () => {
  const csv = await readEnvelopeReportCsv(
    sender,
    { status: "waiting" },
    { appUrl: "https://sign.example.com/", database, now: NOW },
  );

  assert.ok(csv.startsWith("\ufeff"));

  const lines = csv.slice(1).split("\r\n").filter(Boolean);

  assert.equal(lines[0], REPORT_CSV_COLUMNS.join(","));
  assert.equal(lines.length, 1 + 4);
  assert.ok(!csv.includes("Someone else's lease"));
  // Values a spreadsheet would run are kept as text.
  assert.ok(
    csv.includes(`"'=HYPERLINK(""http://evil.example"",""Open me"")"`),
    csv,
  );
  assert.ok(csv.includes(",'-2+3,'@evil.example,"));
  assert.ok(csv.includes(`https://sign.example.com/envelopes/${ids.soon!}`));
  assert.ok(csv.includes(",Due in 2 days,"));

  const everything = await readEnvelopeReportCsv(
    sender,
    {},
    { database, now: NOW },
  );

  assert.equal(everything.slice(1).split("\r\n").filter(Boolean).length, 1 + 9);

  const nothing = await readEnvelopeReportCsv(
    sender,
    { title: "no such title" },
    { database, now: NOW },
  );

  assert.equal(nothing.slice(1).split("\r\n").filter(Boolean).length, 1);
});
