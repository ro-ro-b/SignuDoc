import { createHash } from "node:crypto";

import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { calendarDateOf } from "../dual-contracts/due.ts";
import { proveSignedAgreement } from "../dual-contracts/proof.ts";
import {
  labelledQuoteTotal,
  quoteIdFromTitle,
} from "../dual-contracts/quote-version.ts";
import { SUCCESSOR_POINTER } from "../dual-contracts/successor-pointer.ts";
import { successorsInstalled } from "../dual-contracts/successors.ts";
import {
  hasTenantWorkTime,
  type TenantContext,
} from "../dual-tenant/context.ts";
import {
  readTenantEnvelope,
  requireTenantEnvelope,
} from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  isHistoricalQuotePair,
  replacesQuoteTotal,
} from "../dual-tenant/holder-version-status.ts";
import {
  isPublishedRegistration,
  PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
} from "../dual-tenant/publish.ts";
import { readOwnTenantAgreement } from "../dual-tenant/store.ts";
import type { StorageService } from "../services/storage.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  hasQuoteScope,
  includesPrintedQuoteReference,
  ownsQuoteSource,
  standardPrintedQuoteReference,
  readCommittedQuoteSource,
  type CommittedQuoteSource,
  type QuoteSourcePage,
} from "./source.ts";

const MAX_FAMILY_SIZE = 32;
const MAX_REVISIONS = 8;
const MAX_COMPETING_ENVELOPES = 48;
const COMPETING_ENVELOPE_PAGE = 16;
const SOURCE_READ_BATCH = 4;
const MAX_COMPARABLE_QUOTES = 8;
const MAX_CACHED_REFERENCE_CHECKS = 384;

// Matching an immutable source digest requires no retained private PDF text.
// Keep each cache entry within its authenticated workspace and quote reference.
const printedReferenceChecks = new Map<string, boolean>();

export type JobQuoteReceipt = {
  businessRef: string;
  organizationId: string;
  ownerAddress: string;
  objectId: string;
  templateId: string;
  actionId: string;
  sourceSha256: string;
  finalSha256: string;
  checkedAt: number;
  completionReleasedAt: number;
  signedPdfPath: string;
  holderReceiptPath: string | null;
  verificationPath: string;
};

type QuoteScopeVersion = {
  envelopeId: string;
  revision: string;
  businessRef: string;
  pages: QuoteSourcePage[];
  receipt: JobQuoteReceipt;
};

type EvidenceBase = {
  requestedEnvelopeId: string;
  rootEnvelopeId: string | null;
  currentEnvelopeId: string | null;
  reviewEnvelopeId: string | null;
  quoteId: string | null;
};

export type ApprovedJobQuoteEvidence = EvidenceBase & {
  status: "current_approved";
  rootEnvelopeId: string;
  currentEnvelopeId: string;
  quoteId: string;
  revision: string;
  total: string;
  scope: QuoteScopeVersion[];
  receipt: JobQuoteReceipt;
  approvalFingerprint: string;
};

export type JobQuoteEvidence =
  | ApprovedJobQuoteEvidence
  | (EvidenceBase & {
      status: "pending" | "superseded" | "branched" | "unavailable";
      reason: string;
    });

export type QuoteFamilyRow = {
  id: string;
  predecessorId: string | null;
  pointer: string | null;
  conflictingLink: boolean;
  receiptLink: boolean;
  withdrawn: boolean;
  everSigned: boolean;
  title: string | null;
  status: "completed" | "declined" | "draft" | "sent" | "voided" | null;
};

type FamilyPlan =
  | (EvidenceBase & {
      status: "candidate";
      chain: QuoteFamilyRow[];
      familyIds: string[];
      rootEnvelopeId: string;
      currentEnvelopeId: string;
      quoteId: string;
    })
  | Exclude<JobQuoteEvidence, ApprovedJobQuoteEvidence>;

