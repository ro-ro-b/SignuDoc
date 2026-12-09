// Restores into a new, empty database and Blob store.
// See docs/backup-and-restore.md for setup and recovery commands.

import { parseArgs } from "node:util";
import pg from "pg";

import { runMigrations } from "../db/migrate.mjs";
import {
  createVercelBlobStore,
  isBackupStoreTheAppStore,
  listBackups,
  restoreDatabase,
  restoreFiles,
  restoreLegacyFiles,
  restoreSnapshot,
  selectReadyBackup,
} from "../src/lib/backup.ts";

function requireVariable(name: string): string {
  const value = process.env[name]?.trim();
  if (!value)
    throw new Error(`Set ${name} first. See docs/backup-and-restore.md.`);
  return value;
}

function printFiles({
  copied,
  failures,
  skipped,
}: Awaited<ReturnType<typeof restoreFiles>>) {
  console.log(`  ${copied} files copied, ${skipped} already match the backup.`);
  if (failures.length) {
    throw new Error(
      `File recovery failed for ${failures.join(", ")}. Retry with the same --backup path.`,
    );
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      backup: { type: "string" },
      "files-only": { type: "boolean" },
      legacy: { type: "boolean" },
      list: { type: "boolean" },
      "skip-files": { type: "boolean" },
    },
  });
  const {
    backup: pathname,
    "files-only": filesOnly,
    legacy,
    list,
    "skip-files": skipFiles,
  } = values;
  if (filesOnly && skipFiles)
    throw new Error("Choose --files-only or --skip-files.");
  if (list && (pathname || filesOnly || skipFiles || legacy)) {
    throw new Error("Use --list by itself.");
  }
  if (filesOnly && !pathname) {
    throw new Error(
      "Provide the original snapshot path with --backup when retrying --files-only.",
    );
  }
  if (legacy && !/^database\/[0-9TZ-]+\.ndjson\.gz$/.test(pathname ?? "")) {
    throw new Error(
      "Legacy recovery requires --legacy --backup database/<name>.ndjson.gz.",
    );
  }

  const backupToken = requireVariable("BACKUP_BLOB_READ_WRITE_TOKEN");
  const backupStore = createVercelBlobStore(backupToken);
  if (list) {
    for (const backup of await listBackups(backupStore)) {
      console.log(
        `${backup.status.padEnd(10)} ${backup.pathname}  ${Math.round(backup.size / 1024)} KB`,
      );
    }
    return;
  }

  const targetToken = skipFiles
    ? null
    : requireVariable("BLOB_READ_WRITE_TOKEN");
  if (
    targetToken &&
    (targetToken === backupToken ||
      isBackupStoreTheAppStore({ keepDays: 0, token: backupToken }))
  ) {
    throw new Error(
      "Set BLOB_READ_WRITE_TOKEN for a separate, new Blob store.",
    );
  }
  const target = targetToken ? createVercelBlobStore(targetToken) : null;
  if (legacy) {
    console.warn(
      "Legacy recovery uses unpaired files from a shared archive. Original file versions and completeness cannot be verified.",
    );
  }
  const backup = legacy ? null : await selectReadyBackup(backupStore, pathname);
  const backupPath = backup?.database.pathname ?? pathname!;
  console.log(`Restoring ${backupPath}…`);

  if (filesOnly && target) {
    printFiles(
      backup
        ? await restoreFiles({ backup, source: backupStore, target })
        : await restoreLegacyFiles(backupStore, target),
    );
    console.log("File recovery complete.");
    return;
  }

  const connectionString = requireVariable("DATABASE_URL");
  console.log("Applying migrations…");
  await runMigrations({ connectionString });
  const database = new pg.Pool({ connectionString, max: 2 });
  try {
    if (backup) {
      const { rows, files } = await restoreSnapshot({
        backup,
        database,
        source: backupStore,
        target,
      });
      if (files) printFiles(files);
      printRows(rows);
    } else {
      const { rows } = await restoreDatabase({
        backupPath,
        database,
        store: backupStore,
        beforeCommit: target
          ? async () =>
              printFiles(await restoreLegacyFiles(backupStore, target))
          : undefined,
      });
      printRows(rows);
    }
  } finally {
    await database.end();
  }

  console.log(
    skipFiles
      ? "Database recovery complete."
      : legacy
        ? "Legacy recovery complete. Check the recovered documents against their recorded hashes."
        : "Snapshot recovery complete. Sign in to the new install and check the recovered documents.",
  );
}

function printRows(rows: Record<string, number>) {
  for (const [table, count] of Object.entries(rows)) {
    console.log(`  ${table}: ${count} rows`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
