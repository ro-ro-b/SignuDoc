import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  DualHumanError,
  type DualHumanSlot,
  type DualStage,
} from "./protocol.ts";
import { isPlainObject, sha256Hex, snapshotFileName } from "./snapshot.ts";

// The ceremony directory: the private, local record of one agreement's Dual
// lifecycle, shared by the app and the operator's command. Nothing in it is
// ever overwritten. A fact is a file that is created exactly once, and the
// journal is a chain of such files, so two processes cannot both record the
// same step and a missing or edited record shows.
//
//   <DUAL_CEREMONY_DIR>/                 private (0700), made by the operator
//     draft-ready.json                   the sender's side: {"envelopeId"}
//     pins.json                          the operator: object, template, owner, mint action
//     mint-ready.json                    the operator's command, once the mint is verified
//     <business ref>/
//       binding.json                     which envelope this reference is bound to
//       manifest.json                    the frozen, ordered manifest (private)
//       snapshots/1-issued.json ...      the public snapshots, ready to paste
//       evidence/supplier.json, buyer.json   private signer evidence
//       state/*.json                     one file per fact that gates something
//       ledger/<stage>/                  the public Dual answers, as received
//       issuer/                          the issuer command's own journals
//       receipt/                         the final receipt and pins for the buyer
//       journal/000001.json ...          hash-chained record of every step

// The turbopackIgnore comments stop the bundler from tracing the whole
// project into the server bundle because of a path it cannot analyse: the
// ceremony directory is outside the project, wherever the operator put it.

export const CEREMONY_LIMITS = {
  maxDocumentBytes: 512 * 1024,
  maxJournalEntryBytes: 64 * 1024,
  maxSmallFileBytes: 16 * 1024,
} as const;

export type Ceremony = {
  businessRef: string;
  /** <DUAL_CEREMONY_DIR>/<business ref> */
  dir: string;
  /** DUAL_CEREMONY_DIR */
  root: string;
};

export type CeremonyMarker =
  | "buyer-released"
  | "buyer_attested-confirmed"
  | "completed-confirmed"
  | "completion-emails-sent"
  | "completion-released"
  | "issued-confirmed"
  | "send-verified"
  | "supplier_attested-confirmed";

function unsupported(): never {
  throw new DualHumanError(
    "CEREMONY_UNSUPPORTED",
    "Dual single-agreement mode needs a POSIX file system for its private ceremony directory.",
    500,
  );
}

/** The directory exists, is ours alone, and is not a link to somewhere else. */
export function assertPrivateDirectory(directory: string, label: string) {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    unsupported();
  }

  let stat: fs.Stats;

  try {
    stat = fs.lstatSync(directory);
  } catch {
    throw new DualHumanError(
      "CEREMONY_DIR_MISSING",
      `${label} does not exist. Create it with mode 0700.`,
      500,
    );
  }

  if (
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    stat.uid !== process.getuid()
  ) {
    throw new DualHumanError(
      "CEREMONY_DIR_NOT_PRIVATE",
      `${label} must be a real directory with mode 0700 that belongs to the user the app runs as.`,
      500,
    );
  }
}

export function openCeremony(mode: {
  businessRef: string;
  ceremonyDir: string;
}): Ceremony {
  assertPrivateDirectory(mode.ceremonyDir, "DUAL_CEREMONY_DIR");

  return {
    businessRef: mode.businessRef,
    dir: path.join(
      /*turbopackIgnore: true*/ mode.ceremonyDir,
      mode.businessRef,
    ),
    root: mode.ceremonyDir,
  };
}

export const ceremonyPaths = {
  binding: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "binding.json"),
  draftReady: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.root, "draft-ready.json"),
  evidence: (ceremony: Ceremony, slot: DualHumanSlot) =>
    path.join(
      /*turbopackIgnore: true*/ ceremony.dir,
      "evidence",
      `${slot}.json`,
    ),
  issuerDir: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "issuer"),
  journalDir: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "journal"),
  ledgerDir: (ceremony: Ceremony, stage: DualStage) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "ledger", stage),
  manifest: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "manifest.json"),
  marker: (ceremony: Ceremony, marker: CeremonyMarker) =>
    path.join(
      /*turbopackIgnore: true*/ ceremony.dir,
      "state",
      `${marker}.json`,
    ),
  mintReady: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.root, "mint-ready.json"),
  pins: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.root, "pins.json"),
  receiptDir: (ceremony: Ceremony) =>
    path.join(/*turbopackIgnore: true*/ ceremony.dir, "receipt"),
  snapshot: (ceremony: Ceremony, stage: DualStage) =>
    path.join(
      /*turbopackIgnore: true*/ ceremony.dir,
      "snapshots",
      snapshotFileName(stage),
    ),
};

function fsyncDirectory(directory: string) {
  let descriptor: number | null = null;

  try {
    descriptor = fs.openSync(directory, "r");
    fs.fsyncSync(descriptor);
  } catch {
    // Not every file system lets a directory be synced. The file itself was.
  } finally {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
  }
}

export function ensurePrivateDirectory(directory: string) {
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
}

/**
 * Creates a file that must not exist yet, complete or not at all: the bytes
 * are written beside it and linked into place, so a reader never sees half a
 * file and of two writers exactly one succeeds. Returns false, and leaves
 * the file alone, when it already exists.
 */
