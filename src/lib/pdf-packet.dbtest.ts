import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "./db/test-database.ts";
import {
  createDraftEnvelope,
  getEnvelopeDetailDataForUser,
} from "./envelopes.ts";
import { combinePdfPacket, sha256Hex } from "./pdf-packet.ts";
import {
  PdfPacketManifestError,
  type PdfPacketManifestInput,
} from "./pdf-packet-manifest.ts";
import { verifyAuditChain } from "./services/audit.ts";
import {
  createStorageService,
  type StorageService,
} from "./services/storage.ts";

// A draft made from PDFs the sender combined in the browser, against a real
// Postgres and real files: what is recorded, and what is refused before
// anything is stored. Run with `npm run test:db`.

let database: pg.Pool;
let storageDir: string;
let storageService: StorageService;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
  storageDir = await mkdtemp(path.join(tmpdir(), "signudoc-packet-"));
  storageService = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(storageDir, { force: true, recursive: true });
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

async function makePdf(pageCount: number): Promise<Uint8Array> {
  const document = await PDFDocument.create();

  for (let page = 0; page < pageCount; page += 1) {
    document.addPage([612, 792]);
  }

  return document.save();
}

async function countFiles(directory: string): Promise<number> {
  try {
    const entries = await readdir(directory, {
      recursive: true,
      withFileTypes: true,
    });

    return entries.filter((entry) => entry.isFile()).length;
  } catch {
    return 0;
  }
}

async function buildPacket() {
  const agreement = await makePdf(3);
  const appendix = await makePdf(4);
  const combined = await combinePdfPacket(
    [
      { bytes: agreement, name: "Agreement", pages: [1, 2, 3] },
      { bytes: appendix, name: "Appendix A", pages: [4, 1] },
    ],
    { title: "Services agreement" },
  );
  const manifest: PdfPacketManifestInput = {
    documents: [
      {
        filename: "agreement.pdf",
        name: "Agreement",
        pages: "1-3",
        sha256: await sha256Hex(agreement),
        sourcePageCount: 3,
      },
      {
        filename: "appendix.pdf",
        name: "Appendix A",
        pages: "4, 1",
        sha256: await sha256Hex(appendix),
        sourcePageCount: 4,
      },
    ],
    version: 1,
  };

  return { combined, manifest };
}

test("a combined PDF becomes a draft whose audit trail says what it was made from", async () => {
  const userId = await createUser();
  const { combined, manifest } = await buildPacket();
  const result = await createDraftEnvelope(
    userId,
    {
      packet: manifest,
      sourcePdf: {
        body: combined.bytes,
        contentType: "application/pdf",
        filename: "Agreement + Appendix A.pdf",
      },
      title: "Services agreement",
    },
    { database, storageService },
  );

  assert.equal(result.envelope.pageCount, 5);
  assert.equal(result.envelope.sourcePdfFilename, "Agreement + Appendix A.pdf");

  const created = await database.query<{
    metadata: { packet: Record<string, unknown> };
  }>(
    `select metadata from audit_events where envelope_id = $1 and event = 'created'`,
    [result.envelope.id],
  );

  assert.equal(created.rowCount, 1);
  assert.deepEqual(created.rows[0]?.metadata.packet, {
    assembledIn: "sender_browser",
    documents: [
      {
        filename: "agreement.pdf",
        firstPage: 1,
        lastPage: 3,
        name: "Agreement",
        pageCount: 3,
        pages: "1-3",
        sha256: manifest.documents[0]?.sha256,
        sourcePageCount: 3,
      },
      {
        filename: "appendix.pdf",
        firstPage: 4,
        lastPage: 5,
        name: "Appendix A",
        pageCount: 2,
        pages: "4, 1",
        sha256: manifest.documents[1]?.sha256,
        sourcePageCount: 4,
      },
    ],
    pageCount: 5,
    version: 1,
  });
  assert.deepEqual(await verifyAuditChain(result.envelope.id, database), {
    chainedEvents: 1,
    ok: true,
  });

  const detail = await getEnvelopeDetailDataForUser(
    userId,
    result.envelope.id,
    database,
  );

  assert.equal(
    detail?.timeline[0]?.description,
    "Envelope created from 2 PDFs combined into one document: Agreement (pages 1–3), Appendix A (pages 4–5)",
  );
});

test("an ordinary upload is recorded exactly as before", async () => {
  const userId = await createUser();
  const pdf = await makePdf(2);
  const result = await createDraftEnvelope(
    userId,
    {
      sourcePdf: {
        body: pdf,
        contentType: "application/pdf",
        filename: "a.pdf",
      },
      title: "One file",
    },
    { database, storageService },
  );
  const stored = await storageService.getObject(result.envelope.sourcePdfKey);

  // Byte for byte the file that was sent.
  assert.deepEqual(new Uint8Array(stored.body), pdf);

  const created = await database.query<{ metadata: unknown }>(
    `select metadata from audit_events where envelope_id = $1 and event = 'created'`,
    [result.envelope.id],
  );

  assert.equal(created.rows[0]?.metadata, null);

  const detail = await getEnvelopeDetailDataForUser(
    userId,
    result.envelope.id,
    database,
  );

  assert.equal(detail?.timeline[0]?.description, "Envelope created");
});

test("a description that does not match the PDF is refused before anything is kept", async () => {
  const userId = await createUser();
  const { combined, manifest } = await buildPacket();
  const filesBefore = await countFiles(storageDir);

  for (const packet of [
    // One page too many.
    {
      ...manifest,
      documents: [
        manifest.documents[0]!,
        { ...manifest.documents[1]!, pages: "4, 1, 2" },
      ],
    },
    // A page the source does not have.
    {
      ...manifest,
      documents: [
        { ...manifest.documents[0]!, pages: "1-2, 9" },
        manifest.documents[1]!,
      ],
    },
    { documents: [], version: 1 },
    "packet",
  ]) {
    await assert.rejects(
      createDraftEnvelope(
        userId,
        {
          packet,
          sourcePdf: {
            body: combined.bytes,
            contentType: "application/pdf",
            filename: "combined.pdf",
          },
          title: "Mismatch",
        },
        { database, storageService },
      ),
      PdfPacketManifestError,
    );
  }

  const envelopes = await database.query(
    `select 1 from envelopes where user_id = $1`,
    [userId],
  );

  assert.equal(envelopes.rowCount, 0);
  assert.equal(await countFiles(storageDir), filesBefore);
});
