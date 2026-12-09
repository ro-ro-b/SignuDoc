import { successorsInstalled } from "./successors.ts";
import { readWorkspaceQuoteHistory, type WorkspaceQuoteHistory } from "./quote-history.ts";
import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import type { StorageService } from "../services/storage.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { listTenantParties } from "../dual-tenant/draft.ts";
import { isPublishedRegistration } from "../dual-tenant/publish.ts";
import { isPlainObject } from "../dual-tenant/snapshot.ts";
import { tenantTablesExist } from "../dual-tenant/store.ts";
import {
  isConfirmedItemWrite,
  listItemRows,
  listItemWrites,
  proveItemChain,
  requireRegisterAgreement,
  type ItemProof,
  type ItemReceipt,
  type ItemRow,
  type ItemWriteRow,
} from "./items.ts";
import {
  proveSignedAgreement,
  rememberProof,
  type AgreementProof,
  type ProofCheck,
  type ProofOutcome,
} from "./proof.ts";
import {
  containsPattern,
  MAX_ITEMS_PER_AGREEMENT,
  registerSearchOf,
  type ItemKind,
  type ItemStatus,
  type ItemTransition,
} from "./protocol.ts";

// What the register's pages show: the workspace's signed agreements whose
// records are published, their obligations and renewals, and each one's last
// proof. Reads are scoped to the workspace that owns them. Quote history also
// reads the workspace's private PDFs. Only proveContract reads Dual.
// Titles and due dates are private and never leave the workspace's pages.

/** Agreements listed at most; one more is read to say there are more. */
export const REGISTER_LIMIT = 100;
/** Open items listed in the due view at most. */
export const DUE_LIMIT = 100;

export type ProofSummary = { checkedAt: number; outcome: ProofOutcome } | null;

export type ContractListEntry = {
  businessRef: string;
  /** Milliseconds. */
  completedAt: number | null;
  envelopeId: string;
  items: { closed: number; nextDueOn: string | null; open: number; pending: number };
  /** The last proof, as kept for this list. Never an authorization. */
  proof: ProofSummary;
  title: string;
};

export type DueEntry = {
  agreementTitle: string;
  businessRef: string;
  dueOn: string;
  envelopeId: string;
  id: string;
  kind: ItemKind;
  /** A change (or its opening) is still being confirmed on Dual. */
  pending: boolean;
  title: string;
};

export type ContractRegister = {
  agreements: ContractListEntry[];
  due: DueEntry[];
  search: { reference: string | null; title: string | null };
  /** More agreements match than are listed. */
  truncated: boolean;
};

const toMs = (seconds: number | string | null): number | null =>
  seconds === null ? null : Number(seconds) * 1000;

type RegisterRow = {
  businessRef: string;
  closed: number;
  completedAt: number | string | null;
  envelopeId: string;
  nextDueOn: string | null;
  open: number;
  pending: number;
  proofCheckedAt: number | string | null;
  proofOutcome: ProofOutcome | null;
  registration: string | null;
  title: string;
};

async function registerTablesExist(database: DbExecutor): Promise<boolean> {
  if (!(await tenantTablesExist(database))) {
    return false;
  }

  const result = await queryOne<{ present: boolean }>(
    database,
    `SELECT to_regclass('public.dual_contract_items') IS NOT NULL AS present`,
  );

  return result?.present === true;
}

/**
 * The register: signed agreements with published records, newest first,
 * searched by title words or an exact reference; and every open item of the
 * workspace by due date.
 */