export function createOnce(file: string, bytes: Uint8Array): boolean {
  const directory = path.dirname(file);

  ensurePrivateDirectory(directory);

  const temporary = path.join(
    /*turbopackIgnore: true*/
    directory,
    `.${path.basename(file)}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const descriptor = fs.openSync(
    temporary,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
    0o600,
  );

  try {
    fs.writeSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }

  try {
    fs.linkSync(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }

    throw error;
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  fsyncDirectory(directory);

  return true;
}

/**
 * Creates the file, or accepts one that already holds exactly these bytes.
 * A file with other content is a conflict, never replaced.
 */
export function createOnceOrSame(
  file: string,
  bytes: Uint8Array,
  what: string,
): "created" | "same" {
  if (createOnce(file, bytes)) {
    return "created";
  }

  const existing = readBounded(file, CEREMONY_LIMITS.maxDocumentBytes);

  if (!existing || !existing.equals(Buffer.from(bytes))) {
    throw new DualHumanError(
      "CEREMONY_CONFLICT",
      `${what} is already on file with different content. Nothing was replaced.`,
    );
  }

  return "same";
}

/** The file's bytes, or null when there is no such file. Never follows a link. */
export function readBounded(file: string, maxBytes: number): Buffer | null {
  let stat: fs.Stats;

  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;

    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }

    throw error;
  }

  if (!stat.isFile() || stat.size > maxBytes) {
    throw new DualHumanError(
      "CEREMONY_FILE_INVALID",
      `${path.basename(file)} in the ceremony directory is not a regular file of a sensible size.`,
      500,
    );
  }

  return fs.readFileSync(file);
}

export function parseJsonObject(
  bytes: Uint8Array,
  what: string,
): Record<string, unknown> {
  let value: unknown;

  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new DualHumanError(
      "CEREMONY_FILE_INVALID",
      `${what} is not valid JSON.`,
      500,
    );
  }

  if (!isPlainObject(value)) {
    throw new DualHumanError(
      "CEREMONY_FILE_INVALID",
      `${what} is not a JSON object.`,
      500,
    );
  }

  return value;
}

export function readJsonObject(
  file: string,
  maxBytes: number = CEREMONY_LIMITS.maxSmallFileBytes,
): { bytes: Buffer; value: Record<string, unknown> } | null {
  const bytes = readBounded(file, maxBytes);

  return bytes
    ? { bytes, value: parseJsonObject(bytes, path.basename(file)) }
    : null;
}

export function fileExists(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- journal

export type JournalEntry = Record<string, unknown> & {
  actor: string;
  at: string;
  event: string;
  prev: string;
  seq: number;
};

const JOURNAL_NAME = /^[0-9]{6}\.json$/;

function journalNames(directory: string): string[] {
  try {
    return fs
      .readdirSync(directory)
      .filter((name) => JOURNAL_NAME.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

/**
 * Adds one record to the ceremony journal. Each record is its own file,
 * numbered in order and carrying the SHA-256 of the one before, and it is
 * created exclusively: when the app and the operator's command record at
 * the same moment, one takes the number and the other takes the next.
 */
export function appendJournal(
  ceremony: Ceremony,
  actor: "app" | "operator",
  event: string,
  data: Record<string, unknown> = {},
  now: () => Date = () => new Date(),
): JournalEntry {
  const directory = ceremonyPaths.journalDir(ceremony);

  ensurePrivateDirectory(directory);

  for (let attempt = 0; attempt < 64; attempt += 1) {
    const names = journalNames(directory);
    const last = names.at(-1);
    const seq = last ? Number(last.slice(0, 6)) + 1 : 1;
    const prev = last
      ? sha256Hex(
          fs.readFileSync(path.join(/*turbopackIgnore: true*/ directory, last)),
        )
      : "";
    const entry: JournalEntry = {
      seq,
      at: now().toISOString(),
      actor,
      event,
      prev,
      ...data,
    };
    const bytes = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");

    if (bytes.length > CEREMONY_LIMITS.maxJournalEntryBytes) {
      throw new DualHumanError(
        "CEREMONY_JOURNAL_ENTRY_TOO_LARGE",
        "A ceremony journal record is too large.",
        500,
      );
    }

    if (
      createOnce(
        path.join(
          /*turbopackIgnore: true*/ directory,
          `${String(seq).padStart(6, "0")}.json`,
        ),
        bytes,
      )
    ) {
      return entry;
    }
  }

  throw new DualHumanError(
    "CEREMONY_JOURNAL_BUSY",
    "The ceremony journal could not be written.",
    500,
  );
}

export type JournalReading = {
  entries: JournalEntry[];
  ok: boolean;
  problem: string | null;
};

/** Reads the journal and checks its numbering and its hash chain. */
export function readJournal(ceremony: Ceremony): JournalReading {
  const directory = ceremonyPaths.journalDir(ceremony);
  const entries: JournalEntry[] = [];
  let head = "";

  for (const [index, name] of journalNames(directory).entries()) {
    const bytes = fs.readFileSync(
      path.join(/*turbopackIgnore: true*/ directory, name),
    );
    let entry: unknown;

    try {
      entry = JSON.parse(bytes.toString("utf8"));
    } catch {
      return { entries, ok: false, problem: `${name} is not valid JSON` };
    }

    if (
      !isPlainObject(entry) ||
      entry.seq !== index + 1 ||
      Number(name.slice(0, 6)) !== index + 1 ||
      entry.prev !== head
    ) {
      return {
        entries,
        ok: false,
        problem: `the chain is broken at ${name}`,
      };
    }

    head = sha256Hex(bytes);
    entries.push(entry as JournalEntry);
  }

  return { entries, ok: true, problem: null };
}
