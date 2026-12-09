import { createHash, timingSafeEqual } from "node:crypto";

import {
  checkAgainstDual,
  checkTenantFileSeal,
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
  recordProblems,
  receiptOrigin,
} from "../../../public/verify/tenant/record-check.js";
import { isPrivateRecord } from "../../../public/verify/tenant/private-receipt-check.js";
import { VERDICT } from "../../../public/verify/dual/lib/seal-check.js";
import { queryMany, type DbExecutor } from "../db/connection.ts";
import { calendarDateOf, dayNumberOf } from "../dual-contracts/due.ts";
import {
  isReplacementQuoteTotal,
  QUOTE_TOTAL_REPLACEMENT_HEADING,
  quoteTotalReplacementTerms,
} from "../dual-contracts/quote-amendment-terms.ts";
import {
  labelledQuoteTotal,
  quoteIdFromTitle,
  readPdfFirstPageLines,
} from "../dual-contracts/quote-version.ts";
import { SUCCESSOR_POINTER } from "../dual-contracts/successor-pointer.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { buildEnvelopeSignedPdfKey } from "../services/storage-keys.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import {
  archivedRecordsTableExists,
  PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
  TENANT_RECORD_SCHEMA,
  TENANT_V2_RECORD_SCHEMA,
} from "./publish.ts";
import { tenantTablesExist } from "./store.ts";

export type VersionLookup =
  { businessRef: string } | { objectId: string; receiptSha256: string };

type Status =
  | "quote_total_superseded"
  | "linked_amendment"
  | "linked_renewal"
  | "no_later_version_found"
  | "version_status_unavailable";

export type HolderVersionStatus = { status: Status; successor?: string };

type ReleasedAgreement = {
  envelope_id: string;
  workspace_id: string;
  organization_id: string;
  business_ref: string;
  object_id: string;
  template_id: string;
  registration: string;
  completion_released_at: number;
  signed_pdf_key: string | null;
};
type RecordForVersion = {
  record_schema: string;
  business_ref: string;
  object_id: string;
  organization_id: string;
  owner: string;
  template_id: string;
  final_sha256: string;
  stages: { action_id: string; snapshot: { predecessor?: string } }[];
};

const unavailable = { status: "version_status_unavailable" } as const;
const noLater = { status: "no_later_version_found" } as const;
const sha256 = (body: Uint8Array | string) =>
  createHash("sha256").update(body).digest("hex");

function recordOf(row: ReleasedAgreement): RecordForVersion | null {
  const record = JSON.parse(row.registration)?.record;
  if (
    ![
      TENANT_RECORD_SCHEMA,
      TENANT_V2_RECORD_SCHEMA,
      PRIVATE_AGREEMENT_RECEIPT_SCHEMA,
    ].includes(record?.record_schema) ||
    record.business_ref !== row.business_ref ||
    record.object_id !== row.object_id ||
    record.organization_id !== row.organization_id ||
    record.template_id !== row.template_id ||
    !receiptOrigin(record) ||
    recordProblems(record).length
  )
    return null;
  return record;
}

function scopeSql(archived: boolean) {
  return `
    SELECT a.envelope_id, a.workspace_id, a.organization_id, a.business_ref,
      a.object_id, a.template_id, a.registration, a.completion_released_at, e.signed_pdf_key
    FROM dual_tenant_agreements a
    JOIN envelopes e ON e.id=a.envelope_id AND e.workspace_id=a.workspace_id
    WHERE e.status='completed' AND a.completion_released_at IS NOT NULL AND a.registration IS NOT NULL
    ${
      archived
        ? `UNION ALL
      SELECT envelope_id, workspace_id, organization_id, business_ref,
        object_id, template_id, registration, completion_released_at, NULL AS signed_pdf_key
      FROM dual_tenant_archived_records`
        : ""
    }
  `;
}

function provesPossession(record: RecordForVersion, lookup: VersionLookup) {
  if ("businessRef" in lookup) return !isPrivateRecord(record);
  return (
    isPrivateRecord(record) &&
    /^[a-f0-9]{64}$/.test(lookup.receiptSha256) &&
    timingSafeEqual(
      Buffer.from(sha256(canonicalJson(record)), "hex"),
      Buffer.from(lookup.receiptSha256, "hex"),
    )
  );
}

const RELEASED_PREDECESSOR =
  "registration::jsonb #>> '{record,stages,0,snapshot,predecessor}'";
const COMPLETE_PDF_LIMIT = 8 * 1024 * 1024;
const PUBLIC_DUAL_LIMIT = 1024 * 1024;
type GetPublicJson = (url: URL) => Promise<{ status: number; json: unknown }>;

