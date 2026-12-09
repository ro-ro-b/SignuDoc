import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { after, before, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { gzipSync, gunzipSync } from "node:zlib";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import {
  type BackupBlob,
  type BackupStore,
  listBackups,
  restoreDatabase,
  restoreFiles,
  restoreLegacyFiles,
  restoreSnapshot,
  RestoreError,
  runBackup,
  selectReadyBackup,
} from "./backup.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { recordSystemAuditEvent } from "./services/system-audit.ts";
import { saveSettings } from "./settings.ts";

// The daily backup and its restore, against a real Postgres and an
// in-memory stand-in for two Blob stores. Run with `npm run test:db`.

let database: pg.Pool;

type Stored = { body: Buffer; contentType: string; uploadedAt: Date };

/** A Blob store kept in memory. `clock` decides each upload's time. */
function memoryStore(clock: () => Date = () => new Date()) {
  const objects = new Map<string, Stored>();

  async function toBuffer(
    body: ReadableStream<Uint8Array> | Readable | Buffer | string,
  ): Promise<Buffer> {
    if (typeof body === "string") {
      return Buffer.from(body);
    }

    if (Buffer.isBuffer(body)) {
      return body;
    }

    const chunks: Buffer[] = [];
    const readable =
      body instanceof Readable
        ? body
        : Readable.fromWeb(body as import("node:stream/web").ReadableStream);

    for await (const chunk of readable) {
      chunks.push(Buffer.from(chunk as Uint8Array));
    }

    return Buffer.concat(chunks);
  }

  const store: BackupStore & { objects: Map<string, Stored> } = {
    async delete(pathnames) {
      for (const pathname of pathnames) {
        objects.delete(pathname);
      }
    },
    async get(pathname) {
      const found = objects.get(pathname);

      return found
        ? {
            contentType: found.contentType,
            etag: sha256(found.body),
            stream: new Blob([new Uint8Array(found.body)]).stream(),
          }
        : null;
    },
    async list({ prefix }) {
      const blobs: BackupBlob[] = [...objects]
        .filter(([pathname]) => !prefix || pathname.startsWith(prefix))
        .map(([pathname, stored]) => ({
          pathname,
          etag: sha256(stored.body),
          size: stored.body.length,
          uploadedAt: stored.uploadedAt,
        }));

      return { blobs, hasMore: false };
    },
    objects,
    async put(pathname, body, { allowOverwrite, contentType, ifMatch }) {
      const existing = objects.get(pathname);
      if (existing && !allowOverwrite) throw new Error("Blob already exists.");
      if (ifMatch && (!existing || sha256(existing.body) !== ifMatch)) {
        throw new Error("Blob changed during replacement.");
      }
      objects.set(pathname, {
        body: await toBuffer(body),
        contentType,
        uploadedAt: clock(),
      });
    },
  };

  return store;
}

function sha256(body: Uint8Array) {
  return createHash("sha256").update(body).digest("hex");
}

async function fixturePdf(title: string) {
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText(title, { x: 100, y: 100 });
  return Buffer.from(await pdf.save());
}

async function completedEnvelope(
  userId: string,
  sourcePdf: Buffer,
  signedPdf: Buffer,
) {
  const id = randomUUID();
  const sourceKey = `envelopes/${id}/original.pdf`;
  const signedKey = `envelopes/${id}/signed.pdf`;
  await database.query(
    `INSERT INTO envelopes (id, user_id, title, status, source_pdf_key,
      source_pdf_filename, source_pdf_size_bytes, page_count, source_pdf_hash,
      signed_pdf_key, signed_pdf_sha256, completed_at)
      VALUES ($1, $2, 'Fictional recovery envelope', 'completed', $3, 'original.pdf',
      $4, 1, $5, $6, $7, extract(epoch from now())::bigint)`,
    [
      id,
      userId,
      sourceKey,
      sourcePdf.length,
      sha256(sourcePdf),
      signedKey,
      sha256(signedPdf),
    ],
  );
  return { id, sourceKey, signedKey };
}

async function addUser(email: string) {
  const id = randomUUID();

  await database.query(
    `insert into "user" (id, name, email, "emailVerified", role) values ($1, 'Pat', $2, true, 'admin')`,
    [id, email],
  );

  return id;
}

async function clearTables() {
  // Restore tests require both local-account and Dual-owned workspaces to be empty.
  await database.query(
    'truncate public."user", public.dual_workspaces cascade',
  );
  await database.query("delete from public.system_audit_events");
  await database.query("delete from public.app_settings");
}

before(async () => {
  database = await openTestDatabase();
});

beforeEach(clearTables);

after(async () => {
  await clearTables();
  await database.end();
});

test("a backup restores into an empty database exactly as it was", async () => {
  const userId = await addUser("pat@acme.com");

  await saveSettings(
    { organizationName: "Acme Corp", supportAddress: "help@acme.com" },
    database,
  );
  await recordSystemAuditEvent(
    {
      actorEmail: "pat@acme.com",
      actorUserId: userId,
      event: "settings_changed",
      metadata: { changes: ["organization_name"] },
    },
    database,
  );

  const before = await database.query(
    "select * from system_audit_events order by sequence",
  );
  const source = memoryStore();
  const target = memoryStore();

  const sourcePdf = await fixturePdf("Fictional source document");
  const signedPdf = await fixturePdf("Fictional completed document");
  const { id, sourceKey, signedKey } = await completedEnvelope(
    userId,
    sourcePdf,
    signedPdf,
  );
  await source.put(sourceKey, sourcePdf, { contentType: "application/pdf" });
  await source.put(signedKey, signedPdf, { contentType: "application/pdf" });

  const summary = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(summary.status, "ready");
  assert.equal(summary.filesCopied, 2);
  assert.equal(summary.stoppedEarly, false);

  // The documents and database rows are lost together.
  await clearTables();
  const recoveredStore = memoryStore();
  const backup = await selectReadyBackup(target);
  assert.equal(backup.database.pathname, summary.databaseBackup);

  const restored = await restoreSnapshot({
    backup,
    database,
    source: target,
    target: recoveredStore,
  });

  assert.equal(restored.rows.user, 1);
  assert.deepEqual(restored.files, { copied: 2, skipped: 0, failures: [] });
  assert.deepEqual(recoveredStore.objects.get(sourceKey)?.body, sourcePdf);
  assert.deepEqual(recoveredStore.objects.get(signedKey)?.body, signedPdf);
  const recovered = await database.query(
    "SELECT signed_pdf_key, signed_pdf_sha256 FROM envelopes WHERE id = $1",
    [id],
  );
  assert.deepEqual(recovered.rows, [
    { signed_pdf_key: signedKey, signed_pdf_sha256: sha256(signedPdf) },
  ]);

  const after = await database.query(
    "select * from system_audit_events order by sequence",
  );

  assert.deepEqual(after.rows, before.rows);

  const settings = await database.query<{ organization_name: string }>(
    "select organization_name from app_settings",
  );

  assert.equal(settings.rows[0]?.organization_name, "Acme Corp");
});

test("a restore refuses a database that already has accounts", async () => {
  await addUser("pat@acme.com");

  const target = memoryStore();
  const summary = await runBackup({
    database,
    keepDays: 30,
    source: memoryStore(),
    target,
  });

  await assert.rejects(
    restoreDatabase({
      backupPath: summary.databaseBackup!,
      database,
      store: target,
    }),
    RestoreError,
  );
});

test("a restore refuses a workspace-only database and leaves it unchanged", async () => {
  const target = memoryStore();
  const summary = await runBackup({
    database,
    keepDays: 30,
    source: memoryStore(),
    target,
  });
  const workspaceId = `restore-guard-${randomUUID()}`;

  try {
    await database.query(
      `insert into dual_workspaces
         (id, wallet_id, organization_name, fqdn, status, created_at, updated_at)
       values ($1, $1, 'Fictional recovery workspace', $2, 'intent', 1, 1)`,
      [workspaceId, `${workspaceId}.example.test`],
    );
    await saveSettings({ organizationName: "Keep these settings" }, database);

    const before = await database.query("select * from dual_workspaces");
    const settingsBefore = await database.query("select * from app_settings");
    const users = await database.query(
      'select count(*)::int as count from "user"',
    );

    assert.equal(users.rows[0]?.count, 0);
    await assert.rejects(
      restoreDatabase({
        backupPath: summary.databaseBackup!,
        database,
        store: target,
      }),
      RestoreError,
    );
    assert.deepEqual(
      (await database.query("select * from dual_workspaces")).rows,
      before.rows,
    );
    assert.deepEqual(
      (await database.query("select * from app_settings")).rows,
      settingsBefore.rows,
    );
  } finally {
    await database.query("delete from dual_workspaces where id = $1", [
      workspaceId,
    ]);
  }
});

test("older snapshots retain overwritten and deleted versions until the whole snapshot expires", async () => {
  let now = new Date("2026-11-01T08:00:00Z");
  const clock = () => now;
  const source = memoryStore(clock);
  const target = memoryStore(clock);
  await source.put("a.pdf", Buffer.from("old"), {
    contentType: "application/pdf",
  });
  await source.put("b.pdf", Buffer.from("one"), {
    contentType: "application/pdf",
  });
  const first = await runBackup({ database, keepDays: 2, now, source, target });
  const older = await selectReadyBackup(target);
  assert.equal(first.filesCopied, 2);

  now = new Date("2026-11-02T08:00:00Z");
  await source.put("b.pdf", Buffer.from("two"), {
    allowOverwrite: true,
    contentType: "application/pdf",
  });
  await source.delete(["a.pdf"]);
  const second = await runBackup({
    database,
    keepDays: 2,
    now,
    source,
    target,
  });
  assert.equal(second.filesCopied, 1);
  const olderTarget = memoryStore();
  await restoreFiles({ backup: older, source: target, target: olderTarget });
  assert.equal(olderTarget.objects.get("a.pdf")?.body.toString(), "old");
  assert.equal(olderTarget.objects.get("b.pdf")?.body.toString(), "one");
  const newer = await selectReadyBackup(target);
  const newerTarget = memoryStore();
  await restoreFiles({ backup: newer, source: target, target: newerTarget });
  assert.equal(newerTarget.objects.get("b.pdf")?.body.toString(), "two");
  assert.equal(newerTarget.objects.has("a.pdf"), false);

  now = new Date("2026-11-05T08:00:00Z");
  const third = await runBackup({ database, keepDays: 2, now, source, target });
  assert.equal(third.filesCopied, 0);
  assert.equal(third.filesUnchanged, 1);
  assert.equal(
    third.filesRemoved,
    0,
    "Three ready snapshots are always retained",
  );
  assert.equal(
    (await selectReadyBackup(target, first.databaseBackup!)).files.length,
    2,
  );

  now = new Date("2026-11-06T08:00:00Z");
  const fourth = await runBackup({
    database,
    keepDays: 2,
    now,
    source,
    target,
  });
  assert.equal(fourth.databaseBackupsRemoved, 1);
  assert.equal(fourth.filesRemoved, 2);
  assert.equal((await listBackups(target)).length, 3);
  await assert.rejects(
    selectReadyBackup(target, first.databaseBackup!),
    /ready inventory/,
  );
});

test("a stopped run is incomplete, and a later run reuses verified progress", async () => {
  const source = memoryStore();
  const target = memoryStore();
  for (const name of ["a", "b", "c"]) {
    await source.put(`${name}.pdf`, Buffer.from(name), {
      contentType: "application/pdf",
    });
  }
  const missing = await runBackup({
    database,
    deadline: Date.now() - 1,
    keepDays: 30,
    source,
    target,
  });
  assert.equal(missing.stoppedEarly, true);
  assert.equal(missing.status, "incomplete");
  assert.equal((await listBackups(target))[0]?.status, "incomplete");
  await assert.rejects(selectReadyBackup(target), /no ready/);

  const get = source.get;
  source.get = (pathname) =>
    pathname === "b.pdf" ? Promise.resolve(null) : get(pathname);
  const partial = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(partial.status, "incomplete");
  assert.deepEqual(partial.fileFailures, ["b.pdf"]);
  assert.equal(partial.filesCopied, 2);
  source.get = get;
  const resumed = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(resumed.status, "ready");
  assert.equal(resumed.filesCopied, 1);
  assert.equal(resumed.filesUnchanged, 2);
});

test("file copies are bounded and a deadline checkpoints only verified copies", async (t) => {
  const source = memoryStore();
  const target = memoryStore();
  const names = ["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf", "f.pdf"];
  for (const name of names) {
    await source.put(name, name, { contentType: "application/pdf" });
  }

  const deadline = new AbortController();
  const expire = () =>
    deadline.abort(new DOMException("Expired", "TimeoutError"));
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const started: string[] = [];
  let startedAtReadback: string[] = [];
  let pending = 0;
  const pendingAtCheckpoint: number[] = [];
  const sourceGet = source.get;
  const targetGet = target.get;
  const targetPut = target.put;
  source.get = async (pathname, signal) => {
    started.push(pathname);
    if (pathname === "d.pdf") return sourceGet(pathname, signal);
    if (pathname === "e.pdf") expire();
    if (pathname === "a.pdf") {
      // Allow the first worker group to start. A serial copy must fail the
      // assertions below instead of waiting for a worker that never starts.
      await setImmediate();
      if (!started.includes("d.pdf")) expire();
    }
    signal!.throwIfAborted();
    pending += 1;
    try {
      return await new Promise<never>((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason), {
          once: true,
        });
      });
    } finally {
      await setImmediate();
      pending -= 1;
    }
  };
  target.get = (pathname, signal) => {
    if (pathname.startsWith("snapshot-files/"))
      startedAtReadback = [...started];
    return targetGet(pathname, signal);
  };
  target.put = (pathname, body, options) => {
    if (pathname === "backup-progress-v2.json")
      pendingAtCheckpoint.push(pending);
    return targetPut(pathname, body, options);
  };

  const partial = await runBackup({ database, keepDays: 30, source, target });
  assert.deepEqual(startedAtReadback, names.slice(0, 4));
  assert.deepEqual(started, names.slice(0, 5));
  assert.deepEqual(pendingAtCheckpoint, [0]);
  assert.equal(partial.status, "incomplete");
  assert.equal(partial.stoppedEarly, true);
  assert.equal(partial.filesCopied, 1);
  assert.deepEqual(partial.fileFailures, []);
  await assert.rejects(selectReadyBackup(target), /no ready/);

  timeout.mock.restore();
  source.get = sourceGet;
  const resumed = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(resumed.status, "ready");
  assert.equal(resumed.filesCopied, 5);
  assert.equal(resumed.filesUnchanged, 1);
  const restored = await selectReadyBackup(target);
  assert.deepEqual(
    restored.files.map(({ pathname }) => pathname),
    names,
  );
});

