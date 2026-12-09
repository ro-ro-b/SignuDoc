import { createHash, randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

import { del, get, list, put } from "@vercel/blob";

import { type DbExecutor, type DbPool, getDb } from "./db/connection.ts";
import { getRecipientCertificateKey } from "./services/storage-keys.ts";
import { readEnv, type EnvSource } from "./utils/env.ts";

// A backup becomes selectable when its inventory is published. The inventory
// binds a repeatable-read database export to immutable, verified Blob copies.
export const BACKUP_FORMAT = "signudoc-backup";
export const BACKUP_FORMAT_VERSION = 1;
export const DATABASE_PREFIX = "database/";
export const FILES_PREFIX = "files/";
const SNAPSHOT_PREFIX = "snapshots/";
const SNAPSHOT_FILES_PREFIX = "snapshot-files/";
const PROGRESS_PATH = "backup-progress-v2.json";
const BACKUP_LOCK_ID = 608_843_171;
const BACKUP_FILE_COPY_CONCURRENCY = 4;
const DEFAULT_KEEP_DAYS = 30;
const MIN_DATABASE_COPIES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows read from Postgres at a time while the database is written out. */
const EXPORT_BATCH_ROWS = 500;

/** The table migrate.mjs keeps; restore runs the migrations itself. */
export const MIGRATIONS_TABLE = "signudoc_migrations";

export type BackupBlob = {
  etag: string;
  pathname: string;
  size: number;
  uploadedAt: Date;
};

/** The part of a Blob store a backup uses. Replaced by a fake in tests. */
export type BackupStore = {
  delete(pathnames: string[]): Promise<void>;
  get(
    pathname: string,
    abortSignal?: AbortSignal,
  ): Promise<{
    contentType: string;
    etag: string;
    stream: ReadableStream<Uint8Array>;
  } | null>;
  list(options: {
    abortSignal?: AbortSignal;
    cursor?: string;
    prefix?: string;
  }): Promise<{
    blobs: BackupBlob[];
    cursor?: string;
    hasMore: boolean;
  }>;
  put(
    pathname: string,
    body: ReadableStream<Uint8Array> | Readable | Buffer | string,
    options: {
      contentType: string;
      abortSignal?: AbortSignal;
      allowOverwrite?: boolean;
      ifMatch?: string;
    },
  ): Promise<void>;
};

/** A private Vercel Blob store: the app's own (no token) or the backup's. */
export function createVercelBlobStore(token?: string): BackupStore {
  const auth = token ? { token } : {};

  return {
    async delete(pathnames) {
      if (pathnames.length > 0) {
        await del(pathnames, auth);
      }
    },
    async get(pathname, abortSignal) {
      const result = await get(pathname, {
        ...auth,
        access: "private",
        abortSignal,
        useCache: false,
      });

      if (!result || result.statusCode !== 200) {
        return null;
      }

      return {
        contentType: result.blob.contentType,
        etag: result.blob.etag,
        stream: result.stream,
      };
    },
    async list({ abortSignal, cursor, prefix }) {
      const result = await list({
        ...auth,
        abortSignal,
        cursor,
        limit: 1000,
        prefix,
      });

      return {
        blobs: result.blobs.map((blob) => ({
          etag: blob.etag,
          pathname: blob.pathname,
          size: blob.size,
          uploadedAt: blob.uploadedAt,
        })),
        cursor: result.cursor,
        hasMore: result.hasMore,
      };
    },
    async put(
      pathname,
      body,
      { contentType, abortSignal, allowOverwrite = false, ifMatch },
    ) {
      await put(pathname, body, {
        ...auth,
        access: "private",
        addRandomSuffix: false,
        abortSignal,
        allowOverwrite,
        ifMatch,
        contentType,
        multipart: typeof body !== "string" && !Buffer.isBuffer(body),
      });
    },
  };
}

export type BackupSettings = { keepDays: number; token: string };

/** The backup settings, or null when backups are not set up. */
export function readBackupSettings(
  env: EnvSource = process.env,
): BackupSettings | null {
  const token = readEnv(env, "BACKUP_BLOB_READ_WRITE_TOKEN");

  if (!token) {
    return null;
  }

  const keepDays = Number.parseInt(readEnv(env, "BACKUP_KEEP_DAYS") ?? "", 10);

  return {
    keepDays:
      Number.isFinite(keepDays) && keepDays >= 1 && keepDays <= 3650
        ? keepDays
        : DEFAULT_KEEP_DAYS,
    token,
  };
}

/** The store id inside a Blob read-write token, when it has one. */
function storeIdFromToken(token: string | undefined): string | null {
  return /^vercel_blob_rw_([A-Za-z0-9]+)_/.exec(token ?? "")?.[1] ?? null;
}

/**
 * True when the backup token is for the app's own store. A backup there
 * would not survive what it is for, and would copy itself every night.
 */
export function isBackupStoreTheAppStore(
  settings: BackupSettings,
  env: EnvSource = process.env,
): boolean {
  const backupStore = storeIdFromToken(settings.token)?.toLowerCase();
  const appStores = [
    storeIdFromToken(readEnv(env, "BLOB_READ_WRITE_TOKEN")),
    readEnv(env, "BLOB_STORE_ID")?.replace(/^store_/, "") ?? null,
  ]
    .filter((id): id is string => Boolean(id))
    .map((id) => id.toLowerCase());

  return Boolean(backupStore && appStores.includes(backupStore));
}

async function listAll(
  store: BackupStore,
  prefix?: string,
  abortSignal?: AbortSignal,
) {
  const blobs: BackupBlob[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;

  do {
    abortSignal?.throwIfAborted();
    const page = await store.list({ abortSignal, cursor, prefix });
    blobs.push(...page.blobs);
    if (page.hasMore) {
      if (!page.cursor || cursors.has(page.cursor)) {
        throw new Error("Blob listing ended before all objects were read.");
      }
      cursors.add(page.cursor);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);

  return blobs;
}

/** The public tables, in an order that inserts parents before children. */
export async function listTablesInRestoreOrder(
  database: Pick<DbPool, "query">,
): Promise<string[]> {
  const tables = await database.query<{ name: string }>(
    `
      SELECT table_name AS name
      FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `,
  );
  const references = await database.query<{ child: string; parent: string }>(
    `
      SELECT DISTINCT child.relname AS child, parent.relname AS parent
      FROM pg_constraint c
      JOIN pg_class child ON child.oid = c.conrelid
      JOIN pg_class parent ON parent.oid = c.confrelid
      JOIN pg_namespace n ON n.oid = child.relnamespace
      WHERE c.contype = 'f' AND n.nspname = 'public'
        AND child.relname <> parent.relname
    `,
  );
  const parents = new Map<string, Set<string>>();

  for (const { name } of tables.rows) {
    parents.set(name, new Set());
  }

  for (const { child, parent } of references.rows) {
    parents.get(child)?.add(parent);
  }

  const ordered: string[] = [];
  const placed = new Set<string>();

  while (ordered.length < parents.size) {
    const ready = [...parents.keys()].filter(
      (name) =>
        !placed.has(name) &&
        [...(parents.get(name) ?? [])].every(
          (parent) => placed.has(parent) || !parents.has(parent),
        ),
    );

    // A cycle between tables: put the rest in name order and let the
    // restore report what does not fit.
    const next =
      ready.length > 0
        ? ready
        : [...parents.keys()].filter((name) => !placed.has(name));

    for (const name of next) {
      placed.add(name);
      ordered.push(name);
    }
  }

  return ordered;
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * The database as NDJSON lines: a header, then one line per row, each
 * read with row_to_json so every Postgres type comes back as it went in.
 * Read in one repeatable-read snapshot, so the tables agree with each other.
 */
async function* exportDatabaseLines(
  client: DbExecutor,
  createdAt: Date,
): AsyncGenerator<string> {
  const tables = await listTablesInRestoreOrder(client);
  const migrations = await client
    .query<{ name: string }>(
      `SELECT version AS name FROM ${MIGRATIONS_TABLE} ORDER BY version`,
    )
    .then((result) => result.rows.map((row) => row.name));

  yield `${JSON.stringify({
    createdAt: createdAt.toISOString(),
    format: BACKUP_FORMAT,
    migrations,
    tables,
    version: BACKUP_FORMAT_VERSION,
  })}\n`;

  for (const [index, table] of tables.entries()) {
    if (table === MIGRATIONS_TABLE) continue;

    const cursorName = `backup_${String(index)}`;
    await client.query(
      `DECLARE ${cursorName} NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS row FROM ${quoteIdentifier(table)} t`,
    );

    for (;;) {
      const batch = await client.query<{ row: string }>(
        `FETCH ${String(EXPORT_BATCH_ROWS)} FROM ${cursorName}`,
      );
      for (const { row } of batch.rows) {
        yield `{"table":${JSON.stringify(table)},"row":${row}}\n`;
      }
      if (batch.rows.length < EXPORT_BATCH_ROWS) break;
    }

    await client.query(`CLOSE ${cursorName}`);
  }
}

type Digest = { sha256: string; size: number };
type BackupFile = Digest & {
  archivePath: string;
  contentType: string;
  pathname: string;
};
type ProgressFile = BackupFile & { sourceVersion: string; targetEtag: string };
export type ReadyBackup = {
  createdAt: string;
  database: Digest & { pathname: string };
  files: BackupFile[];
  format: typeof BACKUP_FORMAT;
  snapshotId: string;
  version: 2;
};

type FileReference = { pathname: string; sha256: string | null };

/** Read authoritative file references from the same snapshot as the export. */
async function readFileReferences(
  client: DbExecutor,
): Promise<FileReference[]> {
  const { rows } = await client.query<{
    evidence_key: string | null;
    recipient_evidence_sha256: string | null;
  }>(`SELECT DISTINCT evidence_key, recipient_evidence_sha256 FROM envelopes
      WHERE recipient_evidence_sha256 IS NOT NULL`);
  const { rows: references } = await client.query<FileReference>(`
    SELECT DISTINCT pathname, sha256 FROM (
      SELECT source_pdf_key AS pathname, source_pdf_hash AS sha256 FROM envelopes
      UNION ALL SELECT signed_pdf_key, signed_pdf_sha256 FROM envelopes
      UNION ALL SELECT evidence_key, evidence_sha256 FROM envelopes
      UNION ALL SELECT revision_key, revision_sha256 FROM envelopes
      UNION ALL SELECT source_pdf_key, NULL FROM templates
      UNION ALL SELECT source_pdf_key, source_sha256 FROM dual_tenant_agreement_templates
      UNION ALL SELECT image_key, NULL FROM fields
    ) AS refs WHERE pathname IS NOT NULL
  `);

  for (const row of rows) {
    if (!row.evidence_key)
      throw new Error("A certificate hash has no evidence key.");
    references.push({
      pathname: getRecipientCertificateKey(row.evidence_key),
      sha256: row.recipient_evidence_sha256,
    });
  }
  return references;
}

function snapshotDatabasePath(id: string) {
  return `${SNAPSHOT_PREFIX}${id}/database.ndjson.gz`;
}

function inventoryPath(id: string) {
  return `${SNAPSHOT_PREFIX}${id}/inventory.json`;
}

function objectStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Readable {
  return Readable.fromWeb(stream as import("node:stream/web").ReadableStream, {
    signal,
  });
}

function sameDigest(actual: Digest, expected: Digest) {
  return actual.size === expected.size && actual.sha256 === expected.sha256;
}

async function digestStream(stream: Readable): Promise<Digest> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { sha256: hash.digest("hex"), size };
}

/** Stream an upload and collect exactly the bytes sent to the store. */
async function uploadAndDigest(
  store: BackupStore,
  pathname: string,
  body: Readable,
  options: Parameters<BackupStore["put"]>[2],
  expected?: Digest,
): Promise<Digest> {
  const hash = createHash("sha256");
  let size = 0;
  let actual: Digest | undefined;
  const measured = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
    flush(callback) {
      actual = { sha256: hash.digest("hex"), size };
      callback(
        expected && !sameDigest(actual, expected)
          ? new Error(`Backup content changed at ${pathname}.`)
          : undefined,
      );
    },
  });
  const piping = pipeline(body, measured, { signal: options.abortSignal });
  const uploading = Promise.resolve().then(() =>
    store.put(pathname, measured, options),
  );
  try {
    await Promise.all([piping, uploading]);
  } catch (error) {
    measured.destroy(error instanceof Error ? error : new Error(String(error)));
    await Promise.allSettled([piping, uploading]);
    throw error;
  }
  if (!actual) throw new Error(`Upload did not consume ${pathname}.`);
  return actual;
}

async function verifyObject(
  store: BackupStore,
  pathname: string,
  expected: Digest & { contentType?: string },
  abortSignal?: AbortSignal,
) {
  const found = await store.get(pathname, abortSignal);
  if (
    !found ||
    !sameDigest(
      await digestStream(objectStream(found.stream, abortSignal)),
      expected,
    ) ||
    (expected.contentType && found.contentType !== expected.contentType)
  ) {
    throw new RestoreError(
      `Backup content is missing or differs at ${pathname}.`,
    );
  }
  return found.etag;
}

function versionOf(blob: BackupBlob) {
  return JSON.stringify([blob.etag, blob.size, blob.uploadedAt.toISOString()]);
}

async function copySnapshotFile(
  source: BackupStore,
  target: BackupStore,
  original: BackupBlob,
  sourceVersion: string,
  signal: AbortSignal,
): Promise<ProgressFile> {
  const found = await source.get(original.pathname, signal);
  if (!found) throw new Error("The source file disappeared.");
  if (!original.etag || found.etag !== original.etag) {
    await found.stream.cancel();
    throw new Error("The source version changed.");
  }
  const archivePath = `${SNAPSHOT_FILES_PREFIX}${randomUUID()}`;
  const fileDigest = await uploadAndDigest(
    target,
    archivePath,
    objectStream(found.stream),
    { contentType: found.contentType, abortSignal: signal },
  );
  if (fileDigest.size !== original.size)
    throw new Error("The source file size changed.");
  const targetEtag = await verifyObject(
    target,
    archivePath,
    { ...fileDigest, contentType: found.contentType },
    signal,
  );
  return {
    pathname: original.pathname,
    archivePath,
    contentType: found.contentType,
    sourceVersion,
    targetEtag,
    ...fileDigest,
  };
}

async function readJson(
  store: BackupStore,
  pathname: string,
): Promise<unknown> {
  const found = await store.get(pathname);
  return found ? JSON.parse(await new Response(found.stream).text()) : null;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isDigest(value: unknown): value is Digest {
  return (
    record(value) &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0
  );
}

function isBackupFile(value: unknown): value is BackupFile {
  return (
    record(value) &&
    typeof value.pathname === "string" &&
    !!value.pathname &&
    typeof value.archivePath === "string" &&
    /^snapshot-files\/[a-f0-9-]{36}$/.test(value.archivePath) &&
    typeof value.contentType === "string" &&
    !!value.contentType &&
    isDigest(value)
  );
}

function isProgressFile(value: unknown): value is ProgressFile {
  return (
    record(value) &&
    typeof value.sourceVersion === "string" &&
    typeof value.targetEtag === "string" &&
    !!value.targetEtag &&
    isBackupFile(value)
  );
}

async function readProgress(store: BackupStore) {
  const value = await readJson(store, PROGRESS_PATH);
  if (value === null) return new Map<string, ProgressFile>();
  if (!Array.isArray(value) || !value.every(isProgressFile)) {
    throw new Error("The backup progress inventory is invalid.");
  }
  return new Map(value.map((file) => [file.pathname, file]));
}

async function saveProgress(store: BackupStore, files: Iterable<ProgressFile>) {
  await store.put(PROGRESS_PATH, JSON.stringify([...files]), {
    allowOverwrite: true,
    contentType: "application/json",
  });
}

async function readInventory(
  store: BackupStore,
  id: string,
): Promise<ReadyBackup> {
  const value = await readJson(store, inventoryPath(id));
  if (
    !record(value) ||
    value.format !== BACKUP_FORMAT ||
    value.version !== 2 ||
    value.snapshotId !== id ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !id.startsWith(
      new Date(value.createdAt).toISOString().replace(/[:.]/g, "-"),
    ) ||
    !record(value.database) ||
    value.database.pathname !== snapshotDatabasePath(id) ||
    !isDigest(value.database) ||
    !Array.isArray(value.files) ||
    !value.files.every(isBackupFile) ||
    new Set(value.files.map((file) => file.pathname)).size !==
      value.files.length ||
    new Set(value.files.map((file) => file.archivePath)).size !==
      value.files.length
  ) {
    throw new RestoreError(
      `Backup ${id} does not have a valid ready inventory.`,
    );
  }
  return value as ReadyBackup;
}

export type BackupListing = {
  pathname: string;
  size: number;
  status: "ready" | "incomplete" | "legacy";
};

export async function listBackups(
  store: BackupStore,
): Promise<BackupListing[]> {
  const artifacts = await listAll(store, SNAPSHOT_PREFIX);
  const paths = new Set(artifacts.map((blob) => blob.pathname));
  const snapshots = artifacts.flatMap(({ pathname, size }): BackupListing[] => {
    const id = snapshotIdFromPath(pathname);
    return id
      ? [
          {
            pathname,
            size,
            status: paths.has(inventoryPath(id)) ? "ready" : "incomplete",
          },
        ]
      : [];
  });
  return [
    ...snapshots,
    ...(await listAll(store, DATABASE_PREFIX)).map(({ pathname, size }) => ({
      pathname,
      size,
      status: "legacy" as const,
    })),
  ].sort((a, b) => b.pathname.localeCompare(a.pathname));
}

function snapshotIdFromPath(pathname: string) {
  return /^snapshots\/([0-9TZ-]+-[a-f0-9-]{36})\/database\.ndjson\.gz$/.exec(
    pathname,
  )?.[1];
}

/** Restore preflight checks the actual bytes, including otherwise reusable files. */
export async function selectReadyBackup(
  store: BackupStore,
  pathname?: string,
): Promise<ReadyBackup> {
  const candidates = pathname
    ? [pathname]
    : (await listBackups(store))
        .filter((backup) => backup.status === "ready")
        .map((backup) => backup.pathname);
  const failed: string[] = [];
  for (const candidate of candidates) {
    try {
      const id = snapshotIdFromPath(candidate);
      if (!id) throw new RestoreError(`Invalid snapshot path ${candidate}.`);
      const inventory = await readInventory(store, id);
      await verifyObject(store, candidate, inventory.database);
      for (const file of inventory.files)
        await verifyObject(store, file.archivePath, file);
      return inventory;
    } catch (error) {
      if (pathname) throw error;
      failed.push(candidate);
    }
  }
  throw new RestoreError(
    failed.length
      ? `No ready backup passed verification. Failed: ${failed.join(", ")}.`
      : "The store has no ready database and files snapshots. Use --list to inspect backups.",
  );
}

export type BackupSummary = {
  databaseBackup: string | null;
  databaseBackupsRemoved: number;
  fileFailures: string[];
  filesCopied: number;
  filesRemoved: number;
  filesUnchanged: number;
  status: "ready" | "incomplete" | "already_running";
  stoppedEarly: boolean;
};

async function pruneSnapshots(
  store: BackupStore,
  cutoff: number,
  progress: Map<string, ProgressFile>,
  current: ReadyBackup,
) {
  const artifacts = await listAll(store, SNAPSHOT_PREFIX);
  const listedIds = new Set(
    artifacts.flatMap(({ pathname }) => {
      const id = /^snapshots\/([^/]+)\/inventory\.json$/.exec(pathname)?.[1];
      return id ? [id] : [];
    }),
  );
  listedIds.delete(current.snapshotId);
  const inventories = [current];
  for (const id of listedIds) inventories.push(await readInventory(store, id));
  inventories.sort((a, b) => b.snapshotId.localeCompare(a.snapshotId));
  const kept = inventories.filter(
    (inventory, index) =>
      inventory === current ||
      index < MIN_DATABASE_COPIES ||
      Date.parse(inventory.createdAt) >= cutoff,
  );
  const retainedIds = new Set(kept.map(({ snapshotId }) => snapshotId));
  const expired = inventories.filter(
    ({ snapshotId }) => !retainedIds.has(snapshotId),
  );
  // Remove eligibility first. Referenced versions are never collected while
  // a retained inventory still names them.
  await store.delete(
    expired.map(({ snapshotId }) => inventoryPath(snapshotId)),
  );
  const databases = artifacts.filter(({ pathname, uploadedAt }) => {
    const id = snapshotIdFromPath(pathname);
    return id && !retainedIds.has(id) && uploadedAt.getTime() < cutoff;
  });
  await store.delete(databases.map(({ pathname }) => pathname));

  const referenced = new Set([
    ...kept.flatMap(({ files }) => files.map(({ archivePath }) => archivePath)),
    ...Array.from(progress.values(), ({ archivePath }) => archivePath),
  ]);
  const orphaned = (await listAll(store, SNAPSHOT_FILES_PREFIX)).filter(
    ({ pathname, uploadedAt }) =>
      !referenced.has(pathname) && uploadedAt.getTime() < cutoff,
  );
  await store.delete(orphaned.map(({ pathname }) => pathname));
  return {
    databaseBackupsRemoved: databases.length,
    filesRemoved: orphaned.length,
  };
}

/** Publish a ready snapshot only when its DB export and full file inventory agree. */
export async function runBackup({
  database = getDb(),
  deadline = Date.now() + 240_000,
  keepDays,
  now = new Date(),
  source,
  target,
}: {
  database?: DbPool;
  deadline?: number;
  keepDays: number;
  now?: Date;
  source: BackupStore;
  target: BackupStore;
}): Promise<BackupSummary> {
  const summary: BackupSummary = {
    databaseBackup: null,
    databaseBackupsRemoved: 0,
    fileFailures: [],
    filesCopied: 0,
    filesRemoved: 0,
    filesUnchanged: 0,
    status: "incomplete",
    stoppedEarly: false,
  };
  // The initial file listing brackets the repeatable-read database snapshot.
  // Source versions are checked again before publishing the inventory.
  const originals = await listAll(source);
  const client = await database.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1) AS locked",
      [BACKUP_LOCK_ID],
    );
    if (!lock.rows[0]?.locked) return { ...summary, status: "already_running" };
    const progress = await readProgress(target);
    const references = await readFileReferences(client);
    const snapshotId = `${now.toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
    const pathname = snapshotDatabasePath(snapshotId);
    summary.databaseBackup = pathname;
    const compressed = createGzip();
    const exporting = pipeline(
      Readable.from(exportDatabaseLines(client, now)),
      compressed,
    );
    try {
      const [digest] = await Promise.all([
        uploadAndDigest(target, pathname, compressed, {
          contentType: "application/gzip",
        }),
        exporting,
      ]);
      await verifyObject(target, pathname, digest);
      const inventory: ReadyBackup = {
        createdAt: now.toISOString(),
        database: { pathname, ...digest },
        files: [],
        format: BACKUP_FORMAT,
        snapshotId,
        version: 2,
      };
      const copySignal = AbortSignal.timeout(
        Math.max(1, deadline - Date.now()),
      );
      const archived = new Map(
        (await listAll(target, SNAPSHOT_FILES_PREFIX)).map((file) => [
          file.pathname,
          file,
        ]),
      );
      const currentFiles = new Map<string, ProgressFile>();
      const remaining = originals.values();
      async function copyFiles() {
        while (!copySignal.aborted && Date.now() < deadline) {
          const next = remaining.next();
          if (next.done) return;
          const original = next.value;
          try {
            const sourceVersion = versionOf(original);
            const cached = progress.get(original.pathname);
            const stored = cached && archived.get(cached.archivePath);
            if (
              original.etag &&
              cached?.sourceVersion === sourceVersion &&
              stored?.etag === cached.targetEtag &&
              stored.size === cached.size
            ) {
              currentFiles.set(original.pathname, cached);
              summary.filesUnchanged += 1;
              continue;
            }
            const verified = await copySnapshotFile(
              source,
              target,
              original,
              sourceVersion,
              copySignal,
            );
            currentFiles.set(original.pathname, verified);
            progress.set(original.pathname, verified);
            summary.filesCopied += 1;
          } catch (error) {
            if (copySignal.aborted) return;
            summary.fileFailures.push(original.pathname);
            console.error(
              `[backup] Could not copy ${original.pathname}:`,
              error instanceof Error ? error.message : error,
            );
          }
        }
      }
      // Drain the workers before saving progress or checking the final source.
      await Promise.all(
        Array.from(
          { length: Math.min(BACKUP_FILE_COPY_CONCURRENCY, originals.length) },
          copyFiles,
        ),
      );
      if (copySignal.aborted || Date.now() >= deadline) {
        await saveProgress(target, progress.values());
        summary.stoppedEarly = true;
        return summary;
      }
      let finalSource: Map<string, BackupBlob>;
      try {
        finalSource = new Map(
          (await listAll(source, undefined, copySignal)).map((file) => [
            file.pathname,
            file,
          ]),
        );
      } catch (error) {
        if (!copySignal.aborted) throw error;
        await saveProgress(target, progress.values());
        summary.stoppedEarly = true;
        return summary;
      }
      for (const original of originals) {
        const final = finalSource.get(original.pathname);
        if (!final || versionOf(final) !== versionOf(original)) {
          summary.fileFailures.push(original.pathname);
        }
      }
      for (const reference of references) {
        const backing = currentFiles.get(reference.pathname);
        if (
          !backing ||
          (reference.sha256 && backing.sha256 !== reference.sha256)
        ) {
          summary.fileFailures.push(reference.pathname);
        }
      }
      summary.fileFailures = [...new Set(summary.fileFailures)];
      for (const [original, file] of progress) {
        const final = finalSource.get(original);
        if (!final || versionOf(final) !== file.sourceVersion)
          progress.delete(original);
      }
      await saveProgress(target, progress.values());
      summary.stoppedEarly = copySignal.aborted || Date.now() >= deadline;
      if (summary.stoppedEarly || summary.fileFailures.length) return summary;
      // Preserve source listing order even when copies finish out of order.
      inventory.files = Array.from(
        new Set(originals.map((original) => original.pathname)),
        (originalPath) => {
          const verified = currentFiles.get(originalPath);
          if (!verified)
            throw new Error(`Backup did not verify ${originalPath}.`);
          const { pathname, archivePath, contentType, size, sha256 } = verified;
          return { pathname, archivePath, contentType, size, sha256 };
        },
      );
      const manifestPath = inventoryPath(snapshotId);
      const manifest = JSON.stringify(inventory);
      await target.put(manifestPath, manifest, {
        contentType: "application/json",
      });
      await verifyObject(target, manifestPath, {
        size: Buffer.byteLength(manifest),
        sha256: createHash("sha256").update(manifest).digest("hex"),
      });
      summary.status = "ready";
      return {
        ...summary,
        ...(await pruneSnapshots(
          target,
          now.getTime() - keepDays * DAY_MS,
          progress,
          inventory,
        )),
      };
    } catch (error) {
      compressed.destroy(
        error instanceof Error ? error : new Error(String(error)),
      );
      throw error;
    } finally {
      await exporting.catch(() => undefined);
    }
  } finally {
    // The database work is read-only. Rollback releases the transaction lock
    // even when copying or inventory publication failed.
    let discard = false;
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    client.release(discard);
  }
}

/** Reads a database backup back as its header and rows. */
export async function* readDatabaseBackup(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<
  | {
      header: {
        createdAt: string;
        format: string;
        migrations: string[];
        tables: string[];
        version: number;
      };
      kind: "header";
    }
  | {
      kind: "row";
      row: Record<string, unknown>;
      rowJson: string;
      table: string;
    }
> {
  const lines = createGunzip();

  // A read error ends the loop below with that error.
  pipeline(
    Readable.fromWeb(stream as import("node:stream/web").ReadableStream),
    lines,
  ).catch(() => {});
  // Decoded as one stream, so a character split between two chunks stays
  // whole.
  lines.setEncoding("utf8");

  let buffered = "";
  let tables: Set<string> | undefined;

  for await (const chunk of lines) {
    buffered += chunk as string;

    let newline = buffered.indexOf("\n");

    while (newline >= 0) {
      const line = buffered.slice(0, newline);

      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");

      if (!line.trim()) {
        continue;
      }

      if (!tables) {
        const parsed: unknown = JSON.parse(line);
        if (
          !record(parsed) ||
          parsed.format !== BACKUP_FORMAT ||
          parsed.version !== BACKUP_FORMAT_VERSION ||
          typeof parsed.createdAt !== "string" ||
          !Array.isArray(parsed.migrations) ||
          !parsed.migrations.every(
            (name: unknown) => typeof name === "string",
          ) ||
          !Array.isArray(parsed.tables) ||
          !parsed.tables.every((name: unknown) => typeof name === "string")
        ) {
          throw new RestoreError(
            "The SignuDoc database backup header is invalid.",
          );
        }
        tables = new Set(parsed.tables);
        yield {
          header: {
            createdAt: parsed.createdAt,
            format: parsed.format,
            migrations: parsed.migrations,
            tables: parsed.tables,
            version: parsed.version,
          },
          kind: "header",
        };
        continue;
      }

      // Keep the row JSON from Postgres intact, including numbers that cannot
      // be represented as JavaScript numbers without losing precision.
      const match = /^\{"table":("(?:[^"\\]|\\.)*"),"row":(.*)\}$/.exec(line);
      const table: unknown = match && JSON.parse(match[1]);
      const row: unknown = match && JSON.parse(match[2]);
      if (
        !match ||
        typeof table !== "string" ||
        !tables.has(table) ||
        table === MIGRATIONS_TABLE ||
        !record(row)
      ) {
        throw new RestoreError(
          "The SignuDoc database backup contains an invalid row.",
        );
      }
      yield { kind: "row", row, rowJson: match[2], table };
    }
  }

  if (!tables || buffered.trim()) {
    throw new RestoreError(
      "The SignuDoc database backup is empty or truncated.",
    );
  }
}

export class RestoreError extends Error {}

const RESTORE_BATCH_ROWS = 500;

/**
 * Loads a database backup into an empty database that has the same or
 * newer migrations applied. All of it lands in one transaction, or none.
 */
export async function restoreDatabase({
  backupPath,
  beforeCommit,
  database,
  expected,
  store,
}: {
  backupPath: string;
  beforeCommit?: () => Promise<void>;
  database: DbPool;
  expected?: Digest;
  store: BackupStore;
}): Promise<{ rows: Record<string, number> }> {
  const applied = new Set(
    (
      await database.query<{ version: string }>(
        `SELECT version FROM ${MIGRATIONS_TABLE}`,
      )
    ).rows.map((row) => row.version),
  );
  const client = await database.connect();
  const counts: Record<string, number> = {};
  let batchTable: string | null = null;
  let batch: string[] = [];
  let columns: string;

  async function flush() {
    if (!batchTable || batch.length === 0) {
      return;
    }

    const table = quoteIdentifier(batchTable);

    // Only the columns the backup has, so a column added by a newer
    // migration gets its default.
    await client.query(
      `INSERT INTO ${table} (${columns}) SELECT ${columns} FROM json_populate_recordset(null::${table}, $1::json)`,
      [`[${batch.join(",")}]`],
    );
    counts[batchTable] = (counts[batchTable] ?? 0) + batch.length;
    batch = [];
  }

  try {
    await client.query("BEGIN");

    // Workspace senders have no local user row. Check every kind of owner
    // and their documents before replacing anything. Hold the tables against
    // writes until commit, so an install cannot become populated between this
    // check and the deletes below. Reads remain available.
    await client.query(
      'LOCK TABLE "user", dual_workspaces, envelopes IN SHARE ROW EXCLUSIVE MODE',
    );
    const existing = await client.query<{ populated: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "user")
         OR EXISTS (SELECT 1 FROM dual_workspaces)
         OR EXISTS (SELECT 1 FROM envelopes) AS populated`,
    );

    if (existing.rows[0]?.populated !== false) {
      throw new RestoreError(
        "The database already has accounts, workspaces, or documents in it. Restore into a new, empty database.",
      );
    }

    const found = await store.get(backupPath);
    if (!found) throw new RestoreError(`There is no backup at ${backupPath}.`);
    const stream = expected
      ? checkedDownload(found.stream, expected, backupPath)
      : found.stream;

    for await (const entry of readDatabaseBackup(stream)) {
      if (entry.kind === "header") {
        const missing = entry.header.migrations.filter(
          (version) => !applied.has(version),
        );

        if (missing.length > 0) {
          throw new RestoreError(
            `The backup is from a newer version of SignuDoc. Update this copy first; it lacks ${missing.join(", ")}.`,
          );
        }

        // A new install can already have a row or two of its own (a seal
        // key, its settings). The backup's take their place.
        for (const table of [...entry.header.tables].reverse()) {
          if (table !== MIGRATIONS_TABLE) {
            await client.query(`DELETE FROM ${quoteIdentifier(table)}`);
          }
        }

        continue;
      }

      if (entry.table !== batchTable || batch.length >= RESTORE_BATCH_ROWS) {
        await flush();
        batchTable = entry.table;
        columns = Object.keys(entry.row).map(quoteIdentifier).join(", ");
      }

      batch.push(entry.rowJson);
    }

    await flush();
    await beforeCommit?.();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  return { rows: counts };
}