function publicDualReader(signal: AbortSignal): GetPublicJson {
  return async (url) => {
    const response = await fetch(url, {
      signal,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    const bytes = await readLimitedBody(response, PUBLIC_DUAL_LIMIT);
    if (!bytes) throw Error("Dual response is too large");
    return {
      status: response.status,
      json: JSON.parse(new TextDecoder().decode(bytes)),
    };
  };
}

// Older free-form terms qualify only for this exact released fictional pair.
const HISTORIC_QUOTE = {
  reference: "SDT-HT0Q8Y9WQ87P",
  original: "d249934b6af21edf6d426fe5b7d396350c30ecfe7ee7748c92c0980506c713f8",
  amendment: "aac73cba55cd8560c0089836032cf23717bf41191ef8983ae14fd101103f33f1",
};

export function isHistoricalQuotePair(
  parent: { business_ref: string; final_sha256: string },
  childFinalSha256: string,
) {
  return parent.business_ref === HISTORIC_QUOTE.reference &&
    parent.final_sha256 === HISTORIC_QUOTE.original &&
    childFinalSha256 === HISTORIC_QUOTE.amendment;
}

export function replacesQuoteTotal(
  lines: string[],
  parent: { business_ref: string; final_sha256: string },
  childFinalSha256: string,
  today: string,
) {
  const historic = isHistoricalQuotePair(parent, childFinalSha256);
  const heading = historic
    ? "Amendment terms"
    : QUOTE_TOTAL_REPLACEMENT_HEADING;
  const start = lines.indexOf(heading);
  const end = lines.indexOf("Signatures", start + 1);
  if (
    start === -1 ||
    end === -1 ||
    lines.lastIndexOf(heading) !== start ||
    (!historic && lines.includes("Amendment terms"))
  )
    return false;
  const header = lines.slice(0, start);
  const headerText = header.join(" ");
  const quoteId = quoteIdFromTitle(headerText);
  if (
    !quoteId ||
    !header.includes(parent.business_ref) ||
    !` ${headerText} `.includes(` Signed PDF SHA-256: ${parent.final_sha256} `)
  )
    return false;

  function date(label: string) {
    const i = lines.indexOf(label);
    return i === -1
      ? undefined
      : i < start && lines.lastIndexOf(label) === i
        ? lines[i + 1]
        : "";
  }
  const effective = date("Effective date");
  const ends = date("End date");
  if (
    !effective ||
    dayNumberOf(effective) === null ||
    effective > today ||
    (ends !== undefined && (dayNumberOf(ends) === null || ends < today))
  )
    return false;

  const terms = lines.slice(start + 1, end);
  if (historic) {
    return (
      labelledQuoteTotal(terms, true) !== null &&
      terms.includes(
        "Once signed, this amendment replaces the total in the original quote. All other terms continue.",
      )
    );
  }
  const total = /^Revised total: (.+)$/.exec(terms[1] ?? "")?.[1];
  if (!total || !isReplacementQuoteTotal(total) || terms.length !== 4)
    return false;
  return quoteTotalReplacementTerms(quoteId, total).every(
    (line, index) => line === terms[index],
  );
}

/** Status is issuer-scoped. A missing match cannot establish global currency. */
export async function readHolderVersionStatus(
  db: DbExecutor,
  lookup: VersionLookup,
  options: {
    network?: "mainnet" | "sandbox";
    now?: number;
    getPublicJson?: GetPublicJson;
    storage?: () => StorageService;
  } = {},
): Promise<HolderVersionStatus | null> {
  if (!(await tenantTablesExist(db))) return null;
  const archived = await archivedRecordsTableExists(db);
  const released = scopeSql(archived);
  const publicLookup = "businessRef" in lookup;
  const parentRows = await queryMany<ReleasedAgreement>(
    db,
    `SELECT * FROM (${released}) released WHERE ${publicLookup ? "business_ref" : "object_id"}=$1 LIMIT 2`,
    [publicLookup ? lookup.businessRef : lookup.objectId],
  );
  if (parentRows.length !== 1) return null;
  const parentRow = parentRows[0]!;
  const parent = recordOf(parentRow);
  if (!parent || !provesPossession(parent, lookup)) return null;
  const origin = receiptOrigin(parent);
  const network =
    options.network ??
    (process.env.DUAL_WORKSPACE_NETWORK === "mainnet" ? "mainnet" : "sandbox");
  if (
    origin !==
    (network === "sandbox" ? DUAL_SANDBOX_ORIGIN : DUAL_MAINNET_ORIGIN)
  )
    return unavailable;

  // Discover the backward pointer actually committed by the released
  // agreement, including agreements signed before the draft link was stored.
  // A ref/object near-match is still considered, then fails the exact proof.
  const candidates = await queryMany<ReleasedAgreement>(
    db,
    `SELECT * FROM (${released}) released
     WHERE workspace_id=$1 AND organization_id=$2
       AND (split_part(${RELEASED_PREDECESSOR}, ':', 2)=$3
         OR split_part(${RELEASED_PREDECESSOR}, ':', 3)=$4)
       AND (${publicLookup ? "COALESCE(registration::jsonb #>> '{record,record_schema}', '') <> $5" : "TRUE"})
     LIMIT 2`,
    [
      parentRow.workspace_id,
      parent.organization_id,
      parent.business_ref,
      parent.object_id,
      ...(publicLookup ? [PRIVATE_AGREEMENT_RECEIPT_SCHEMA] : []),
    ],
  );
  // An anonymous reader cannot distinguish an absent successor from one the
  // issuer released privately. Return the same result in both cases.
  if (candidates.length === 0) return publicLookup ? unavailable : noLater;
  if (candidates.length !== 1) return unavailable;
  const childRow = candidates[0]!;
  const child = recordOf(childRow);
  const pointer = SUCCESSOR_POINTER.exec(
    child?.stages[0]?.snapshot.predecessor ?? "",
  );
  if (
    !child ||
    !pointer ||
    (publicLookup && isPrivateRecord(child)) ||
    child.object_id === parent.object_id ||
    child.business_ref === parent.business_ref ||
    child.owner.toLowerCase() !== parent.owner.toLowerCase() ||
    receiptOrigin(child) !== origin ||
    childRow.completion_released_at < parentRow.completion_released_at ||
    pointer[2] !== parent.business_ref ||
    pointer[3] !== parent.object_id ||
    pointer[4] !== parent.stages.at(-1)?.action_id ||
    pointer[5] !== parent.final_sha256
  )
    return unavailable;

  const completionId = child.stages.at(-1)?.action_id;
  const parentCompletionId = parent.stages.at(-1)?.action_id;
  const completionTimes = new Map<string, number>();
  const getPublicJson =
    options.getPublicJson ?? publicDualReader(AbortSignal.timeout(20000));
  const getJson = async (href: string) => {
    const url = new URL(href);
    if (url.origin !== origin || !url.pathname.startsWith("/public/"))
      throw Error("Unexpected Dual address");
    const result = await getPublicJson(url);
    const id = url.searchParams.get("id");
    if (
      url.pathname === "/public/action-logs" &&
      id &&
      (id === completionId || id === parentCompletionId)
    ) {
      const payload = result.json;
      const lists = Array.isArray(payload)
        ? [payload]
        : payload && typeof payload === "object"
          ? Object.values(payload).filter(Array.isArray)
          : [];
      const action =
        lists.length === 1 && lists[0]?.length === 1 ? lists[0][0] : null;
      if (action?.id === id && typeof action.when_modified === "string")
        completionTimes.set(id, Date.parse(action.when_modified));
    }
    return result;
  };
  const proof = await checkAgainstDual({
    record: child,
    fileSha256: child.final_sha256,
    getJson,
  });
  if (proof.outcome !== "pass") return unavailable;
  if (isPrivateRecord(child)) {
    const attrs = await getJson(
      `${origin}/public/objects/${child.object_id}/attributes?limit=1`,
    );
    const data = attrs.json as { attributes?: unknown; next?: unknown } | null;
    if (
      attrs.status !== 200 ||
      !Array.isArray(data?.attributes) ||
      data.attributes.length ||
      data.next
    )
      return unavailable;
  }
  const publicLink =
    publicLookup && !isPrivateRecord(child)
      ? { successor: child.business_ref }
      : {};
  if (pointer[1] === "renewal")
    return { status: "linked_renewal", ...publicLink };

  const signedAmendment = {
    status: "linked_amendment",
    ...publicLink,
  } as const;
  const now = options.now ?? Date.now();
  const previousCompletedAt = completionTimes.get(parentCompletionId ?? "");
  const completedAt = completionTimes.get(completionId ?? "");
  if (
    previousCompletedAt === undefined ||
    !Number.isFinite(previousCompletedAt) ||
    completedAt === undefined ||
    !Number.isFinite(completedAt) ||
    completedAt < previousCompletedAt ||
    completedAt > now ||
    !childRow.signed_pdf_key ||
    childRow.signed_pdf_key !==
      buildEnvelopeSignedPdfKey({
        envelopeId: childRow.envelope_id,
        userId: workspaceOwnerRef(childRow.workspace_id),
      })
  )
    return signedAmendment;
  try {
    const storage = (options.storage ?? createStorageService)();
    const { stream } = await storage.getObjectStream(childRow.signed_pdf_key);
    const signed = await readLimitedBody({ body: stream }, COMPLETE_PDF_LIMIT);
    if (!signed || sha256(signed) !== child.final_sha256)
      return signedAmendment;
    const seal = await checkTenantFileSeal(child, signed, "issuer's record");
    if (String(seal?.verdict) !== VERDICT.VALID_PINNED) return signedAmendment;
    return replacesQuoteTotal(
      await readPdfFirstPageLines(signed),
      parent,
      child.final_sha256,
      calendarDateOf(now),
    )
      ? { status: "quote_total_superseded", ...publicLink }
      : signedAmendment;
  } catch {
    return signedAmendment;
  }
}
