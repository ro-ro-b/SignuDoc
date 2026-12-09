import { createHash, randomBytes } from "node:crypto";
import {
  hybridReceiptVersion,
  hybridSignatureSuite,
  sandboxWorkspaceReceiptVersion,
  type SandboxWorkspace,
} from "../../../public/verify/statement/receipt.mjs";
import {
  queryMany,
  queryOne,
  sessionPoolFor,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import type { MainnetDocumentRate } from "./mainnet-fees.ts";
import { createDocumentFile, type DocumentProof } from "./document-pdf.ts";
import {
  createStatementFile,
  signReceiptDigest,
  type StatementProof,
} from "./pdf.ts";
import { DOCUMENT_DASHBOARD_LIMIT, type DocumentType } from "./policy.ts";

export type StatementAnchor = {
  objectId: string;
  actionId: string;
  templateId: string;
  owner: string;
  actor: string;
  issuedAt: string;
  network?: "dual-mainnet" | "dual-sandbox";
  organizationId?: string;
  mintFeeWei?: string;
};

type JournalRow = {
  publishing_wallet: string;
  workspace_id: string;
  request_id: string;
  reference: string;
  issuer_key: string;
  fingerprint: string;
  public_receipt_id: string | null;
  template_dispatched: boolean;
  template_id: string | null;
  mint_nonce: number | null;
  action_id: string | null;
  anchor: StatementAnchor | null;
  private_title: string | null;
  status_tracking: boolean;
  network: WorkspaceNetwork;
  mainnet_organization_id: string | null;
  mainnet_fee_rate: MainnetDocumentRate | null;
};

type StatementJournalRow = JournalRow & {
  issuer_held: false;
  pdf_bytes: Buffer;
  closing_balance_cents: number;
  document_type: null;
  upload_sha256: null;
  proof: StatementProof;
};

type DocumentJournalRow = JournalRow & {
  closing_balance_cents: null;
  document_type: DocumentType;
  upload_sha256: string;
  proof: DocumentProof;
} & (
    | { issuer_held: true; pdf_bytes: null }
    | { issuer_held: false; pdf_bytes: Buffer }
  );

export type IssuanceJournalRow = StatementJournalRow | DocumentJournalRow;

export type StatementInput = {
  requestId: string;
  closingBalanceCents: number;
};

type StatementCard = Pick<
  StatementJournalRow,
  "request_id" | "reference" | "closing_balance_cents"
> & { issued: boolean };

export type DocumentCard = Pick<
  DocumentJournalRow,
  | "request_id"
  | "reference"
  | "document_type"
  | "private_title"
  | "status_tracking"
  | "issuer_held"
  | "upload_sha256"
> & {
  issued: boolean;
  created_at: number;
  issued_at: string | null;
  dual_references: unknown;
  post_quantum_receipt: boolean;
  actual_mint_fee_wei: string | null;
};

const table = "public.signudoc_demo_statements";
const aliases = "public.signudoc_document_request_aliases";

function pendingDocumentForSource(
  db: DbExecutor,
  workspaceId: string,
  uploadHash: string,
  issuerHeld: boolean,
  displacedRequestId: string | null = null,
  network: WorkspaceNetwork = "sandbox",
) {
  // A displaced nonce can remain stored while native recovery prepares its
  // replacement. It cannot make that row eligible to dispatch again.
  const currentMint =
    "(pending.request_id is distinct from $4::uuid and pending.mint_nonce is not null)";
  return queryOne<DocumentJournalRow>(
    db,
    `select pending.* from ${table} as pending
     where pending.workspace_id=$1 and pending.upload_sha256=$2
       and pending.issuer_held=$3 and pending.network=$5
       and pending.document_type is not null and pending.anchor is null
       and (pending.source_guarded or ${currentMint} or not exists (
         select 1 from ${table} as issued
         where issued.workspace_id=$1 and issued.upload_sha256=$2
           and issued.issuer_held=$3 and issued.network=$5
           and issued.document_type is not null and issued.anchor is not null
       ))
     order by (pending.action_id is not null) desc, ${currentMint} desc,
              (pending.template_id is not null) desc, pending.template_dispatched desc,
              pending.source_guarded desc, pending.created_at, pending.request_id limit 1`,
    [workspaceId, uploadHash, issuerHeld, displacedRequestId, network],
  );
}

export async function assertDocumentSourceCanDispatch(
  db: DbExecutor,
  row: IssuanceJournalRow & { source_guarded?: boolean },
) {
  if (
    row.document_type === null ||
    row.source_guarded ||
    row.mint_nonce !== null
  )
    return;
  // A legacy request without a prepared mint cannot show that its same-file
  // sibling had already completed when it was created. The provider action
  // time alone does not say when SignuDoc confirmed it.
  const pending = await pendingDocumentForSource(
    db,
    row.workspace_id,
    row.upload_sha256,
    row.issuer_held,
    row.request_id,
    row.network,
  );
  if (pending?.request_id === row.request_id) return;
  const sibling =
    pending ??
    (await queryOne<{ reference: string }>(
      db,
      `select reference from ${table}
     where workspace_id=$1 and upload_sha256=$2 and issuer_held=$3 and network=$4 and document_type is not null and anchor is not null
     order by created_at desc, request_id desc limit 1`,
      [row.workspace_id, row.upload_sha256, row.issuer_held, row.network],
    ));
  if (sibling) {
    throw new TenantError(
      "duplicate_document",
      `Another request already covers this file. Find ${sibling.reference} in Recent documents.`,
      409,
    );
  }
}

export async function reserveStatement(
  database: DbExecutor,
  workspaceId: string,
  input: StatementInput,
  now: number,
): Promise<StatementJournalRow> {
  const lookup = () =>
    queryOne<IssuanceJournalRow>(
      database,
      `select * from ${table} where workspace_id=$1 and request_id=$2 and network='sandbox'`,
      [workspaceId, input.requestId],
    );
  let row = await lookup();
  if (!row) {
    const reference = "WCD-" + randomBytes(10).toString("hex").toUpperCase();
    const { bytes, key, proof, fingerprint } = await createStatementFile(
      reference,
      input.closingBalanceCents,
      now,
    );
    row =
      (await queryOne<StatementJournalRow>(
        database,
        `insert into ${table} (
        workspace_id, request_id, reference, closing_balance_cents, pdf_bytes,
        issuer_key, proof, fingerprint, created_at, public_receipt_id
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      on conflict (workspace_id, request_id) do nothing returning *`,
        [
          workspaceId,
          input.requestId,
          reference,
          input.closingBalanceCents,
          bytes,
          key,
          proof,
          fingerprint,
          now,
          randomBytes(16).toString("hex"),
        ],
      )) ?? (await lookup());
  }
  if (
    !row ||
    row.document_type !== null ||
    row.closing_balance_cents !== input.closingBalanceCents
  ) {
    throw new TenantError(
      "mismatch",
      "This statement request already uses a different closing balance.",
      409,
    );
  }
  return row;
}

export async function reserveDocument(
  database: DbPool,
  workspaceId: string,
  input: {
    requestId: string;
    documentType: DocumentType;
    issuer: string;
    privateTitle?: string;
    wallet: string;
    sandboxWorkspace?: SandboxWorkspace;
    mainnet?: { organizationId: string; feeRate: MainnetDocumentRate };
  } & ({ upload: Buffer } | { fileSha256: string }),
  now: number,
): Promise<DocumentJournalRow> {
  const { requestId, documentType, mainnet, sandboxWorkspace } = input;
  const network = mainnet ? "mainnet" : "sandbox";
  const privateTitle = input.privateTitle ?? null;
  const issuerHeld = "fileSha256" in input;
  const uploadHash = issuerHeld
    ? input.fileSha256
    : createHash("sha256").update(input.upload).digest("hex");
  // Bind the alias to its submitted input without storing the alternate title.
  const submissionHash = createHash("sha256")
    .update(JSON.stringify([uploadHash, documentType, privateTitle]))
    .digest("hex");
  const mismatch = () =>
    new TenantError(
      "mismatch",
      "This request ID already belongs to a different file, storage choice, document type or private title.",
      409,
    );

  function matchesIssuer(proof: DocumentProof, wallet: string) {
    return (
      wallet === input.wallet &&
      proof.issuer === input.issuer &&
      proof.sandboxWorkspace?.wallet === sandboxWorkspace?.wallet &&
      proof.sandboxWorkspace?.organizationId === sandboxWorkspace?.organizationId
    );
  }

  return withTransaction(async (db) => {
    // Keep same-file lookups and new request mappings atomic, including an
    // identical UUID racing with a different upload. Never hold this lock
    // across a Dual write or readback.
    await db.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `signudoc:document-reservation:${workspaceId}`,
    ]);
    const recorded = await readDocumentRequest(
      db,
      workspaceId,
      requestId,
      network,
    );
    if (recorded) {
      if (
        recorded.document_type === null ||
        !matchesIssuer(recorded.proof, recorded.publishing_wallet) ||
        recorded.issuer_held !== issuerHeld ||
        (mainnet &&
          recorded.mainnet_organization_id !== mainnet.organizationId) ||
        recorded.upload_sha256 !== uploadHash ||
        (recorded.submission_sha256
          ? recorded.submission_sha256 !== submissionHash
          : recorded.document_type !== documentType ||
            recorded.private_title !== privateTitle)
      )
        throw mismatch();
      return recorded;
    }

    // Use the most advanced historical reservation if more than one row
    // predates this rule. Their original IDs still resolve independently.
    const pending = await pendingDocumentForSource(
      db,
      workspaceId,
      uploadHash,
      issuerHeld,
      null,
      network,
    );
    if (pending) {
      if (!matchesIssuer(pending.proof, pending.publishing_wallet)) {
        throw new TenantError(
          "forbidden",
          "This request belongs to a different issuing authority.",
          403,
        );
      }
      if (mainnet) {
        throw new TenantError(
          "duplicate_document",
          `An existing Mainnet request covers this file. Open ${pending.reference} in Recent documents to continue it.`,
          409,
        );
      }
      await db.query(
        `insert into ${aliases} (workspace_id, request_id, canonical_request_id, submission_sha256)
         values ($1,$2,$3,$4)`,
        [workspaceId, requestId, pending.request_id, submissionHash],
      );
      return pending;
    }

    const reference = "SDOC-" + randomBytes(10).toString("hex").toUpperCase();
    const { bytes, key, proof, fingerprint } = issuerHeld
      ? {
          bytes: null,
          ...(await signReceiptDigest(uploadHash, {
            issuer: input.issuer,
            reference,
            documentType,
            ...(sandboxWorkspace && { sandboxWorkspace }),
          })),
        }
      : await createDocumentFile(
          input.upload,
          reference,
          documentType,
          input.issuer,
          sandboxWorkspace,
        );
    const row = await queryOne<DocumentJournalRow>(
      db,
      `insert into ${table} (
        workspace_id, request_id, reference, document_type, upload_sha256, pdf_bytes,
        issuer_key, proof, fingerprint, created_at, publishing_wallet, private_title, status_tracking,
        source_guarded, issuer_held, public_receipt_id, network, mainnet_organization_id, mainnet_fee_rate
      ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,true,$14,$15,$16,$17,$18)
      on conflict (workspace_id, request_id) do nothing returning *`,
      [
        workspaceId,
        requestId,
        reference,
        documentType,
        uploadHash,
        bytes,
        key,
        proof,
        fingerprint,
        now,
        input.wallet,
        privateTitle,
        !mainnet,
        issuerHeld,
        randomBytes(16).toString("hex"),
        network,
        mainnet?.organizationId ?? null,
        mainnet?.feeRate ?? null,
      ],
    );
    if (!row) throw mismatch();
    return row;
  }, database);
}