export async function readContractRegister(
  database: DbExecutor,
  workspaceId: string,
  query: unknown,
): Promise<ContractRegister> {
  const search = registerSearchOf(query);

  if (!(await registerTablesExist(database))) {
    return { agreements: [], due: [], search, truncated: false };
  }

  const rows = await queryMany<RegisterRow>(
    database,
    `
      SELECT e.id AS "envelopeId", e.title, e.completed_at AS "completedAt",
             a.business_ref AS "businessRef", a.registration,
             p.outcome AS "proofOutcome", p.checked_at AS "proofCheckedAt",
             s.open, s.closed, s.pending, s.next_due AS "nextDueOn"
      FROM envelopes e
      JOIN dual_tenant_agreements a
        ON a.envelope_id = e.id AND a.workspace_id = e.workspace_id
      LEFT JOIN dual_contract_proofs p
        ON p.envelope_id = e.id AND p.workspace_id = e.workspace_id
      CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE i.status = 'open')::int AS open,
               count(*) FILTER (WHERE i.status = 'closed')::int AS closed,
               count(*) FILTER (WHERE i.pending_revision IS NOT NULL)::int AS pending,
               min(i.due_on) FILTER (WHERE i.status = 'open') AS next_due
        FROM dual_contract_items i
        WHERE i.envelope_id = e.id AND i.workspace_id = e.workspace_id
      ) s
      WHERE e.workspace_id = $1
        AND e.status = 'completed'
        AND a.completion_released_at IS NOT NULL
        AND a.registration IS NOT NULL
        AND a.object_id IS NOT NULL
        AND a.template_id IS NOT NULL
        AND (
          ($2::text IS NULL AND $3::text IS NULL)
          OR e.title ILIKE $2::text ESCAPE '\\'
          OR a.business_ref = $3::text
        )
      ORDER BY e.completed_at DESC NULLS LAST, e.id ASC
      LIMIT $4
    `,
    [
      workspaceId,
      search.title ? containsPattern(search.title) : null,
      search.reference,
      REGISTER_LIMIT + 1,
    ],
  );
  const due = await queryMany<DueEntry>(
    database,
    `
      SELECT i.id, i.envelope_id AS "envelopeId", e.title AS "agreementTitle",
             i.business_ref AS "businessRef", i.kind,
             COALESCE(i.title, w.title) AS title,
             COALESCE(i.due_on, w.due_on) AS "dueOn",
             (i.pending_revision IS NOT NULL) AS pending
      FROM dual_contract_items i
      JOIN envelopes e
        ON e.id = i.envelope_id AND e.workspace_id = i.workspace_id
       AND e.status = 'completed'
      LEFT JOIN dual_contract_item_writes w
        ON w.item_id = i.id AND w.revision = i.pending_revision
       AND w.state IN ('intent', 'pending')
      WHERE i.workspace_id = $1
        AND (
          i.status = 'open'
          OR (i.revision = 0 AND i.pending_revision IS NOT NULL AND w.status = 'open')
        )
      ORDER BY COALESCE(i.due_on, w.due_on) ASC, i.id ASC
      LIMIT $2
    `,
    [workspaceId, DUE_LIMIT],
  );

  const agreements = rows
    .slice(0, REGISTER_LIMIT)
    .filter((row) => isPublishedRegistration(row.registration, row.businessRef))
    .map(
      (row): ContractListEntry => ({
        businessRef: row.businessRef,
        completedAt: toMs(row.completedAt),
        envelopeId: row.envelopeId,
        items: {
          closed: Number(row.closed),
          nextDueOn: row.nextDueOn,
          open: Number(row.open),
          pending: Number(row.pending),
        },
        proof:
          row.proofOutcome && row.proofCheckedAt !== null
            ? { checkedAt: Number(row.proofCheckedAt), outcome: row.proofOutcome }
            : null,
        title: row.title,
      }),
    );

  return {
    agreements,
    due: due.filter((entry) => entry.title && entry.dueOn),
    search,
    truncated: rows.length > REGISTER_LIMIT,
  };
}

// ---------------------------------------------------------------- one agreement

export type ContractItemView = {
  /** The latest confirmed revision's action on Dual. */
  actionId: string | null;
  createdAt: number;
  dueOn: string | null;
  /** Every confirmed revision, oldest first. */
  history: Array<{
    actionId: string;
    at: number;
    dueOn: string;
    revision: number;
    status: ItemStatus;
    transition: ItemTransition;
  }>;
  id: string;
  kind: ItemKind;
  objectId: string | null;
  /** A change (or the opening) committed and not confirmed on Dual yet. */
  pending: null | {
    at: number;
    dueOn: string;
    problem: string | null;
    revision: number;
    status: ItemStatus;
    title: string;
    transition: ItemTransition;
  };
  /** 0 until the opening is confirmed on Dual. */
  revision: number;
  status: ItemStatus | null;
  templateId: string | null;
  title: string | null;
};