test("text outside ASCII comes back whole, even where it spans two chunks", async () => {
  // Long enough that the decompressed backup reaches the reader in several
  // chunks, with two-byte and four-byte characters across their edges.
  const name = "Zoë Ångström 名前 🖋️ ".repeat(6000);
  const id = randomUUID();

  await database.query(
    `insert into "user" (id, name, email, "emailVerified", role) values ($1, $2, 'zoe@acme.com', true, 'admin')`,
    [id, name],
  );

  const target = memoryStore();
  const summary = await runBackup({
    database,
    keepDays: 30,
    source: memoryStore(),
    target,
  });

  await clearTables();
  await restoreDatabase({
    backupPath: summary.databaseBackup!,
    database,
    store: target,
  });

  const restored = await database.query<{ name: string }>(
    `select name from "user" where id = $1`,
    [id],
  );

  assert.equal(restored.rows[0]?.name, name);
});

test("a database that cannot be read fails the backup instead of hanging it", async () => {
  const broken = {
    connect: () => Promise.reject(new Error("connection refused")),
  } as unknown as pg.Pool;

  await assert.rejects(
    runBackup({
      database: broken,
      keepDays: 30,
      source: memoryStore(),
      target: memoryStore(),
    }),
    /connection refused/,
  );
});

test("a progress inventory that cannot be read stops the run rather than starting over", async () => {
  const target = memoryStore();

  await target.put("backup-progress-v2.json", "{ not json", {
    contentType: "application/json",
  });

  await assert.rejects(
    runBackup({
      database,
      keepDays: 30,
      source: memoryStore(),
      target,
    }),
    SyntaxError,
  );
  assert.equal(
    target.objects.get("backup-progress-v2.json")?.body.toString(),
    "{ not json",
  );
});