export function readDocumentRequest(
  db: DbExecutor,
  workspaceId: string,
  requestId: string,
  network: WorkspaceNetwork = "sandbox",
) {
  return queryOne<IssuanceJournalRow & { submission_sha256: string | null }>(
    db,
    `select issuance.*, alias.submission_sha256
     from (select $1::text as workspace_id, $2::uuid as request_id) as input
     left join ${aliases} as alias on $3='sandbox' and
       alias.workspace_id=input.workspace_id and alias.request_id=input.request_id
     join ${table} as issuance on issuance.workspace_id=input.workspace_id
       and issuance.request_id=coalesce(alias.canonical_request_id, input.request_id)
       and issuance.network=$3`,
    [workspaceId, requestId, network],
  );
}

export async function withIssuerLock<T>(
  database: DbPool,
  wallet: string,
  run: (db: DbExecutor) => Promise<T>,
): Promise<T | null> {
  const db = await sessionPoolFor(database).connect();
  const key = `signudoc:demo-statements:${wallet}`;
  let locked = false;
  let reusable = false;
  try {
    const claim = await queryOne<{ acquired: boolean }>(
      db,
      "select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired",
      [key],
    );
    locked = claim?.acquired === true;
    reusable = claim?.acquired === false;
    return locked ? await run(db) : null;
  } finally {
    if (locked) {
      try {
        reusable =
          (
            await queryOne<{ released: boolean }>(
              db,
              "select pg_advisory_unlock(hashtextextended($1, 0)) as released",
              [key],
            )
          )?.released === true;
      } finally {
        db.release(!reusable);
      }
    } else {
      db.release(!reusable);
    }
  }
}