export type ContractView = {
  quoteHistory?: WorkspaceQuoteHistory;
  versions: Array<{
    id: string;
    kind: string;
    direction: "predecessor" | "successor";
    status: string;
  }>;
  successorRecipients?: Array<{ name: string; email: string }>;
  agreement: {
    businessRef: string;
    completedAt: number | null;
    /** From the published record: the action that completed the agreement. */
    completionActionId: string | null;
    envelopeId: string;
    filename: string;
    /** From the published record: the sealed PDF's SHA-256. */
    finalSha256: string | null;
    objectId: string | null;
    organizationId: string;
    owner: string;
    pageCount: number;
    signers: Array<{ name: string; signedAt: number | null }>;
    templateId: string | null;
    title: string;
    verifyPath: string;
  };
  items: ContractItemView[];
  limits: { maxItems: number };
  /** The last proof, as kept. The page proves again on opening. */
  proof: null | {
    checkedAt: number;
    checks: ProofCheck[];
    outcome: ProofOutcome;
  };
};

function publishedCompletion(registration: string | null): {
  actionId: string | null;
  finalSha256: string | null;
} {
  try {
    const parsed: unknown = JSON.parse(registration ?? "");
    const record = isPlainObject(parsed) ? parsed.record : null;
    const stages = isPlainObject(record) && Array.isArray(record.stages) ? record.stages : [];
    const last: unknown = stages[stages.length - 1];

    return {
      actionId:
        isPlainObject(last) && typeof last.action_id === "string" ? last.action_id : null,
      finalSha256:
        isPlainObject(record) && typeof record.final_sha256 === "string"
          ? record.final_sha256
          : null,
    };
  } catch {
    return { actionId: null, finalSha256: null };
  }
}

function holderOnlyRegistration(registration: string | null): boolean {
  try {
    const parsed: unknown = JSON.parse(registration ?? "");
    const record = isPlainObject(parsed) ? parsed.record : null;
    return isPlainObject(record) && record.record_schema === "signudoc-private-agreement-receipt-v1";
  } catch {
    return false;
  }
}

function itemView(item: ItemRow, writes: readonly ItemWriteRow[]): ContractItemView {
  const own = writes.filter((write) => write.item_id === item.id);
  const pending =
    item.pending_revision === null
      ? null
      : own.find(
          (write) =>
            write.revision === item.pending_revision &&
            (write.state === "intent" || write.state === "pending"),
        );
  const receipt: ItemReceipt | null = item.current_receipt;

  return {
    actionId: receipt?.actionId ?? null,
    createdAt: Number(item.created_at),
    dueOn: item.due_on,
    history: own
      .filter((write) => write.state === "confirmed" && write.receipt)
      .map((write) => ({
        actionId: write.receipt!.actionId,
        at: Number(write.updated_at),
        dueOn: write.due_on,
        revision: write.revision,
        status: write.status,
        transition: write.transition,
      })),
    id: item.id,
    kind: item.kind,
    objectId: item.object_id,
    pending: pending
      ? {
          at: Number(pending.created_at),
          dueOn: pending.due_on,
          problem: pending.last_problem,
          revision: pending.revision,
          status: pending.status,
          title: pending.title,
          transition: pending.transition,
        }
      : null,
    revision: item.revision,
    status: item.status,
    templateId: item.template_id,
    title: item.title,
  };
}