function checkedDownload(
  stream: ReadableStream<Uint8Array>,
  expected: Digest,
  pathname: string,
) {
  const hash = createHash("sha256");
  let size = 0;
  return stream.pipeThrough(
    new TransformStream({
      transform(chunk: Uint8Array, controller) {
        hash.update(chunk);
        size += chunk.byteLength;
        controller.enqueue(chunk);
      },
      flush() {
        if (!sameDigest({ size, sha256: hash.digest("hex") }, expected)) {
          throw new RestoreError(`Backup content changed at ${pathname}.`);
        }
      },
    }),
  );
}

type FileRestoreResult = {
  copied: number;
  failures: string[];
  skipped: number;
};

async function restoreFile(
  source: BackupStore,
  target: BackupStore,
  file: BackupFile,
): Promise<"copied" | "skipped"> {
  const present = await target.get(file.pathname);
  if (
    present &&
    sameDigest(await digestStream(objectStream(present.stream)), file) &&
    present.contentType === file.contentType
  ) {
    return "skipped";
  }
  if (present && !present.etag) {
    throw new RestoreError(
      `The destination version could not be checked at ${file.pathname}.`,
    );
  }
  const found = await source.get(file.archivePath);
  if (!found)
    throw new RestoreError(`Missing backup content at ${file.archivePath}.`);
  await uploadAndDigest(
    target,
    file.pathname,
    objectStream(found.stream),
    {
      contentType: file.contentType,
      allowOverwrite: Boolean(present),
      ifMatch: present?.etag,
    },
    file,
  );
  await verifyObject(target, file.pathname, file);
  return "copied";
}