export function readReservedIssuance(
  db: DbExecutor,
  workspaceId: string,
  requestId: string,
  network: WorkspaceNetwork = "sandbox",
) {
  return queryOne<IssuanceJournalRow>(
    db,
    `select * from ${table} where workspace_id=$1 and request_id=$2 and network=$3`,
    [workspaceId, requestId, network],
  );
}

export async function saveIssuanceProgress(
  db: DbExecutor,
  row: IssuanceJournalRow,
): Promise<void> {
  const result = await db.query(
    `update ${table} set
      template_dispatched=$3, template_id=$4, mint_nonce=$5, action_id=$6, anchor=$7
      where workspace_id=$1 and request_id=$2 and anchor is null and network=$8`,
    [
      row.workspace_id,
      row.request_id,
      row.template_dispatched,
      row.template_id,
      row.mint_nonce,
      row.action_id,
      row.anchor,
      row.network,
    ],
  );
  if (result.rowCount !== 1) {
    throw new TenantError(
      "mismatch",
      "This issuance has already been settled.",
      409,
    );
  }
}

export function recentStatements(db: DbExecutor, workspaceId: string) {
  return queryMany<StatementCard>(
    db,
    `select request_id, reference, closing_balance_cents, anchor is not null as issued
     from ${table} where workspace_id=$1 and document_type is null and network='sandbox'
     order by created_at desc, request_id desc limit 20`,
    [workspaceId],
  );
}