test("an interrupted restore rolls back database rows and replaces wrong same-size files on retry", async () => {
  await addUser("retry@example.test");
  const source = memoryStore();
  const backupStore = memoryStore();
  const target = memoryStore();
  await source.put("a.pdf", Buffer.from("aaa"), {
    contentType: "application/pdf",
  });
  await source.put("b.pdf", Buffer.from("bbb"), {
    contentType: "application/pdf",
  });
  await runBackup({ database, source, target: backupStore, keepDays: 30 });
  const backup = await selectReadyBackup(backupStore);
  await clearTables();

  const put = target.put;
  target.put = async (pathname, body, options) => {
    if (pathname === "b.pdf") throw new Error("interrupted Blob write");
    return put(pathname, body, options);
  };
  await assert.rejects(
    restoreSnapshot({ backup, database, source: backupStore, target }),
    /File recovery failed/,
  );
  assert.equal((await database.query('SELECT 1 FROM "user"')).rowCount, 0);
  assert.equal(target.objects.get("a.pdf")?.body.toString(), "aaa");
  assert.equal(target.objects.has("b.pdf"), false);

  target.put = put;
  await target.put("b.pdf", Buffer.from("bad"), {
    contentType: "application/pdf",
  });
  const resumed = await restoreSnapshot({
    backup,
    database,
    source: backupStore,
    target,
  });
  assert.deepEqual(resumed.files, { copied: 1, failures: [], skipped: 1 });
  assert.equal(resumed.rows.user, 1);
  assert.equal(target.objects.get("b.pdf")?.body.toString(), "bbb");
});

