import { createHash } from "node:crypto";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { isQuoteMoney } from "./quote-amendment-terms.ts";

export type QuoteVersion = {
  quoteId: string;
  label: string;
  total: string | null;
  previousTotal: string | null;
  businessRef: string | null;
};

export function quoteIdFromTitle(title: string): string | null {
  const generated =
    /^(?:(?:Amendment|Renewal) · )*Quote ([^\n]{1,32}?) · .+$/iu.exec(
      title.trim(),
    );
  if (generated?.[1]?.trim()) return generated[1].trim().toUpperCase();
  const ids = new Set(
    title.toUpperCase().match(/\b(?:QS|QT|QTE|QUOTE)-\d+\b/g),
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

// Only use a separately labelled, unambiguous total. An item price, payment
// amount or mention of an earlier total in the terms is not the quote total.
const QUOTE_TOTAL =
  /^(?:grand total|quote total|total(?: amount)?)(?:\s*:\s*|\s+|$)(.*)$/i;
const REVISED_TOTAL =
  /^(?:revised|new) (?:quote )?total(?:\s*:\s*|\s+|$)(.*)$/i;

export function labelledQuoteTotal(
  lines: string[],
  revised: boolean,
  strict = false,
): string | null {
  const totals = new Set<string>();
  const label = revised ? REVISED_TOTAL : QUOTE_TOTAL;
  for (const [i, line] of lines.entries()) {
    const match = label.exec(line.trim());
    if (!match) continue;
    const value = match[1]?.trim() || lines[i + 1]?.trim() || "";
    if (isQuoteMoney(value)) totals.add(value);
    else if (strict) return null;
  }
  return totals.size === 1 ? [...totals][0]! : null;
}

export async function readLabelledPdfQuote(
  body: Uint8Array,
  quoteId: string,
  revised: boolean,
): Promise<string | null> {
  const lines = await readPdfFirstPageLines(body);
  if (
    !lines.some(
      (value) =>
        value.toUpperCase() === quoteId || quoteIdFromTitle(value) === quoteId,
    )
  )
    return null;
  return labelledQuoteTotal(lines, revised);
}

export async function readPdfFirstPageLines(
  body: Uint8Array,
): Promise<string[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: Uint8Array.from(body),
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const text = await (await doc.getPage(1)).getTextContent();
    let line = "";
    const lines: string[] = [];
    for (const item of text.items) {
      if (!("str" in item)) continue;
      line += item.str;
      if (item.hasEOL) {
        if (line.trim()) lines.push(line.trim());
        line = "";
      }
    }
    if (line.trim()) lines.push(line.trim());
    return lines;
  } finally {
    await task.destroy();
  }
}

type QuoteRow = {
  id: string;
  parent: string | null;
  kind: string | null;
  title: string | null;
  businessRef: string | null;
  sourceKey: string | null;
  hash: string | null;
  bytes: number | null;
  correction: boolean;
};

const totalCache = new Map<string, string>();

async function readTotal(
  row: QuoteRow | undefined,
  workspace: string,
  quoteId: string,
  storage: () => StorageService,
) {
  if (
    !row?.title ||
    quoteIdFromTitle(row.title) !== quoteId ||
    !row.sourceKey ||
    !row.hash ||
    !row.bytes ||
    Number(row.bytes) > 8 * 1024 * 1024
  )
    return null;
  const cacheKey = [workspace, row.hash, row.kind ?? "original", quoteId].join(
    "/",
  );
  const cached = totalCache.get(cacheKey);
  if (cached) return cached;
  try {
    const { body } = await storage().getObject(row.sourceKey);
    if (createHash("sha256").update(body).digest("hex") !== row.hash)
      return null;
    const total = await readLabelledPdfQuote(
      body,
      quoteId,
      row.kind === "amendment",
    );
    if (total) {
      if (totalCache.size >= 128)
        totalCache.delete(totalCache.keys().next().value!);
      totalCache.set(cacheKey, total);
    }
    return total;
  } catch {
    // A private PDF may have expired, be image-only or use an unsupported layout.
    // Its agreement reference and position in the version history are still usable.
    return null;
  }
}

// Call only after the caller has resolved an authorized workspace, signer or
// addressed email. Prices are private presentation data, never public proof.
export async function readQuoteVersion(
  db: DbExecutor,
  envelopeId: string,
  storage: () => StorageService = createStorageService,
): Promise<QuoteVersion | null> {
  const envelope = await queryOne<{
    title: string;
    workspace: string | null;
    installed: boolean;
  }>(
    db,
    `SELECT title, workspace_id AS workspace,
       to_regclass('public.dual_contract_successors') IS NOT NULL AS installed
     FROM envelopes WHERE id=$1`,
    [envelopeId],
  );
  if (!envelope?.workspace || !envelope.installed) return null;
  const quoteId = quoteIdFromTitle(envelope.title);
  if (!quoteId) return null;
  // A single backward path gives a stable revision number even when a parent
  // has multiple children. The unique business reference distinguishes siblings.
  // UNION also terminates if imported history contains a cycle.
  const rows = await queryMany<QuoteRow>(
    db,
    `WITH RECURSIVE lineage(id) AS (
       SELECT $2::text UNION
       SELECT s.predecessor_id FROM dual_contract_successors s
       JOIN lineage l ON l.id=s.envelope_id WHERE s.workspace_id=$1
     )
     SELECT l.id, s.predecessor_id AS parent, split_part(s.pointer, ':', 1) AS kind,
            e.title, e.source_pdf_key AS "sourceKey", e.source_pdf_hash AS hash,
            e.source_pdf_size_bytes AS bytes, a.business_ref AS "businessRef",
            EXISTS (SELECT 1 FROM dual_tenant_withdrawals w WHERE w.workspace_id=$1
                    AND w.replacement_id=l.id) AS correction
     FROM lineage l
     LEFT JOIN envelopes e ON e.id=l.id AND e.workspace_id=$1
     LEFT JOIN dual_contract_successors s ON s.envelope_id=l.id AND s.workspace_id=$1
     LEFT JOIN dual_tenant_agreements a ON a.envelope_id=l.id AND a.workspace_id=$1`,
    [envelope.workspace, envelopeId],
  );
  const current = rows.find((row) => row.id === envelopeId);
  if (!current || !rows.some((row) => row.parent === null)) return null;
  const parent = current.parent
    ? rows.find((row) => row.id === current.parent)
    : undefined;
  let label = "Original";
  if (current.correction) label = "Corrected copy";
  else if (current.kind === "renewal")
    label = `Renewal · Version ${rows.length}`;
  else if (parent) label = `Revision ${rows.length}`;
  else if (/\b(?:revision|amendment|renewal|revised)\b/i.test(envelope.title))
    return null;
  const [total, previousTotal] = await Promise.all([
    readTotal(current, envelope.workspace, quoteId, storage),
    readTotal(parent, envelope.workspace, quoteId, storage),
  ]);
  return {
    quoteId,
    label,
    total,
    previousTotal,
    businessRef: current.businessRef,
  };
}