export function planQuoteFamily(
  rows: QuoteFamilyRow[],
  requestedEnvelopeId: string,
): FamilyPlan {
  const root = rows.filter((row) => row.predecessorId === null);
  const quoteId = quoteIdFromTitle(root[0]?.title ?? "");
  const base = {
    requestedEnvelopeId,
    rootEnvelopeId: root.length === 1 ? root[0].id : null,
    currentEnvelopeId: null,
    reviewEnvelopeId: null,
    quoteId,
  };
  if (
    root.length !== 1 ||
    rows.length > MAX_FAMILY_SIZE ||
    rows.some(
      (row) => row.status === null || row.withdrawn || row.conflictingLink,
    ) ||
    !quoteId ||
    /^(?:revision|amendment|renewal|revised|corrected copy)\b/i.test(
      root[0].title ?? "",
    )
  ) {
    return {
      ...base,
      status: "unavailable",
      reason: "The complete quote history could not be established.",
    };
  }

  const terminatedSigned = rows.find(
    (row) =>
      row.everSigned && (row.status === "declined" || row.status === "voided"),
  );
  if (terminatedSigned) {
    return {
      ...base,
      reviewEnvelopeId: terminatedSigned.id,
      status: "unavailable",
      reason:
        "A signed version is closed. Review the quote history before using any version.",
    };
  }

  const live = rows.filter(
    (row) =>
      row === root[0] || (row.status !== "declined" && row.status !== "voided"),
  );
  const children = live.filter((row) => row.predecessorId !== null);
  const parents = children.map((row) => row.predecessorId);
  if (parents.length !== new Set(parents).size) {
    return {
      ...base,
      status: "branched",
      reason:
        "This quote has competing revisions. Review its version history before using it for a job.",
    };
  }

  const chain = [root[0]];
  for (
    let child = children.find((row) => row.predecessorId === chain.at(-1)?.id);
    child && chain.length <= MAX_REVISIONS;
    child = children.find((row) => row.predecessorId === chain.at(-1)?.id)
  ) {
    chain.push(child);
  }
  if (
    chain.length !== live.length ||
    chain.length > MAX_REVISIONS ||
    chain.some((row) => quoteIdFromTitle(row.title ?? "") !== quoteId) ||
    chain.slice(1).some((row) => !SUCCESSOR_POINTER.test(row.pointer ?? ""))
  ) {
    return {
      ...base,
      status: "unavailable",
      reason: "This quote has an unsupported or incomplete revision history.",
    };
  }

  const waiting = chain.find((row) => row.status !== "completed");
  if (waiting) {
    return {
      ...base,
      reviewEnvelopeId: waiting.id,
      status: "pending",
      reason:
        waiting.id === root[0].id
          ? "The quote needs completed signatures and a verified approval receipt."
          : "A newer revision needs completed signatures and a verified approval receipt.",
    };
  }
  const tip = chain.at(-1)!;
  return {
    ...base,
    rootEnvelopeId: root[0].id,
    currentEnvelopeId: tip.id,
    reviewEnvelopeId: tip.id,
    quoteId,
    status: "candidate",
    chain,
    familyIds: rows.map(({ id }) => id).sort(),
  };
}

// Reuse identical receipt and draft links in the board and approval gates.
export const JOB_QUOTE_LINK_CTES = `receipts AS MATERIALIZED (
           SELECT envelope_id, business_ref, object_id, registration, completion_released_at
           FROM dual_tenant_agreements WHERE workspace_id=$1
           UNION ALL
           SELECT envelope_id, business_ref, object_id, registration, completion_released_at
           FROM dual_tenant_archived_records WHERE workspace_id=$1
         ), receipt_pointers AS (
           SELECT envelope_id,
             CASE WHEN registration IS JSON THEN
               registration::jsonb #>> '{record,stages,0,snapshot,predecessor}'
             END AS pointer
           FROM receipts
         ), receipt_links AS (
           SELECT parent.envelope_id AS predecessor_id, child.envelope_id, child.pointer
           FROM receipt_pointers child JOIN receipts parent
             ON parent.business_ref=split_part(child.pointer, ':', 2)
            AND parent.object_id=split_part(child.pointer, ':', 3)
           WHERE child.envelope_id<>parent.envelope_id
         ), links AS MATERIALIZED (
           SELECT s.predecessor_id, s.envelope_id, s.pointer, false AS receipt_only
           FROM dual_contract_successors s WHERE s.workspace_id=$1
           UNION ALL
           SELECT r.predecessor_id, r.envelope_id, r.pointer, true
           FROM receipt_links r
           WHERE NOT EXISTS (
             SELECT 1 FROM dual_contract_successors s
             WHERE s.workspace_id=$1 AND s.envelope_id=r.envelope_id
               AND s.predecessor_id=r.predecessor_id AND s.pointer=r.pointer
           )
         )`;