test("only verified ready snapshots are eligible, including when newer archives are damaged", async () => {
  let now = new Date("2026-11-01T08:00:00Z");
  const source = memoryStore(() => now);
  const target = memoryStore(() => now);
  await source.put("a.pdf", Buffer.from("unsigned"), {
    contentType: "application/pdf",
  });
  const first = await runBackup({
    database,
    keepDays: 30,
    now,
    source,
    target,
  });

  now = new Date("2026-11-01T09:00:00Z");
  await source.put("a.pdf", Buffer.from("signed!!"), {
    allowOverwrite: true,
    contentType: "application/pdf",
  });
  const second = await runBackup({
    database,
    keepDays: 30,
    now,
    source,
    target,
  });
  assert.equal(second.filesCopied, 1);
  const newer = await selectReadyBackup(target);
  assert.equal(newer.database.pathname, second.databaseBackup);
  target.objects.get(newer.files[0].archivePath)!.body =
    Buffer.from("damaged!");
  await assert.rejects(
    selectReadyBackup(target, second.databaseBackup!),
    /content is missing or differs/,
  );
  assert.equal(
    (await selectReadyBackup(target)).database.pathname,
    first.databaseBackup,
  );

  now = new Date("2026-11-01T10:00:00Z");
  const repaired = await runBackup({
    database,
    keepDays: 30,
    now,
    source,
    target,
  });
  assert.equal(repaired.status, "ready");
  assert.equal(
    repaired.filesCopied,
    1,
    "A changed target ETag invalidates the retry cache",
  );
  assert.equal(
    (await selectReadyBackup(target)).database.pathname,
    repaired.databaseBackup,
  );
});