/** One signed agreement, including its workspace's private quote versions. */
export async function readContractView(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
  owner = false,
  storage?: () => StorageService,
): Promise<ContractView> {
  const { agreement, envelope } = await requireRegisterAgreement(
    database,
    workspaceId,
    envelopeId,
  );
  const [parties, items, cached, quoteHistory] = await Promise.all([
    listTenantParties(database, envelopeId),
    listItemRows(database, envelopeId),
    queryOne<{
      checkedAt: number | string;
      checks: ProofCheck[];
      outcome: ProofOutcome;
    }>(
      database,
      `SELECT outcome, checks, checked_at AS "checkedAt" FROM dual_contract_proofs
       WHERE envelope_id = $1 AND workspace_id = $2`,
      [envelopeId, workspaceId],
    ),
    readWorkspaceQuoteHistory(database, workspaceId, envelopeId, envelope.title, storage),
  ]);
  const writes = await listItemWrites(
    database,
    items.map((item) => item.id),
  );
  const completion = publishedCompletion(agreement.registration);
  const supportsSuccessors = await successorsInstalled(database);
  const versions = supportsSuccessors
    ? await queryMany<ContractView["versions"][number]>(
        database,
        `SELECT e.id, split_part(s.pointer, ':', 1) AS kind, e.status,
       CASE WHEN s.predecessor_id = $2 THEN 'successor' ELSE 'predecessor' END AS direction
     FROM dual_contract_successors s JOIN envelopes e ON e.workspace_id=s.workspace_id AND
       e.id=CASE WHEN s.predecessor_id=$2 THEN s.envelope_id ELSE s.predecessor_id END
     WHERE s.workspace_id=$1 AND (s.predecessor_id=$2 OR s.envelope_id=$2) ORDER BY e.created_at,e.id`,
        [workspaceId, envelopeId],
      )
    : [];

  return {
    versions,
    ...(quoteHistory ? { quoteHistory } : {}),
    ...(owner && supportsSuccessors
      ? {
          successorRecipients: parties.map(({ name, email }) => ({
            name,
            email,
          })),
        }
      : {}),
    agreement: {
      businessRef: agreement.businessRef,
      completedAt: toMs(envelope.completedAt),
      completionActionId: completion.actionId,
      envelopeId,
      filename: envelope.sourcePdfFilename,
      finalSha256: completion.finalSha256,
      objectId: agreement.objectId,
      organizationId: agreement.organizationId,
      owner: agreement.ownerAddress,
      pageCount: Number(envelope.pageCount),
      signers: parties.map((party) => ({
        name: party.name,
        signedAt: toMs(party.signedAt),
      })),
      templateId: agreement.templateId,
      title: envelope.title,
      verifyPath: holderOnlyRegistration(agreement.registration)
        ? "/verify/tenant"
        : `/verify/tenant?ref=${encodeURIComponent(agreement.businessRef)}`,
    },
    items: items.map((item) => itemView(item, writes)),
    limits: { maxItems: MAX_ITEMS_PER_AGREEMENT },
    proof: cached
      ? {
          checkedAt: Number(cached.checkedAt),
          checks: cached.checks,
          outcome: cached.outcome,
        }
      : null,
  };
}

export type ContractProof = {
  agreement: AgreementProof;
  /** Each confirmed, settled item's chain, read afresh; pending items are not read. */
  items: Record<string, ItemProof>;
};

/**
 * Proves one agreement now, and each of its confirmed items: public reads,
 * the sealed PDF and the record as published. Keeps the agreement's outcome
 * for the list; changes nothing else.
 */
export async function proveContract(
  context: TenantContext,
  workspaceId: string,
  envelopeId: string,
): Promise<ContractProof> {
  const { database } = context;
  const { agreement, envelope } = await requireRegisterAgreement(
    database,
    workspaceId,
    envelopeId,
  );
  const proof = await proveSignedAgreement(context, context.storage(), {
    agreement,
    envelopeId,
    signedPdfKey: envelope.signedPdfKey,
    workspaceId,
  });

  await rememberProof(database, { envelopeId, proof, workspaceId });

  // An item with a change still pending is shown as pending: its object may
  // already be a revision ahead of what is confirmed here.
  const items = (await listItemRows(database, envelopeId)).filter(
    (item) => item.revision > 0 && item.pending_revision === null,
  );
  const writes = await listItemWrites(
    database,
    items.map((item) => item.id),
  );
  const confirmed = writes.filter(isConfirmedItemWrite);
  const results: Record<string, ItemProof> = {};
  const queue = [...items];

  // A few at a time: each is four public reads.
  await Promise.all(
    Array.from({ length: Math.min(3, queue.length) }, async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        const { id } = item;
        const itemWrites = confirmed.filter((write) => write.item_id === id);
        results[id] = await proveItemChain(context, item, itemWrites);
      }
    }),
  );

  return { agreement: proof, items: results };
}