// Match the same durable signing signals used before deletion cascades.
const JOB_QUOTE_HAS_SIGNED_SQL = "workspace_job_envelope_has_signed(e)";

/** Resolve only workspace-local successor relationships, including missing retained ancestors. */
export async function readJobQuoteFamily(
  db: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<FamilyPlan> {
  const rows = (await successorsInstalled(db))
    ? await queryMany<QuoteFamilyRow>(
        db,
        `WITH RECURSIVE ${JOB_QUOTE_LINK_CTES}, family(id) AS (
           SELECT $2::text
           UNION
           SELECT CASE WHEN l.envelope_id=f.id THEN l.predecessor_id ELSE l.envelope_id END
           FROM family f JOIN links l ON l.envelope_id=f.id OR l.predecessor_id=f.id
         )
         SELECT f.id, l.predecessor_id AS "predecessorId", l.pointer, e.title, e.status,
           COALESCE(l.receipt_only, false) AS "receiptLink",
           ${JOB_QUOTE_HAS_SIGNED_SQL} AS "everSigned",
           (SELECT count(*) FROM links other WHERE other.envelope_id=f.id)>1 AS "conflictingLink",
           EXISTS (
             SELECT 1 FROM dual_tenant_withdrawals w
             WHERE w.workspace_id=$1 AND w.envelope_id=f.id
               AND w.state IN ('intent', 'withdrawn')
           ) AS withdrawn
         FROM family f
         LEFT JOIN envelopes e ON e.workspace_id=$1 AND e.id=f.id
         LEFT JOIN links l ON l.envelope_id=f.id
         ORDER BY f.id, l.predecessor_id, l.pointer
         LIMIT $3`,
        [workspaceId, envelopeId, MAX_FAMILY_SIZE + 1],
      )
    : [];
  return planQuoteFamily(rows, envelopeId);
}

function stop(
  base: EvidenceBase,
  status: "pending" | "unavailable",
  reason: string,
): JobQuoteEvidence {
  const { requestedEnvelopeId, rootEnvelopeId, reviewEnvelopeId, quoteId } =
    base;
  return {
    requestedEnvelopeId,
    rootEnvelopeId,
    currentEnvelopeId: null,
    reviewEnvelopeId,
    quoteId,
    status,
    reason,
  };
}

function openingFields(registration: string): {
  sourceSha256?: string;
  predecessor?: string;
  holderOnly: boolean;
  correction?: string;
} {
  const { record } = JSON.parse(registration);
  return {
    sourceSha256: record?.stages?.[0]?.snapshot?.source_sha256,
    predecessor: record?.stages?.[0]?.snapshot?.predecessor,
    holderOnly: record?.record_schema === PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
    correction: record?.stages?.[0]?.snapshot?.correction,
  };
}

type CandidateFamily = Extract<FamilyPlan, { status: "candidate" }>;
type CompetingQuote = CommittedQuoteSource & {
  title: string;
  status: string;
  signedSha256: string | null;
  commitmentSourceSha256: string | null;
  completionReleasedAt: number | null;
  hasSuccessor: boolean;
};

async function readCompetingEnvelopes(
  db: DbExecutor,
  workspaceId: string,
  plan: CandidateFamily,
) {
  const candidates: CompetingQuote[] = [];
  let after: string | null = null;
  for (;;) {
    const page: CompetingQuote[] = await queryMany<CompetingQuote>(
      db,
      `WITH ${JOB_QUOTE_LINK_CTES}
       SELECT e.id, e.title, e.status, e.source_pdf_hash AS "sourcePdfHash",
         e.source_pdf_key AS "sourcePdfKey", e.source_pdf_size_bytes AS "sourcePdfSizeBytes",
         e.signed_pdf_sha256 AS "signedSha256", a.source_sha256 AS "commitmentSourceSha256",
         a.completion_released_at AS "completionReleasedAt",
         EXISTS (SELECT 1 FROM links l WHERE l.predecessor_id=e.id) AS "hasSuccessor"
       FROM envelopes e
       LEFT JOIN dual_tenant_agreements a ON a.workspace_id=$1 AND a.envelope_id=e.id
       WHERE e.workspace_id=$1 AND ($3::text IS NULL OR e.id>$3)
         AND NOT (e.id=ANY($2)) AND ${JOB_QUOTE_HAS_SIGNED_SQL}
       ORDER BY e.id LIMIT $4`,
      [workspaceId, plan.familyIds, after, COMPETING_ENVELOPE_PAGE],
    );
    candidates.push(...page);
    if (candidates.length > MAX_COMPETING_ENVELOPES) return null;
    if (page.length < COMPETING_ENVELOPE_PAGE) return candidates;
    after = page[page.length - 1].id;
  }
}

async function comparePrintedReference(
  storage: StorageService,
  workspaceId: string,
  reference: string,
  row: CompetingQuote,
  original: JobQuoteReceipt,
): Promise<"match" | "distinct" | "unknown"> {
  if (
    !ownsQuoteSource(workspaceId, row) ||
    (row.commitmentSourceSha256 &&
      row.commitmentSourceSha256 !== row.sourcePdfHash)
  )
    return "unknown";
  // The selected original already proved precisely these bytes. Re-read a
  // different signing history, without loading a second copy of those bytes.
  if (row.sourcePdfHash === original.sourceSha256) return "match";
  const key = createHash("sha256")
    .update(canonicalJson([workspaceId, reference, row.sourcePdfHash]))
    .digest("hex");
  let matched = printedReferenceChecks.get(key);
  if (matched === undefined) {
    const pages = await readCommittedQuoteSource(
      storage,
      workspaceId,
      row,
      null,
    );
    if (!pages) return "unknown";
    matched = includesPrintedQuoteReference(pages, reference);
    if (printedReferenceChecks.size >= MAX_CACHED_REFERENCE_CHECKS) {
      const first = printedReferenceChecks.keys().next().value;
      if (first !== undefined) printedReferenceChecks.delete(first);
    }
    printedReferenceChecks.set(key, matched);
  }
  // A declared match whose source doesn't confirm its name is still ambiguous.
  return matched
    ? "match"
    : quoteIdFromTitle(row.title) === reference
      ? "unknown"
      : "distinct";
}

async function hasUnclassifiedSignedErasure(
  db: DbExecutor,
  workspaceId: string,
) {
  return !!(await queryOne(
    db,
    "SELECT 1 FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1",
    [workspaceId],
  ));
}

async function unresolvableArchive(
  db: DbExecutor,
  workspaceId: string,
  plan: CandidateFamily,
) {
  return !!(await queryOne(
    db,
    `SELECT 1 FROM dual_tenant_archived_records
     WHERE workspace_id=$1 AND NOT (envelope_id=ANY($2))
       AND ($3::text IS NULL OR NOT job_quote_identity_recorded OR job_quote_reference_sha256=
         workspace_job_quote_reference_hash($1, $3))
     LIMIT 1`,
    [workspaceId, plan.familyIds, standardPrintedQuoteReference(plan.quoteId)],
  ));
}

async function reviewCompetingQuotes(
  context: TenantContext,
  db: DbExecutor,
  storage: StorageService,
  workspaceId: string,
  plan: CandidateFamily,
  original: QuoteScopeVersion,
  candidates: CompetingQuote[] | null,
) {
  const closed = (reason: string, reviewEnvelopeId: string | null = null) => ({
    ...stop(plan, "unavailable", reason),
    reviewEnvelopeId,
  });
  if (!candidates || (await unresolvableArchive(db, workspaceId, plan))) {
    return closed(
      "A retained or competing quote could not be ruled out. Review the quote history before continuing.",
    );
  }
  const matching: CompetingQuote[] = [];
  for (
    let offset = 0;
    offset < candidates.length;
    offset += SOURCE_READ_BATCH
  ) {
    if (!hasTenantWorkTime(context)) {
      return closed("The commercial quote check timed out. Recheck approval.");
    }
    const batch = candidates.slice(offset, offset + SOURCE_READ_BATCH);
    const classifications = await Promise.all(
      batch.map((row) =>
        comparePrintedReference(
          storage,
          workspaceId,
          plan.quoteId,
          row,
          original.receipt,
        ),
      ),
    );
    for (const [index, classification] of classifications.entries()) {
      const row = batch[index];
      if (classification === "unknown")
        return closed(
          "A signed agreement could not be checked for this quote reference. The current scope and price need review.",
          row.id,
        );
      if (classification === "match") matching.push(row);
    }
    if (matching.length > MAX_COMPARABLE_QUOTES)
      return closed(
        "More signed copies use this quote reference than can be checked safely. Review the quote history.",
      );
  }

  let identicalRoot: string | null = null;
  for (const row of matching) {
    if (!hasTenantWorkTime(context)) {
      return closed("The commercial quote check timed out. Recheck approval.");
    }
    const hold = () =>
      closed(
        "Another signed agreement uses this quote reference. The current scope and price need review.",
        row.id,
      );
    if (row.sourcePdfHash !== original.receipt.sourceSha256) return hold();
    const candidate = await readTenantEnvelope(db, workspaceId, row.id);
    const commitment = await readOwnTenantAgreement(db, workspaceId, row.id);
    if (
      !candidate ||
      !commitment ||
      commitment.sourceSha256 !== candidate.sourcePdfHash
    )
      return hold();

    // Exact source equality is anchored by the selected original's fresh Dual
    // proof and validated bytes. A separate signing event still needs proving.
    if (commitment.sourceSha256 === original.receipt.sourceSha256) {
      if (
        candidate.status !== "completed" ||
        !commitment.completionReleasedAt ||
        commitment.completionReleasedAt > context.now() ||
        commitment.organizationId !== original.receipt.organizationId ||
        commitment.ownerAddress.toLowerCase() !==
          original.receipt.ownerAddress.toLowerCase() ||
        !isPublishedRegistration(
          commitment.registration,
          commitment.businessRef,
        )
      )
        return hold();
      const proof = await proveSignedAgreement(context, storage, {
        agreement: commitment,
        envelopeId: candidate.id,
        signedPdfKey: candidate.signedPdfKey,
        workspaceId,
      });
      if (
        proof.outcome !== "pass" ||
        !proof.completion ||
        (candidate.signedPdfSha256 &&
          candidate.signedPdfSha256 !== proof.completion.finalSha256)
      )
        return hold();
      const committed = openingFields(commitment.registration!);
      if (
        committed.sourceSha256 !== original.receipt.sourceSha256 ||
        committed.predecessor !== undefined ||
        committed.correction !== undefined
      )
        return hold();

      // A redundant copy can never open a second operational job. Only a
      // single linked chain with verified terms can displace the duplicates.
      if (row.hasSuccessor) {
        const linked = await readJobQuoteFamily(db, workspaceId, row.id);
        if (linked.status !== "candidate" || linked.chain.length > 1)
          return closed(
            "This signed copy shares a quote reference and scope with another version. Open the linked quote to review current approval.",
            linked.reviewEnvelopeId ?? row.id,
          );
      }
      if (plan.chain.length === 1) identicalRoot ??= row.id;
      continue;
    }

    return hold();
  }
  return identicalRoot
    ? closed(
        "Another independently signed copy has the same quote reference and scope. Review which agreement has current approval.",
        identicalRoot,
      )
    : null;
}

/**
 * Fresh read only. Amount and page text are usable only after the exact
 * signed versions, their Dual history and the source bytes have proved.
 * Call only for a workspace the caller is already authorized to read.
 */
export async function readJobQuoteEvidence(
  context: TenantContext,
  workspaceId: string,
  envelopeId: string,
  db: DbExecutor = context.database,
): Promise<JobQuoteEvidence> {
  const requested = await requireTenantEnvelope(db, workspaceId, envelopeId);
  if (!quoteIdFromTitle(requested.title)) {
    throw new TenantError(
      "not_found",
      "This agreement is not a recognised quote.",
      404,
    );
  }
  const plan = await readJobQuoteFamily(db, workspaceId, envelopeId);
  if (plan.status !== "candidate") return plan;

  if (await hasUnclassifiedSignedErasure(db, workspaceId)) {
    return stop(
      plan,
      "unavailable",
      "Signed workspace records were erased. Current quote approval could not be established.",
    );
  }
  const candidates = await readCompetingEnvelopes(db, workspaceId, plan);
  const scope: QuoteScopeVersion[] = [];
  const today = calendarDateOf(context.now());
  const storage = context.storage();
  let total: string | null = null;
  for (const [i, row] of plan.chain.entries()) {
    if (!hasTenantWorkTime(context)) {
      return stop(
        plan,
        "unavailable",
        "The approval check timed out. Recheck approval.",
      );
    }
    const envelope = await readTenantEnvelope(db, workspaceId, row.id);
    if (!envelope)
      return stop(
        plan,
        "unavailable",
        "The quote history changed during the check. Recheck approval.",
      );
    const agreement = await readOwnTenantAgreement(db, workspaceId, row.id);
    if (
      !agreement ||
      !agreement.registration ||
      !agreement.completionReleasedAt ||
      agreement.completionReleasedAt > context.now() ||
      !agreement.objectId ||
      !agreement.templateId ||
      !isPublishedRegistration(agreement.registration, agreement.businessRef)
    ) {
      return stop(
        plan,
        "pending",
        "The approval receipt is not ready to verify.",
      );
    }
    const opening = openingFields(agreement.registration);
    const parent = scope.at(-1)?.receipt;
    const kind = row.pointer ? SUCCESSOR_POINTER.exec(row.pointer)?.[1] : null;
    const expectedPointer = parent
      ? [
          kind,
          parent.businessRef,
          parent.objectId,
          parent.actionId,
          parent.finalSha256,
        ].join(":")
      : undefined;
    if (
      envelope.status !== "completed" ||
      envelope.completedAt === null ||
      opening.correction !== undefined ||
      (parent &&
        (parent.organizationId !== agreement.organizationId ||
          parent.ownerAddress.toLowerCase() !==
            agreement.ownerAddress.toLowerCase() ||
          parent.completionReleasedAt > agreement.completionReleasedAt)) ||
      (row.pointer ?? undefined) !== expectedPointer ||
      opening.predecessor !== expectedPointer ||
      opening.sourceSha256 !== envelope.sourcePdfHash ||
      agreement.sourceSha256 !== envelope.sourcePdfHash
    ) {
      return stop(
        plan,
        "unavailable",
        "The quote source or predecessor differs from its approval receipt.",
      );
    }
    const proof = await proveSignedAgreement(context, storage, {
      agreement,
      envelopeId: row.id,
      signedPdfKey: envelope.signedPdfKey,
      workspaceId,
    });
    if (
      proof.outcome !== "pass" ||
      !proof.completion ||
      (envelope.signedPdfSha256 &&
        envelope.signedPdfSha256 !== proof.completion.finalSha256)
    ) {
      return stop(
        plan,
        proof.outcome === "behind" ? "pending" : "unavailable",
        proof.outcome === "fail"
          ? "The signed quote differs from the Dual approval receipt."
          : "The signed quote and Dual approval could not be confirmed. Recheck approval before using this quote.",
      );
    }
    const pages = await readCommittedQuoteSource(
      storage,
      workspaceId,
      envelope,
      i === 0 ? plan.quoteId : null,
    );
    if (!pages || (i === 0 && !hasQuoteScope(pages))) {
      return stop(
        plan,
        "unavailable",
        "The approved source PDF or its readable scope could not be confirmed.",
      );
    }

    const lines = pages[0].text.split("\n");
    if (
      parent &&
      (kind !== "amendment" ||
        (row.receiptLink &&
          (opening.holderOnly ||
            !isHistoricalQuotePair(
              {
                business_ref: parent.businessRef,
                final_sha256: parent.finalSha256,
              },
              proof.completion.finalSha256,
            ))) ||
        !replacesQuoteTotal(
          lines,
          {
            business_ref: parent.businessRef,
            final_sha256: parent.finalSha256,
          },
          proof.completion.finalSha256,
          today,
        ))
    ) {
      return stop(
        plan,
        "unavailable",
        "The amendment does not establish a current price-only change. Review the signed terms before continuing.",
      );
    }
    const revision = i === 0 ? "Original" : `Revision ${i + 1}`;
    const downloadPath = `/api/workspace/agreements/${encodeURIComponent(row.id)}/download`;
    const receipt: JobQuoteReceipt = {
      businessRef: agreement.businessRef,
      organizationId: agreement.organizationId,
      ownerAddress: agreement.ownerAddress,
      objectId: agreement.objectId,
      templateId: agreement.templateId,
      actionId: proof.completion.actionId,
      sourceSha256: envelope.sourcePdfHash,
      finalSha256: proof.completion.finalSha256,
      checkedAt: proof.checkedAt,
      completionReleasedAt: agreement.completionReleasedAt,
      signedPdfPath: `${downloadPath}?file=signed`,
      holderReceiptPath: opening.holderOnly
        ? `${downloadPath}?file=holder-receipt`
        : null,
      verificationPath: opening.holderOnly
        ? "/verify/tenant"
        : `/verify/tenant?ref=${encodeURIComponent(agreement.businessRef)}`,
    };
    scope.push({
      envelopeId: row.id,
      revision,
      businessRef: receipt.businessRef,
      pages,
      receipt,
    });
    if (row.id === plan.currentEnvelopeId) {
      total = labelledQuoteTotal(
        pages.flatMap(({ text }) => [...text.split("\n"), ""]),
        kind === "amendment",
        true,
      );
    }
  }

  if (!total || total.startsWith("$")) {
    return stop(
      plan,
      "unavailable",
      "The latest approved quote needs one clearly labelled total and currency.",
    );
  }
  const competing = await reviewCompetingQuotes(
    context,
    db,
    storage,
    workspaceId,
    plan,
    scope[0],
    candidates,
  );
  if (competing) return competing;
  // A link or competing signed root that arrived during the external reads
  // invalidates the GET. Mutations hold the shared workspace lock as well.
  if (
    canonicalJson(plan) !==
      canonicalJson(await readJobQuoteFamily(db, workspaceId, envelopeId)) ||
    canonicalJson(candidates) !==
      canonicalJson(await readCompetingEnvelopes(db, workspaceId, plan)) ||
    (await unresolvableArchive(db, workspaceId, plan)) ||
    (await hasUnclassifiedSignedErasure(db, workspaceId))
  ) {
    return stop(
      plan,
      "unavailable",
      "The quote history changed during the check. Recheck approval.",
    );
  }
  const {
    requestedEnvelopeId,
    rootEnvelopeId,
    currentEnvelopeId,
    reviewEnvelopeId,
    quoteId,
  } = plan;
  const base = {
    requestedEnvelopeId,
    rootEnvelopeId,
    currentEnvelopeId,
    reviewEnvelopeId,
    quoteId,
  };
  if (requestedEnvelopeId !== currentEnvelopeId) {
    return {
      ...base,
      status: "superseded",
      reason:
        "A newer quote revision has a verified approval. Open that revision to continue.",
    };
  }
  const latest = scope.at(-1)!;
  return {
    ...base,
    status: "current_approved",
    revision: latest.revision,
    total,
    scope,
    receipt: latest.receipt,
    approvalFingerprint: createHash("sha256")
      .update(
        canonicalJson(
          scope.map(({ envelopeId, receipt }) => ({
            envelopeId,
            businessRef: receipt.businessRef,
            organizationId: receipt.organizationId,
            ownerAddress: receipt.ownerAddress,
            objectId: receipt.objectId,
            templateId: receipt.templateId,
            actionId: receipt.actionId,
            sourceSha256: receipt.sourceSha256,
            finalSha256: receipt.finalSha256,
          })),
        ),
      )
      .digest("hex"),
  };
}