test("a listed source may be complete while a database-referenced signed PDF is absent or wrong", async () => {
  const source = memoryStore();
  const target = memoryStore();
  const original = await fixturePdf("Fictional original");
  const signed = await fixturePdf("Fictional signed");
  const { sourceKey, signedKey } = await completedEnvelope(
    await addUser("missing@example.test"),
    original,
    signed,
  );
  await source.put(sourceKey, original, { contentType: "application/pdf" });
  const absent = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(absent.status, "incomplete");
  assert.deepEqual(absent.fileFailures, [signedKey]);

  const wrong = Buffer.from(signed);
  wrong[wrong.length - 2] ^= 1;
  await source.put(signedKey, wrong, { contentType: "application/pdf" });
  const mismatched = await runBackup({
    database,
    keepDays: 30,
    source,
    target,
  });
  assert.equal(mismatched.status, "incomplete");
  assert.deepEqual(mismatched.fileFailures, [signedKey]);

  await source.put(signedKey, signed, {
    allowOverwrite: true,
    contentType: "application/pdf",
  });
  const complete = await runBackup({ database, keepDays: 30, source, target });
  assert.equal(complete.status, "ready");
  assert.equal(
    (await selectReadyBackup(target)).database.pathname,
    complete.databaseBackup,
  );
});