/** Copies the files belonging to exactly this verified database snapshot. */
export async function restoreFiles({
  backup,
  source,
  target,
}: {
  backup: ReadyBackup;
  source: BackupStore;
  target: BackupStore;
}): Promise<FileRestoreResult> {
  const result: FileRestoreResult = { copied: 0, failures: [], skipped: 0 };
  for (const file of backup.files) {
    try {
      result[await restoreFile(source, target, file)] += 1;
    } catch {
      result.failures.push(file.pathname);
    }
  }
  return result;
}

/** Keeps the target database empty if files fail. A retry verifies any partial copies. */
export async function restoreSnapshot({
  backup,
  database,
  source,
  target,
}: {
  backup: ReadyBackup;
  database: DbPool;
  source: BackupStore;
  target: BackupStore | null;
}): Promise<{ rows: Record<string, number>; files: FileRestoreResult | null }> {
  let files: FileRestoreResult | null = null;
  const { rows } = await restoreDatabase({
    backupPath: backup.database.pathname,
    database,
    expected: backup.database,
    store: source,
    beforeCommit: target
      ? async () => {
          files = await restoreFiles({ backup, source, target });
          if (files.failures.length) {
            throw new RestoreError(
              `File recovery failed for ${files.failures.join(", ")}. Retry with --backup ${backup.database.pathname}.`,
            );
          }
        }
      : undefined,
  });
  return { rows, files };
}

/** Best-effort compatibility for the old shared, mutable files/ backup. */
export async function restoreLegacyFiles(
  source: BackupStore,
  target: BackupStore,
): Promise<FileRestoreResult> {
  const result: FileRestoreResult = { copied: 0, failures: [], skipped: 0 };
  for (const copy of await listAll(source, FILES_PREFIX)) {
    const pathname = copy.pathname.slice(FILES_PREFIX.length);
    try {
      const found = await source.get(copy.pathname);
      if (!found)
        throw new RestoreError(`Missing legacy file at ${copy.pathname}.`);
      const digest = await digestStream(objectStream(found.stream));
      result[
        await restoreFile(source, target, {
          pathname,
          archivePath: copy.pathname,
          contentType: found.contentType,
          ...digest,
        })
      ] += 1;
    } catch {
      result.failures.push(pathname);
    }
  }
  return result;
}
