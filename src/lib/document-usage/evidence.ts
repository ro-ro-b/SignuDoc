import { createHash } from "node:crypto";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { deskConfirmation } from "../agent-outcomes/desks.ts";
import type { DraftDelivery } from "../agent-outcomes/contracts.ts";
import { conflict, type OutcomeOwner } from "../agent-outcomes/records.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  includesPrintedQuoteReference,
  readQuoteSourcePages,
} from "../job-handoff/source.ts";
import { verifySignedDelivery } from "../private-agent-room/verify-delivery.ts";
import type { JobEvent } from "../private-agent-room/protocol.ts";
import type {
  AcceptedFile,
  Candidate,
  QuoteTerms,
  UsageCommand,
} from "./contracts.ts";

export const unavailable = () =>
  new TenantError(
    "not_found",
    "This document or request is unavailable in this workspace.",
    404,
  );
export const hash = (data: string | Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function decodeFile(file: UsageCommand["file"]) {
  const bytes = Buffer.from(file.contentBase64, "base64");
  if (
    bytes.toString("base64") !== file.contentBase64 ||
    bytes.toString("ascii", 0, 5) !== "%PDF-" ||
    hash(bytes) !== file.sha256
  )
    throw conflict("The uploaded PDF does not match its fingerprint.");
  return bytes;
}
export async function readPurchase(
  db: DbExecutor,
  owner: OutcomeOwner,
  id: string,
) {
  const row = await queryOne<{
    ordinal: number;
    deliverable: DraftDelivery;
    digest: string;
  }>(
    db,
    `select r.ordinal,r.deliverable,
    coalesce(r.receipt->'approvalDetails'->>'deliverableSha256',a.approval->>'deliverableSha256') as digest
    from agent_receiving_requests r join agent_receiving_desks d on d.id=r.desk_id
    join dual_workspaces w on w.id=d.workspace_id and w.organization_id=d.identity->>'organizationId'
      and lower(w.wallet_address)=lower(d.identity->>'address')
    left join agent_outcome_approvals a on a.id=r.approval_id and a.permission_id=r.permission_id
    where r.id=$1 and r.action='purchase_request' and w.id=$2 and w.organization_id=$3 and w.wallet_id=$4 and w.status='active'`,
    [id, owner.id, owner.organizationId, owner.walletId],
  );
  if (!row) throw unavailable();
  if (
    row.deliverable.action !== "purchase_request" ||
    hash(canonicalJson(row.deliverable)) !== row.digest
  )
    throw conflict("The approved purchase draft and its receipt differ.");
  return {
    id,
    number: deskConfirmation(id, row.ordinal, "purchase_request").number,
    draftSha256: row.digest,
    draft: row.deliverable.draft,
  };
}

type SignedRow = AcceptedFile & {
  contents: Buffer;
  proof: NonNullable<JobEvent["sellerProof"]>;
};
const accepted = `select j.job_id as "jobId",j.brief->>'title' title,f.filename,f.sha256,f.contents,e.seller_proof proof,
  f.delivery_id as "deliveryId",a.request_id as "acceptanceId",
  (select count(*) from private_agent_job_events x where x.job_id=j.job_id and x.kind='deliver' and x.actor='seller' and x.version<=e.version)::int as version
  from private_agent_jobs j join private_agent_job_files f on f.job_id=j.job_id and f.delivery_id=j.latest_delivery_id
  join private_agent_job_events e on e.job_id=j.job_id and e.request_id=f.delivery_id and e.kind='deliver' and e.actor='seller'
   and e.seller_proof->>'publicKey'=j.seller_key and e.seller_proof->>'expectedVersion'=(e.version-1)::text
   and e.body->>'sha256'=f.sha256 and e.body->>'filename'=f.filename and e.body->>'size'=octet_length(f.contents)::text
  join private_agent_job_events a on a.job_id=j.job_id and a.version=j.version and a.version>e.version
   and a.kind='accept_delivery' and a.actor='buyer' and a.body->>'deliveryId'=f.delivery_id::text and a.body->>'sha256'=f.sha256
   and a.body->>'organizationId'=$2 and a.body->>'ownerWalletId'=$3
  where j.workspace_id=$1 and j.status='accepted'`;
function authenticatedFile({ contents, proof, ...file }: SignedRow) {
  verifySignedDelivery(
    file.jobId,
    {
      ...proof,
      requestId: file.deliveryId,
      filename: file.filename,
      sha256: file.sha256,
    },
    contents,
  );
  return file;
}
export async function evidencePairs(
  db: DbExecutor,
  owner: OutcomeOwner,
  purchase: Awaited<ReturnType<typeof readPurchase>>,
) {
  const ids = [
    ...new Set(
      purchase.draft.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ??
        [],
    ),
  ];
  if (!ids.length) return [];
  const scope = [owner.id, owner.organizationId, owner.walletId];
  const [comparisons, reviews] = await Promise.all([
    queryMany<SignedRow>(
      db,
      accepted +
        ` and j.job_id=any($4::uuid[]) and lower(f.filename) like '%.pdf'`,
      [...scope, ids],
    ),
    // Legacy signed review deliveries cite the approved draft's exact digest in their text.
    queryMany<SignedRow>(
      db,
      accepted +
        ` and lower(f.filename)~'\\.(md|txt)$' and position(convert_to($4,'UTF8') in f.contents)>0`,
      [...scope, purchase.draftSha256],
    ),
  ]);
  const pairs: {
    candidate: Candidate;
    reviewText: string;
    comparisonBytes: Buffer;
  }[] = [];
  for (const row of comparisons) {
    if (!purchase.draft.includes(row.sha256)) continue;
    const comparison = authenticatedFile(row);
    for (const reviewRow of reviews) {
      const reviewText = reviewRow.contents.toString("utf8");
      if (
        ![purchase.number, comparison.jobId, comparison.sha256].every((value) =>
          reviewText.includes(value),
        )
      )
        continue;
      pairs.push({
        candidate: { comparison, review: authenticatedFile(reviewRow) },
        reviewText,
        comparisonBytes: row.contents,
      });
    }
  }
  return pairs;
}

export async function readablePages(bytes: Buffer) {
  try {
    const pages = await readQuoteSourcePages(bytes, null);
    if (pages?.length) return pages;
  } catch {
    /* Report one actionable error for malformed or unreadable PDFs. */
  }
  throw conflict(
    "Choose a readable PDF of up to 16 pages with selectable quote text.",
  );
}
function printedDate(
  text: string,
  iso: string,
  kind: "commitment" | "requirement",
) {
  const date = new Date(iso + "T00:00:00Z");
  const normalized = text.replace(/[,\s]+/g, " ").toLowerCase();
  const variants = [iso, date.toLocaleDateString("en-AU", { timeZone: "UTC" })];
  for (const month of ["long", "short"] as const) {
    variants.push(
      date.toLocaleDateString("en-AU", {
        day: "numeric",
        month,
        year: "numeric",
        timeZone: "UTC",
      }),
    );
  }
  // Check the date in its delivery phrase. An issue date or an order cutoff elsewhere
  // on the same page cannot substantiate the delivery commitment.
  const context =
    kind === "requirement"
      ? /(?:firm (?:latest )?delivery|delivery (?:requirement|deadline)|required (?:delivery|arrival)|must (?:arrive|be delivered))(?: date)?(?: is| of)?(?: (?:by|on))?[: .-]*$/i
      : /(?:guaranteed(?: delivery)?(?: date)?|deliver(?:y|ed)(?: (?:date|commitment|guarantee))?|arriv(?:al|es))(?: is)?(?: (?:now|guaranteed|confirmed|revised))?(?: (?:by|on|for|to))?[: .-]*$/i;
  return variants.some((value) => {
    const dates = normalized.matchAll(
      new RegExp("(?<![0-9])" + value.toLowerCase() + "(?![0-9])", "g"),
    );
    return Array.from(dates).some((match) => {
      const prefix = normalized
        .slice(Math.max(0, match.index - 100), match.index)
        .replace(
          /(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s*$/,
          "",
        );
      return context.test(prefix);
    });
  });
}
export function printedAmount(text: string, minor: number) {
  const value = (minor / 100).toFixed(2).replace(".", "\\.");
  const normalized = text.replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, "");
  return new RegExp(`(?:AU?\\$|\\$|AUD)\\s*${value}(?![\\d.])`, "i").test(
    normalized,
  );
}
// A budget, subtotal, discount or competing offer can contain the same number.
// Take the amount immediately following the delivered-total label. Conflicting
// totals require a clearer file even if one of the amounts matches the input.
export function deliveredPrice(
  text: string,
  reference: string,
  historic: boolean,
  requireReadableLabels = false,
) {
  const readable = text.replaceAll("*", "");
  const priceLabel =
    /\b(?:delivered (?:total|price|cost)|total delivered (?:price|cost)|(?:grand|order|quote) total)\b/;
  const price = new RegExp(
    priceLabel.source +
      /(?:\s+(?:is|remains))?\s*[:=–-]?\s*((?:AU?\$|AUD\s*)\s*(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\.[0-9]{2})(?![0-9])/
        .source,
    "gi",
  );
  const totals = [...readable.matchAll(price)];
  const unreadableLabel =
    requireReadableLabels &&
    [...readable.matchAll(new RegExp(`^${priceLabel.source}`, "gim"))].some(
      (label) => !totals.some((total) => total.index === label.index),
    );
  const amounts = new Set(
    totals.map((match) => Number(match[1].replace(/[^0-9]/g, ""))),
  );
  const [amountMinor] = amounts;
  if (
    unreadableLabel ||
    amounts.size !== 1 ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor > 99_999_999_999 ||
    totals.some((match) => !printedAmount(match[1], amountMinor))
  ) {
    throw conflict(
      historic
        ? "Use the unambiguous delivered total in the signed review."
        : "Print one clear delivered total in AUD with two decimal places in the revised PDF.",
    );
  }
  if (historic) {
    for (const match of totals) {
      const subject =
        readable
          .slice(0, match.index)
          .split(/\n|[.!?]\s+/)
          .at(-1)
          ?.trim() ?? "";
      if (
        /[\p{L}\p{N}]/u.test(subject) &&
        !includesPrintedQuoteReference([{ page: 1, text: subject }], reference)
      ) {
        throw conflict(
          "The signed review must identify a delivered total for the reviewed quote. A total attributed to another option cannot establish it.",
        );
      }
    }
  }
  const basisLines = totals.map((match) => {
    const end = match.index + match[0].length;
    return readable.slice(end, end + 180).split(/[.;\n]/, 1)[0];
  });
  // Also accept separately labelled basis statements. Item descriptions such
  // as 'unit price excluding GST' must not change the delivered total's basis.
  const basisStatement =
    /^(?:GST|freight)(?:\s+(?:and|&)\s+(?:GST|freight))?\s*(?::|[-–]|is|are)?\s*(?:not\s+)?(?:included|excluded)\s*\.?$/i;
  for (const line of readable.split(/[;\n]/)) {
    if (basisStatement.test(line.trim())) basisLines.push(line.trim());
  }
  const basis = { gst: new Set<boolean>(), freight: new Set<boolean>() };
  function record(item: string | undefined, included: boolean) {
    if (item) basis[item.toLowerCase() as keyof typeof basis].add(included);
  }
  for (const line of basisLines) {
    // The conjunction belongs to the same qualifier: 'including GST and freight'.
    for (const m of line.matchAll(
      /\b(not\s+)?(including|includes?|inclusive of|excluding|excludes?|exclusive of|without|plus)\s+(GST|freight)(?:\s*(?:and|&|,)\s*(GST|freight))?\b/gi,
    )) {
      const included = /^(?:incl)/i.test(m[2]) !== Boolean(m[1]);
      record(m[3], included);
      record(m[4], included);
    }
    for (const m of line.matchAll(
      /\b(GST|freight)(?:\s+(?:and|&)\s+(GST|freight))?\s*(?::|[-–]|is|are)?\s*(not\s+)?(included|excluded)\b/gi,
    )) {
      const included = (m[4].toLowerCase() === "included") !== Boolean(m[3]);
      record(m[1], included);
      record(m[2], included);
    }
  }
  // Earlier signed reviews can substantiate freight with a mandatory charge
  // explicitly added into the subtotal in the delivered-price paragraph.
  if (historic) {
    for (const paragraph of readable.split(/\n\s*\n/)) {
      if (
        totals.some((match) => paragraph.includes(match[0])) &&
        /\b(?:mandatory|required) (?:[\p{L}-]+ ){0,5}freight (?:adds|contributes) (?:AU?\$|AUD\s*)[0-9,.]+(?: [\p{L}-]+){0,5},? (?:giving|bringing|towards?|to|in) (?:a |the )?(?:subtotal|total)\b/iu.test(
          paragraph,
        )
      )
        basis.freight.add(true);
    }
  }
  if (basis.gst.size !== 1 || basis.freight.size !== 1) {
    throw conflict(
      "The delivered total must clearly state the selected GST and freight treatment. Check the included or excluded amounts in the signed review or revised quote.",
    );
  }
  return {
    amountMinor,
    currency: "AUD" as const,
    includesGst: basis.gst.has(true),
    includesFreight: basis.freight.has(true),
  };
}
export async function checkQuoteTerms(
  bytes: Buffer,
  reference: string,
  terms: QuoteTerms,
  acceptedReview?: string,
) {
  const pages = await readablePages(bytes);
  const text = pages.map((page) => page.text).join("\n");
  if (!includesPrintedQuoteReference(pages, reference))
    throw conflict("The PDF must identify this quote reference.");
  if (!printedDate(text, terms.deliveryDate, "commitment"))
    throw conflict("Use the delivery date printed in this quote PDF.");
  const price = deliveredPrice(
    acceptedReview ?? text,
    reference,
    acceptedReview !== undefined,
  );
  if (price.amountMinor !== terms.amountMinor)
    throw conflict(
      acceptedReview !== undefined
        ? "Use the unambiguous delivered total in the signed review."
        : "Print one clear delivered total in AUD with two decimal places in the revised PDF.",
    );
  if (
    price.includesGst !== terms.includesGst ||
    price.includesFreight !== terms.includesFreight
  )
    throw conflict(
      "The delivered total must clearly state the selected GST and freight treatment. Check the included or excluded amounts in the signed review or revised quote.",
    );
}
export async function checkOriginalEvidence(
  pair: Awaited<ReturnType<typeof evidencePairs>>[number],
  cmd: Extract<UsageCommand, { action: "link" }>,
  bytes: Buffer,
) {
  // A review may cite several suppliers. Match the exact quote citation and hash together.
  if (
    !pair.reviewText
      .split(/\r?\n/)
      .some(
        (line) =>
          line.includes(cmd.file.sha256) &&
          includesPrintedQuoteReference(
            [{ page: 1, text: line }],
            cmd.reference,
          ),
      )
  )
    throw conflict(
      "The original quote PDF and reference must match the same source citation in the signed review.",
    );
  const pages = await readablePages(pair.comparisonBytes);
  if (
    !includesPrintedQuoteReference(pages, cmd.reference) ||
    !printedDate(
      pages.map((p) => p.text).join(" "),
      cmd.requiredDeliveryDate,
      "requirement",
    )
  )
    throw conflict(
      "Check the quote reference and purchase delivery requirement against the accepted comparison.",
    );
  await checkQuoteTerms(bytes, cmd.reference, cmd.terms, pair.reviewText);
}