test("a source overwritten during backup and an overlapping run cannot publish snapshots", async () => {
  const source = memoryStore();
  const target = memoryStore();
  await source.put("a.pdf", "one", { contentType: "application/pdf" });
  const put = target.put;
  const arrived = Promise.withResolvers<void>();
  const unblock = Promise.withResolvers<void>();
  target.put = async (pathname, body, options) => {
    if (pathname.endsWith("/database.ndjson.gz")) {
      arrived.resolve();
      await unblock.promise;
    }
    return put(pathname, body, options);
  };
  const first = runBackup({ database, keepDays: 30, source, target });
  await Promise.race([arrived.promise, first]);
  try {
    const overlap = await runBackup({ database, keepDays: 30, source, target });
    assert.equal(overlap.status, "already_running");
    assert.equal(overlap.databaseBackup, null);
    await source.put("a.pdf", "two", {
      allowOverwrite: true,
      contentType: "application/pdf",
    });
  } finally {
    unblock.resolve();
  }
  const incomplete = await first;
  assert.equal(incomplete.status, "incomplete");
  assert.deepEqual(incomplete.fileFailures, ["a.pdf"]);
  await assert.rejects(selectReadyBackup(target), /no ready/);
});

test("a database payload modified after preflight fails before commit", async () => {
  await addUser("integrity@example.test");
  const source = memoryStore();
  const target = memoryStore();
  await runBackup({ database, keepDays: 30, source, target });
  const backup = await selectReadyBackup(target);
  await clearTables();
  const archived = target.objects.get(backup.database.pathname)!;
  archived.body = gzipSync(
    gunzipSync(archived.body).toString().replace("integrity@", "tampered@"),
  );
  await assert.rejects(
    selectReadyBackup(target, backup.database.pathname),
    /content is missing or differs/,
  );
  await assert.rejects(
    restoreSnapshot({ backup, database, source: target, target: null }),
    /content changed/,
  );
  assert.equal((await database.query('SELECT 1 FROM "user"')).rowCount, 0);
});

test("legacy recovery is explicit and compares actual file bytes", async () => {
  const archive = memoryStore();
  const target = memoryStore();
  const legacyDbPath = "database/2026-11-01T08-00-00-000Z.ndjson.gz";
  const legacyUserId = randomUUID();
  const header = {
    createdAt: "2026-11-01T08:00:00.000Z",
    format: "signudoc-backup",
    migrations: [],
    tables: ["user"],
    version: 1,
  };
  const legacyRow = {
    table: "user",
    row: {
      id: legacyUserId,
      name: "Legacy User",
      email: "legacy@example.test",
      emailVerified: true,
      role: "admin",
    },
  };
  await archive.put(
    legacyDbPath,
    gzipSync(`${JSON.stringify(header)}\n${JSON.stringify(legacyRow)}\n`),
    {
      contentType: "application/gzip",
    },
  );
  await archive.put("files/test.pdf", "pdf", {
    contentType: "application/pdf",
  });
  await target.put("test.pdf", "bad", { contentType: "application/pdf" });
  assert.equal((await listBackups(archive))[0]?.status, "legacy");
  await assert.rejects(selectReadyBackup(archive), /no ready/);
  assert.deepEqual(await restoreLegacyFiles(archive, target), {
    copied: 1,
    failures: [],
    skipped: 0,
  });
  assert.equal(target.objects.get("test.pdf")?.body.toString(), "pdf");
  const restored = await restoreDatabase({
    backupPath: legacyDbPath,
    database,
    store: archive,
  });
  assert.equal(restored.rows.user, 1);
  assert.equal(
    (
      await database.query('SELECT email FROM "user" WHERE id = $1', [
        legacyUserId,
      ])
    ).rows[0]?.email,
    "legacy@example.test",
  );
});