export function recentDocuments(
  db: DbExecutor,
  workspaceId: string,
  view: "recent" | "dashboard" = "recent",
  network: WorkspaceNetwork = "sandbox",
) {
  return queryMany<DocumentCard>(
    db,
    `select request_id, reference, document_type, created_at, private_title, status_tracking, issuer_held, upload_sha256,
            anchor->>'issuedAt' as issued_at, anchor is not null as issued,
            anchor->>'mintFeeWei' as actual_mint_fee_wei,
            case when anchor is not null
              and proof->'receiptVersion' = any($3::jsonb[])
              and proof->>'signatureSuite' = $4
              and jsonb_typeof(proof->'signature') = 'string'
              and jsonb_typeof(proof->'postQuantumSignature') = 'string'
              then true else false
            end as post_quantum_receipt,
            case when anchor is not null then jsonb_build_object(
              'objectId', anchor->'objectId',
              'actionId', anchor->'actionId',
              'templateId', anchor->'templateId',
              'receiptFingerprint', fingerprint
            ) end as dual_references
     from ${table} where workspace_id=$1 and document_type is not null and network=$5
     order by created_at desc, request_id desc limit $2`,
    [
      workspaceId,
      view === "dashboard" ? DOCUMENT_DASHBOARD_LIMIT : 20,
      [hybridReceiptVersion, sandboxWorkspaceReceiptVersion].map(String),
      hybridSignatureSuite,
      network,
    ],
  );
}

export function issuedStatementFile(
  db: DbExecutor,
  workspaceId: string,
  reference: string,
) {
  return queryOne<{ pdf_bytes: Buffer }>(
    db,
    `select pdf_bytes from ${table} where workspace_id=$1 and reference=$2 and document_type is null and anchor is not null and network='sandbox'`,
    [workspaceId, reference],
  );
}

export function issuedDocumentFile(
  db: DbExecutor,
  workspaceId: string,
  reference: string,
) {
  return queryOne<{ pdf_bytes: Buffer }>(
    db,
    `select pdf_bytes from ${table} where workspace_id=$1 and reference=$2 and document_type is not null and not issuer_held and anchor is not null and network='sandbox'`,
    [workspaceId, reference],
  );
}

export async function issuedStatementProof(
  db: DbExecutor,
  reference: string,
  network: WorkspaceNetwork = "sandbox",
) {
  const row = await queryOne<{
    key: string;
    proof: StatementProof | DocumentProof;
    anchor: StatementAnchor;
    issuer_held: boolean;
  }>(
    db,
    `select issuer_key as key, proof, anchor, issuer_held from ${table} where reference=$1 and anchor is not null and network=$2`,
    [reference, network],
  );
  if (!row) return null;
  const { issuer_held, ...receipt } = row;
  return { ...receipt, ...(issuer_held && { issuerHeld: true as const }) };
}

/** The issuer's signed fingerprint identifies the final issued bytes in either custody model. */
export function issuedDocumentArchiveIdentity(
  db: DbExecutor,
  workspaceId: string,
  reference: string,
) {
  return queryOne<{
    sha256: string;
    size: number | null;
    issuer_held: boolean;
  }>(
    db,
    `select proof->>'fileSha256' as sha256, octet_length(pdf_bytes) as size, issuer_held
     from ${table} where workspace_id=$1 and reference=$2 and proof->>'reference'=reference
     and document_type is not null and anchor is not null and network='sandbox'`,
    [workspaceId, reference],
  );
}
