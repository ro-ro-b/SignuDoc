import { randomUUID } from "node:crypto";
import {
  conflict,
  lockActiveOwner,
  type OutcomeOwner,
} from "../agent-outcomes/records.ts";
import {
  queryMany,
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import type {
  BuyerDocument,
  Candidate,
  DocumentUse,
  SupplierDocument,
  UsageCommand,
} from "./contracts.ts";
import {
  checkOriginalEvidence,
  checkQuoteTerms,
  decodeFile,
  evidencePairs,
  hash,
  printedAmount,
  readPurchase,
  unavailable,
} from "./evidence.ts";

const parties = `from agent_quote_sources s
  join dual_workspaces b on b.id=s.buyer_id and b.organization_id=s.buyer_org and b.wallet_id=s.buyer_wallet and b.status='active'
  join dual_workspaces p on p.id=s.supplier_id and p.organization_id=s.supplier_org and p.wallet_id=s.supplier_wallet and p.status='active'`;
const buyer = `b.id=$1 and b.organization_id=$2 and b.wallet_id=$3`;
const supplier = `p.id=$1 and p.organization_id=$2 and p.wallet_id=$3`;
const scope = (w: OutcomeOwner) => [w.id, w.organizationId, w.walletId];
const versions = `(select json_agg(json_build_object('version',v.version,'filename',v.filename,'sha256',v.sha256,
  'byteLength',octet_length(v.contents),'terms',v.terms,'createdAt',v.created_at) order by v.version)
  from agent_quote_source_versions v where v.source_id=s.id)`;
const sourceFields = `s.id,s.reference,b.organization_name as "buyerName",p.organization_name as "supplierName",${versions} as versions`;
export function supplierDocuments(
  db: DbExecutor,
  owner: OutcomeOwner,
  documentId: string | null = null,
) {
  return queryMany<SupplierDocument>(
    db,
    `select ${sourceFields} ${parties} where ${supplier} and ($4::uuid is null or s.id=$4) order by s.reference,s.id`,
    [...scope(owner), documentId],
  );
}
async function purchaseDocuments(
  db: DbExecutor,
  owner: OutcomeOwner,
  purchase: Awaited<ReturnType<typeof readPurchase>>,
  quoteReference: string | null = null,
) {
  const rows = await queryMany<
    SupplierDocument & Candidate & { requiredDeliveryDate: string }
  >(
    db,
    `select ${sourceFields},u.comparison,u.review,u.required_delivery_date::text as "requiredDeliveryDate"
    ${parties} join agent_quote_source_uses u on u.source_id=s.id where ${buyer} and u.request_id=$4 and u.draft_sha256=$5
      and ($6::text is null or lower(s.reference)=lower($6)) order by s.reference,s.id`,
    [...scope(owner), purchase.id, purchase.draftSha256, quoteReference],
  );
  const request = {
    id: purchase.id,
    number: purchase.number,
    draftSha256: purchase.draftSha256,
  };
  return rows.map((r): BuyerDocument => ({
    ...r,
    request,
    reviewedVersion: 1,
  }));
}
export async function buyerOverview(
  db: DbExecutor,
  owner: OutcomeOwner,
  requestId: string,
) {
  const purchase = await readPurchase(db, owner, requestId);
  return verifiedBuyerOverview(db, owner, purchase);
}

async function verifiedBuyerOverview(
  db: DbExecutor,
  owner: OutcomeOwner,
  purchase: Awaited<ReturnType<typeof readPurchase>>,
  quoteReference: string | null = null,
) {
  const [documents, pairs] = await Promise.all([
    purchaseDocuments(db, owner, purchase, quoteReference),
    evidencePairs(db, owner, purchase),
  ]);
  const candidates = pairs.map((pair) => pair.candidate);
  for (const { comparison, review } of documents) {
    if (
      !candidates.some(
        (candidate) =>
          canonicalJson(candidate) === canonicalJson({ comparison, review }),
      )
    ) {
      throw conflict(
        "The accepted files pinned to this purchase could not be verified. Reopen the original comparison and review.",
      );
    }
  }
  return { documents, candidates };
}

export async function buyerPurchaseByReference(
  db: DbExecutor,
  owner: OutcomeOwner,
  reference: string,
) {
  const noMatch = () =>
    new TenantError(
      "not_found",
      "No purchase request or linked supplier quote matches that reference in this workspace.",
      404,
    );
  const normalized = reference.trim();
  if (!normalized || normalized.length > 80) throw noMatch();
  const purchaseNumber = /^PUR-(\d{1,19})$/i.exec(normalized);
  const ordinal = purchaseNumber ? BigInt(purchaseNumber[1]) : null;
  if (
    ordinal !== null &&
    (ordinal < BigInt(1) || ordinal > BigInt("9223372036854775807"))
  )
    throw noMatch();

  const matches = await queryMany<{ id: string }>(
    db,
    `select r.id from agent_receiving_requests r
    join agent_receiving_desks d on d.id=r.desk_id
    join dual_workspaces w on w.id=d.workspace_id and w.organization_id=d.identity->>'organizationId'
      and lower(w.wallet_address)=lower(d.identity->>'address') and w.status='active'
    left join agent_outcome_approvals a on a.id=r.approval_id and a.permission_id=r.permission_id
    where r.action='purchase_request' and w.id=$1 and w.organization_id=$2 and w.wallet_id=$3
      and (($4::bigint is not null and r.ordinal=$4) or ($4::bigint is null and exists (
        select 1 ${parties} join agent_quote_source_uses u on u.source_id=s.id
        where ${buyer} and u.request_id=r.id and lower(s.reference)=lower($5)
          and u.draft_sha256=coalesce(r.receipt->'approvalDetails'->>'deliverableSha256',a.approval->>'deliverableSha256')
      ))) limit 2`,
    [...scope(owner), ordinal?.toString() ?? null, normalized],
  );
  if (matches.length > 1)
    throw conflict(
      "More than one purchase request uses that quote reference in this workspace. Enter the purchase request number.",
    );
  if (!matches.length) throw noMatch();
  const purchase = await readPurchase(db, owner, matches[0].id);
  const { documents } = await verifiedBuyerOverview(
    db,
    owner,
    purchase,
    purchaseNumber ? null : normalized,
  );
  if (!purchaseNumber && documents.length > 1)
    throw conflict(
      "More than one linked quote uses that reference on this purchase request. Open the receiving desk to choose by supplier.",
    );
  if (!purchaseNumber && !documents.length) throw noMatch();
  return { id: purchase.id, number: purchase.number, documents };
}
export async function documentUses(
  db: DbExecutor,
  owner: OutcomeOwner,
  sha256: string,
) {
  // Revisions offered after the review have no downstream use until actually applied.
  return queryMany<DocumentUse>(
    db,
    `select u.request_id as "requestId",'PUR-'||lpad(r.ordinal::text,greatest(5,length(r.ordinal::text)),'0') as number,
   s.reference,use.kind,use.version ${parties} join agent_quote_source_uses u on u.source_id=s.id
   join agent_receiving_requests r on r.id=u.request_id join agent_receiving_desks d on d.id=r.desk_id and d.workspace_id=b.id
   cross join lateral (values ('quote',u.reviewed_version,s.original_sha256),('comparison',(u.comparison->>'version')::int,u.comparison->>'sha256'),
     ('review',(u.review->>'version')::int,u.review->>'sha256')) as use(kind,version,sha256)
   where ${buyer} and use.sha256=$4 order by r.ordinal,s.reference,use.kind`,
    [...scope(owner), sha256],
  );
}
export async function readQuoteFile(
  db: DbExecutor,
  owner: OutcomeOwner,
  documentId: string,
  version: number,
) {
  const f = await queryOne<{
    filename: string;
    sha256: string;
    contents: Buffer;
  }>(
    db,
    `select v.filename,v.sha256,v.contents ${parties}
    join agent_quote_source_versions v on v.source_id=s.id where ((${buyer}) or (${supplier})) and s.id=$4 and v.version=$5`,
    [...scope(owner), documentId, version],
  );
  if (!f) throw unavailable();
  if (hash(f.contents) !== f.sha256)
    throw conflict("The retained quote differs from its fingerprint.");
  return f;
}

export async function linkOriginal(
  pool: DbPool,
  owner: OutcomeOwner,
  cmd: Extract<UsageCommand, { action: "link" }>,
) {
  const bytes = decodeFile(cmd.file);
  return withTransaction(async (db) => {
    await lockActiveOwner(db, owner);
    const purchase = await readPurchase(db, owner, cmd.requestId);
    const pair = (await evidencePairs(db, owner, purchase)).find(
      ({ candidate }) =>
        candidate.comparison.jobId === cmd.comparisonJobId &&
        candidate.review.jobId === cmd.reviewJobId,
    );
    if (!pair)
      throw conflict(
        "The accepted comparison and signed review must cite this exact purchase draft.",
      );
    // The existing outcome engine prints the normalized spending-limit fact as "Cost".
    // Only the approved option's cost backs the purchase amount.
    const costLines = purchase.draft
      .split(/\r?\n/)
      .filter((line) => /^- cost:/i.test(line));
    if (
      !purchase.draft.includes(cmd.reference) ||
      !costLines.some((line) => printedAmount(line, cmd.terms.amountMinor))
    )
      throw conflict(
        "Use the quoted reference and approved delivered cost from the purchase request.",
      );
    await checkOriginalEvidence(pair, cmd, bytes);
    const party = await queryOne<{ id: string; org: string; wallet: string }>(
      db,
      `select id,organization_id as org,wallet_id as wallet from dual_workspaces
      where id=$1 and status='active' and id<>$2 and organization_id<>$3 and wallet_id<>$4 for share`,
      [cmd.supplierWorkspaceId, ...scope(owner)],
    );
    if (!party) throw conflict("Choose a separate active supplier workspace.");
    const existing = await queryOne<{
      id: string;
      supplier_id: string;
      reference: string;
    }>(
      db,
      "select id,supplier_id,reference from agent_quote_sources where buyer_id=$1 and original_sha256=$2",
      [owner.id, cmd.file.sha256],
    );
    const id = existing?.id ?? randomUUID();
    if (existing) {
      const [original] = await queryMany<{ terms: unknown; filename: string }>(
        db,
        "select terms,filename from agent_quote_source_versions where source_id=$1 and version=1",
        [id],
      );
      if (
        existing.supplier_id !== party.id ||
        existing.reference !== cmd.reference ||
        original?.filename !== cmd.file.filename ||
        canonicalJson(original.terms) !== canonicalJson(cmd.terms)
      )
        throw conflict(
          "This original PDF already has a different supplier, reference or terms.",
        );
    } else {
      await db.query(
        `insert into agent_quote_sources(id,buyer_id,buyer_org,buyer_wallet,supplier_id,supplier_org,supplier_wallet,reference,original_sha256)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          ...scope(owner),
          party.id,
          party.org,
          party.wallet,
          cmd.reference,
          cmd.file.sha256,
        ],
      );
      await db.query(
        `insert into agent_quote_source_versions(source_id,version,filename,sha256,contents,terms) values($1,1,$2,$3,$4,$5)`,
        [id, cmd.file.filename, cmd.file.sha256, bytes, cmd.terms],
      );
    }
    await db.query(
      `insert into agent_quote_source_uses(source_id,request_id,draft_sha256,required_delivery_date,comparison,review)
      values($1,$2,$3,$4,$5,$6) on conflict(source_id,request_id) do nothing`,
      [
        id,
        purchase.id,
        purchase.draftSha256,
        cmd.requiredDeliveryDate,
        pair.candidate.comparison,
        pair.candidate.review,
      ],
    );
    const doc = (await purchaseDocuments(db, owner, purchase)).find(
      (d) => d.id === id,
    );
    if (
      !doc ||
      canonicalJson(doc.comparison) !==
        canonicalJson(pair.candidate.comparison) ||
      canonicalJson(doc.review) !== canonicalJson(pair.candidate.review) ||
      doc.requiredDeliveryDate !== cmd.requiredDeliveryDate
    )
      throw conflict(
        "The purchase already identifies a different review or delivery requirement.",
      );
    return doc;
  }, pool);
}
export async function addRevision(
  pool: DbPool,
  owner: OutcomeOwner,
  cmd: Extract<UsageCommand, { action: "revise" }>,
) {
  const bytes = decodeFile(cmd.file);
  return withTransaction(async (db) => {
    const s = await queryOne<{ reference: string }>(
      db,
      `select s.reference ${parties} where ${supplier} and s.id=$4 for update of s`,
      [...scope(owner), cmd.documentId],
    );
    if (!s) throw unavailable();
    const replay = await queryOne<{
      version: number;
      sha256: string;
      filename: string;
      terms: unknown;
    }>(
      db,
      "select version,sha256,filename,terms from agent_quote_source_versions where source_id=$1 and operation_id=$2",
      [cmd.documentId, cmd.operationId],
    );
    if (replay) {
      if (
        replay.version !== cmd.expectedVersion + 1 ||
        replay.sha256 !== cmd.file.sha256 ||
        replay.filename !== cmd.file.filename ||
        canonicalJson(replay.terms) !== canonicalJson(cmd.terms)
      )
        throw conflict(
          "This revision operation was already used for different inputs.",
        );
    } else {
      const state = await queryOne<{ last: number; duplicate: boolean }>(
        db,
        `select max(version) as last,bool_or(sha256=$2) as duplicate from agent_quote_source_versions where source_id=$1`,
        [cmd.documentId, cmd.file.sha256],
      );
      if (state?.last !== cmd.expectedVersion)
        throw conflict(
          "A newer quote version exists. Reopen the quote before submitting.",
        );
      if (state.duplicate)
        throw conflict(
          "These PDF bytes already belong to a saved quote version.",
        );
      await checkQuoteTerms(bytes, s.reference, cmd.terms);
      await db.query(
        `insert into agent_quote_source_versions(source_id,version,operation_id,filename,sha256,contents,terms)
        values($1,$2,$3,$4,$5,$6,$7)`,
        [
          cmd.documentId,
          cmd.expectedVersion + 1,
          cmd.operationId,
          cmd.file.filename,
          cmd.file.sha256,
          bytes,
          cmd.terms,
        ],
      );
    }
    return (await supplierDocuments(db, owner, cmd.documentId))[0];
  }, pool);
}
