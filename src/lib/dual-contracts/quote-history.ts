import { queryMany, type DbExecutor } from "../db/connection.ts";
import { isEnvelopeExpired } from "../envelope-deadline.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import type { TenantEnvelopeRow } from "../dual-tenant/draft.ts";
import { isPublishedRegistration } from "../dual-tenant/publish.ts";
import { buildEnvelopeSignedPdfKey } from "../services/storage-keys.ts";
import type { StorageService } from "../services/storage.ts";
import { quoteIdFromTitle, readQuoteVersion } from "./quote-version.ts";
import { successorsInstalled } from "./successors.ts";

type QuoteHistoryRow = {
  id: string;
  title: string;
  predecessorId: string | null;
  businessRef: string | null;
  status: TenantEnvelopeRow["status"];
  completedAt: number | null;
  expiresAt: number | null;
  signedPdfKey: string | null;
  released: boolean;
  registration: string | null;
};

export type WorkspaceQuoteVersion = {
  id: string;
  label: string;
  total: string | null;
  predecessorId: string | null;
  businessRef: string | null;
  status: QuoteHistoryRow["status"] | "expired";
  completedAt: number | null;
  signedPdfPath: string | null;
  verifyPath: string | null;
};

export type WorkspaceQuoteHistory = {
  quoteId: string;
  branched: boolean;
  latestSignedId: string | null;
  versions: WorkspaceQuoteVersion[];
};

/** A retained private receipt is available to holders, never by public ref. */
function holderOnlyRegistration(registration: string | null): boolean {
  try {
    const parsed: unknown = JSON.parse(registration ?? "");
    return (
      !!parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      !!(parsed as { record?: unknown }).record &&
      typeof (parsed as { record: unknown }).record === "object" &&
      (parsed as { record: { record_schema?: unknown } }).record.record_schema ===
        "signudoc-private-agreement-receipt-v1"
    );
  } catch {
    return false;
  }
}

/** Read the entire connected family, including siblings, from this workspace alone. */
export async function readWorkspaceQuoteHistory(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
  title: string,
  storage?: () => StorageService,
  now = Date.now(),
): Promise<WorkspaceQuoteHistory | null> {
  const quoteId = quoteIdFromTitle(title);
  if (!quoteId || !(await successorsInstalled(database))) return null;
  const rows = await queryMany<QuoteHistoryRow>(
    database,
    `WITH RECURSIVE family(id) AS (
       SELECT id FROM envelopes WHERE id=$2 AND workspace_id=$1
       UNION
       SELECT adjacent.id FROM family f
       JOIN dual_contract_successors link ON link.workspace_id=$1
         AND (link.envelope_id=f.id OR link.predecessor_id=f.id)
       JOIN envelopes adjacent ON adjacent.workspace_id=$1 AND adjacent.id=
         CASE WHEN link.envelope_id=f.id THEN link.predecessor_id ELSE link.envelope_id END
     )
     SELECT e.id, e.title, e.status, e.completed_at AS "completedAt", e.expires_at AS "expiresAt",
            e.signed_pdf_key AS "signedPdfKey", parent.id AS "predecessorId",
            a.business_ref AS "businessRef", a.registration,
            (a.completion_released_at IS NOT NULL AND a.object_id IS NOT NULL
             AND a.template_id IS NOT NULL) AS released
     FROM family f JOIN envelopes e ON e.id=f.id AND e.workspace_id=$1
     LEFT JOIN dual_contract_successors link ON link.envelope_id=e.id AND link.workspace_id=$1
     LEFT JOIN envelopes parent ON parent.id=link.predecessor_id AND parent.workspace_id=$1
     LEFT JOIN dual_tenant_agreements a ON a.envelope_id=e.id AND a.workspace_id=$1
     ORDER BY (link.envelope_id IS NOT NULL), e.created_at, e.id`,
    [workspaceId, envelopeId],
  );
  if (!rows.length) return null;

  async function version(row: QuoteHistoryRow): Promise<WorkspaceQuoteVersion> {
    const quote = await readQuoteVersion(database, row.id, storage);
    const ref = row.businessRef;
    const published =
      row.status === "completed" &&
      row.released &&
      ref !== null &&
      isPublishedRegistration(row.registration, ref);
    const holderOnly = holderOnlyRegistration(row.registration);
    const expectedKey = buildEnvelopeSignedPdfKey({
      envelopeId: row.id,
      userId: workspaceOwnerRef(workspaceId),
    });
    return {
      id: row.id,
      label:
        quote && quote.quoteId !== quoteId
          ? `${quote.quoteId} · ${quote.label}`
          : (quote?.label ?? row.title),
      total: quote?.total ?? null,
      predecessorId: row.predecessorId,
      businessRef: row.businessRef,
      completedAt: row.completedAt === null ? null : row.completedAt * 1000,
      status: isEnvelopeExpired(row, Math.floor(now / 1000))
        ? "expired"
        : row.status,
      signedPdfPath:
        published &&
        row.completedAt !== null &&
        row.signedPdfKey === expectedKey
          ? `/api/workspace/agreements/${encodeURIComponent(row.id)}/download?file=signed`
          : null,
      // A holder receipt uses the same verifier but has no public lookup
      // reference. Its opening remains with the sender/guest.
      verifyPath: published
        ? holderOnly
          ? "/verify/tenant"
          : `/verify/tenant?ref=${encodeURIComponent(ref)}`
        : null,
    };
  }

  // Reading a historical total can involve opening its private PDF.
  const versions: WorkspaceQuoteVersion[] = [];
  for (let start = 0; start < rows.length; start += 4) {
    versions.push(
      ...(await Promise.all(rows.slice(start, start + 4).map(version))),
    );
  }
  const parents = versions.flatMap((version) =>
    version.predecessorId ? [version.predecessorId] : [],
  );
  const branched = parents.length !== new Set(parents).size;
  const signed = versions.filter((version) => version.verifyPath);
  const signedParents = new Set(signed.map((version) => version.predecessorId));
  const signedTips = signed.filter((version) => !signedParents.has(version.id));
  const latestSignedId =
    !branched && signed.length > 1 && signedTips.length === 1
      ? signedTips[0].id
      : null;
  return { quoteId, branched, latestSignedId, versions };
}
