import { z } from "zod";
import { findSandboxWorkspaceIssuer } from "./sandbox-issuer.ts";
import { checkIssuerAuthorisation } from "../../../public/verify/statement/issuer-identity.mjs";
import { type SenderPresence, proveSender } from "../dual-tenant/authority.ts";
import { type TenantContext } from "../dual-tenant/context.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
} from "../dual-tenant/mainnet-authority.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { decodeDocumentUpload } from "./document-pdf.ts";
import {
  assertDocumentSourceCanDispatch,
  readDocumentRequest,
  readReservedIssuance,
  reserveDocument,
  reserveStatement,
  withIssuerLock,
  type DocumentCard,
  type IssuanceJournalRow,
} from "./journal.ts";
import { settleNativeIssuance } from "./native.ts";
import { findMainnetWorkspaceIssuer } from "./mainnet-issuer.ts";
import {
  MAINNET_DOCUMENT_ISSUANCE,
  MAINNET_DOCUMENT_LIMITS,
  mainnetDocumentIntent,
  readMainnetDocumentPricing,
} from "./mainnet-fees.ts";
import {
  canIssueDemoStatement,
  DEMO_STATEMENT_MAX_BALANCE_CENTS,
  DOCUMENT_TYPES,
  readDocumentDualReferences,
  type DocumentType,
} from "./policy.ts";

const statementInput = z.strictObject({
  requestId: z.uuidv4(),
  closingBalanceCents: z
    .number()
    .int()
    .min(0)
    .max(DEMO_STATEMENT_MAX_BALANCE_CENTS),
});

const documentResume = z.strictObject({
  requestId: z.uuidv4().transform((value) => value.toLowerCase()),
});
const documentSubmission = documentResume.extend({
  documentType: z.enum(DOCUMENT_TYPES).default("other"),
  privateTitle: z
    .string()
    .trim()
    .max(120)
    .refine((value) => value.isWellFormed() && !value.includes("\0"))
    .optional(),
});
const fileSha256 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/)
  .transform((value) => value.toLowerCase());
const fingerprintSubmission = documentSubmission.extend({ fileSha256 });
const documentInput = z.union([
  documentResume,
  documentSubmission.extend({ pdfBase64: z.string() }),
  fingerprintSubmission,
]);
const mainnetDocumentSubmission = fingerprintSubmission.extend({
  documentType: z.enum(DOCUMENT_TYPES),
});
const mainnetReviewInput = mainnetDocumentSubmission.extend({
  action: z.literal("review_fees"),
});
const mainnetDocumentInput = z.union([
  documentResume,
  mainnetDocumentSubmission.extend({
    confirm: z.literal(true),
    mainnetReviewSha256: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);

export function requireDemoStatementWorkspace(
  context: TenantContext,
  presence: SenderPresence,
): string {
  const { id, organizationId, walletAddress } = presence.workspace;
  if (
    workspaceNetwork(context.workspace.transport.bases) !== "sandbox" ||
    !canIssueDemoStatement({
      network: workspaceNetwork(context.transport.bases),
      organizationId,
      walletAddress,
    })
  ) {
    throw new TenantError(
      "not_found",
      "Statement issuance is unavailable.",
      404,
    );
  }
  return id;
}

export function isDocumentSandbox(context: TenantContext) {
  return (
    workspaceNetwork(context.workspace.transport.bases) === "sandbox" &&
    workspaceNetwork(context.transport.bases) === "sandbox"
  );
}

export function documentRegistration(
  context: TenantContext,
  presence: SenderPresence,
) {
  const { organizationId, walletAddress } = presence.workspace;
  const network = workspaceNetwork(context.transport.bases);
  if (workspaceNetwork(context.workspace.transport.bases) !== network)
    return null;
  if (network === "mainnet") {
    return findMainnetWorkspaceIssuer(
      { organizationId, wallet: walletAddress ?? "" },
      context.now(),
    );
  }
  return findSandboxWorkspaceIssuer(
    { organizationId, wallet: walletAddress ?? "" },
    context.now(),
  );
}

export async function proveDocumentDomainAuthority(
  registration: NonNullable<ReturnType<typeof documentRegistration>>,
  now: number,
) {
  if (registration.kind !== "organisation") return;
  const authority = await checkIssuerAuthorisation(registration, { now });
  if (authority.status === "verified") return;
  if (authority.status === "unavailable") {
    throw new TenantError(
      "authority_unavailable",
      "The organisation’s public authorisation could not be checked. Retry this request.",
      503,
    );
  }
  throw new TenantError(
    "forbidden",
    "The organisation has not authorised this account to issue documents.",
    403,
  );
}

export function requireDocumentWorkspace(
  context: TenantContext,
  presence: SenderPresence,
): string {
  if (!documentRegistration(context, presence)) {
    throw new TenantError(
      "not_found",
      "Document issuance is unavailable.",
      404,
    );
  }
  return presence.workspace.id;
}

export function requireSandboxDocumentWorkspace(
  context: TenantContext,
  presence: SenderPresence,
) {
  if (!isDocumentSandbox(context)) {
    throw new TenantError(
      "not_found",
      "This document operation is unavailable.",
      404,
    );
  }
  return requireDocumentWorkspace(context, presence);
}

async function proveIssuer(
  context: TenantContext,
  presence: SenderPresence,
  message: string,
) {
  const sender = await proveSender(context, presence);
  if (
    !canIssueDemoStatement({
      network: workspaceNetwork(context.transport.bases),
      organizationId: sender.organizationId,
      walletAddress: sender.address,
    })
  ) {
    throw new TenantError("forbidden", message, 403);
  }
}

export function statementStatus(reference: string, issued: boolean) {
  return issued
    ? {
        status: "issued" as const,
        reference,
        downloadUrl: `/api/workspace/statements/${reference}`,
      }
    : { status: "pending" as const, reference };
}

export async function issueDemoStatement(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
) {
  const workspaceId = requireDemoStatementWorkspace(context, presence);
  const input = statementInput.safeParse(body);
  if (!input.success) {
    throw new TenantError(
      "invalid_request",
      "Enter a closing balance from A$0.00 to A$1,000,000.00 and a valid request ID.",
      400,
    );
  }
  await proveIssuer(
    context,
    presence,
    "This account cannot issue demo statements.",
  );

  const reserved = await reserveStatement(
    context.database,
    workspaceId,
    input.data,
    context.now(),
  );
  const settled = await settleReservedIssuance(context, presence, reserved);
  return statementStatus(reserved.reference, settled !== null);
}

export function documentStatus(
  row: {
    request_id: string;
    reference: string;
    document_type: DocumentType;
    private_title: string | null;
    status_tracking: boolean;
    issuer_held: boolean;
    upload_sha256: string;
  },
  issued: boolean,
) {
  const { request_id: requestId, reference, document_type: documentType } = row;
  return {
    requestId,
    reference,
    documentType,
    ...(row.private_title && { privateTitle: row.private_title }),
    statusAvailable: issued && row.status_tracking,
    ...(row.issuer_held && {
      issuerHeld: true as const,
      fileSha256: row.upload_sha256,
    }),
    ...(issued &&
      !row.issuer_held && {
        downloadUrl: `/api/workspace/documents/${reference}`,
      }),
    status: issued ? ("issued" as const) : ("pending" as const),
  };
}

export function documentHistoryItem(row: DocumentCard) {
  const dualReferences = row.issued
    ? readDocumentDualReferences(row.dual_references)
    : null;
  return {
    ...documentStatus(row, row.issued),
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.issued_at && { issuedAt: row.issued_at }),
    ...(dualReferences && { dualReferences }),
    ...(row.actual_mint_fee_wei !== null &&
      row.actual_mint_fee_wei !== undefined && {
        actualMintFeeWei: row.actual_mint_fee_wei,
      }),
    ...(row.post_quantum_receipt && { postQuantumReceipt: true as const }),
  };
}

type DocumentRegistration = NonNullable<
  ReturnType<typeof documentRegistration>
>;

async function proveDocumentSender(
  context: TenantContext,
  presence: SenderPresence,
  registration: DocumentRegistration,
) {
  const sender = await proveSender(context, presence, {
    allowLegacyMainnetOwner: registration.network === "dual-mainnet",
  });
  if (
    sender.address.toLowerCase() !== registration.wallet ||
    sender.organizationId !== registration.organizationId ||
    sender.roleName !== "owner"
  ) {
    throw new TenantError(
      "forbidden",
      "Dual did not confirm this account as the issuing workspace owner.",
      403,
    );
  }
  return {
    workspaceId: presence.workspace.id,
    organizationId: sender.organizationId,
    ownerAddress: sender.address,
    walletId: sender.walletId,
  };
}

export async function reviewDocumentFees(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
) {
  const registration = documentRegistration(context, presence);
  if (registration?.network !== "dual-mainnet")
    throw new TenantError(
      "not_found",
      "Mainnet document fee review is unavailable.",
      404,
    );
  const input = mainnetReviewInput.safeParse(body);
  if (!input.success)
    throw new TenantError(
      "invalid_request",
      "Provide the request ID, document type and original file’s SHA-256 for the fee review.",
      400,
    );
  const scope = await proveDocumentSender(context, presence, registration);
  const { data } = input;
  await proveDocumentDomainAuthority(registration, context.now());
  const pricing = await readMainnetDocumentPricing(context, presence);
  const intent = mainnetDocumentIntent({
    ...data,
    issuer: registration.name,
    rate: pricing.rate,
  });
  return {
    status: "review_required" as const,
    mainnetReview: {
      digest: mainnetOperationDigest(scope, MAINNET_DOCUMENT_ISSUANCE, intent),
      operation: MAINNET_DOCUMENT_ISSUANCE,
      requestId: data.requestId,
      documentType: data.documentType,
      fileSha256: data.fileSha256,
      ...(data.privateTitle && { privateTitle: data.privateTitle }),
      issuer: registration.name,
      organizationId: scope.organizationId,
      wallet: scope.ownerAddress,
      realFees: true as const,
      feeAmount: "unquoted" as const,
      limits: MAINNET_DOCUMENT_LIMITS,
      networkFeeRate: pricing.networkFeeRate,
      organizationBalance: pricing.organizationBalance,
    },
  };
}

async function issueMainnetDocument(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
  registration: DocumentRegistration,
) {
  const input = mainnetDocumentInput.safeParse(body);
  if (!input.success)
    throw new TenantError(
      "not_ready",
      "Review the Mainnet fees and confirm publication of the original file’s SHA-256 as the workspace owner.",
      409,
    );
  const { data } = input;
  const scope = await proveDocumentSender(context, presence, registration);
  const { workspaceId, organizationId } = scope;
  let row: IssuanceJournalRow | null = await readDocumentRequest(
    context.database,
    workspaceId,
    data.requestId,
    "mainnet",
  );
  if ("confirm" in data) {
    const rate =
      row?.mainnet_fee_rate ??
      (await readMainnetDocumentPricing(context, presence)).rate;
    const intent = mainnetDocumentIntent({
      ...data,
      issuer: registration.name,
      rate,
    });
    if (!row?.anchor)
      await proveDocumentDomainAuthority(registration, context.now());
    if (!row) {
      context = await authorizeMainnetOperation(
        context,
        scope,
        MAINNET_DOCUMENT_ISSUANCE,
        intent,
        {
          presence,
          digest: data.mainnetReviewSha256,
          allowLegacyMainnetOwner: true,
        },
      );
    } else if (
      data.mainnetReviewSha256 !==
      mainnetOperationDigest(scope, MAINNET_DOCUMENT_ISSUANCE, intent)
    ) {
      throw new TenantError(
        "conflict",
        "The operation changed. Review its Mainnet fees again.",
        409,
      );
    }
    row = await reserveDocument(
      context.database,
      workspaceId,
      {
        requestId: data.requestId,
        documentType: data.documentType,
        fileSha256: data.fileSha256,
        privateTitle: data.privateTitle || undefined,
        issuer: registration.name,
        wallet: registration.wallet,
        mainnet: { organizationId, feeRate: rate },
      },
      context.now(),
    );
  }
  if (!row || row.document_type === null || !row.mainnet_fee_rate)
    throw new TenantError(
      "not_found",
      "This document request could not be found.",
      404,
    );
  if (
    row.mainnet_organization_id !== organizationId ||
    row.proof.issuer !== registration.name ||
    row.publishing_wallet !== registration.wallet
  )
    throw new TenantError(
      "forbidden",
      "This request belongs to a different issuing authority.",
      403,
    );

  const intent = mainnetDocumentIntent({
    requestId: row.request_id,
    documentType: row.document_type,
    fileSha256: row.upload_sha256,
    privateTitle: row.private_title ?? undefined,
    issuer: row.proof.issuer,
    rate: row.mainnet_fee_rate,
  });
  if (
    "confirm" in data &&
    data.mainnetReviewSha256 !==
      mainnetOperationDigest(scope, MAINNET_DOCUMENT_ISSUANCE, intent)
  ) {
    throw new TenantError(
      "conflict",
      "The saved request has a different Mainnet fee review. Reopen it from Recent documents.",
      409,
    );
  }
  if (!row.anchor) {
    if (!("confirm" in data))
      await proveDocumentDomainAuthority(registration, context.now());
    context = await authorizeMainnetOperation(
      context,
      scope,
      MAINNET_DOCUMENT_ISSUANCE,
      intent,
    );
  }
  const settled = await settleReservedIssuance(context, presence, row);
  const anchor = settled?.anchor;
  return {
    ...documentStatus(row, !!anchor),
    ...(anchor && {
      dualReferences: {
        objectId: anchor.objectId,
        actionId: anchor.actionId,
        templateId: anchor.templateId,
        receiptFingerprint: row.fingerprint,
      },
    }),
    ...(anchor?.mintFeeWei !== undefined && {
      actualMintFeeWei: anchor.mintFeeWei,
    }),
  };
}

export async function issueDocument(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
  {
    allowMainnetOwnerApproval = false,
  }: { allowMainnetOwnerApproval?: boolean } = {},
) {
  const registration = documentRegistration(context, presence);
  if (!registration)
    throw new TenantError(
      "not_found",
      "Document issuance is unavailable.",
      404,
    );
  if (registration.network === "dual-mainnet") {
    if (!allowMainnetOwnerApproval)
      throw new TenantError(
        "forbidden",
        "Open the workspace as its owner to approve Mainnet fees and publish.",
        403,
      );
    return issueMainnetDocument(context, presence, body, registration);
  }
  const workspaceId = presence.workspace.id;
  const input = documentInput.safeParse(body);
  if (!input.success) {
    throw new TenantError(
      "invalid_request",
      "Provide a valid request ID with the original file’s SHA-256 or a PDF upload, an optional document type and a private title up to 120 characters. Use the ID alone to resume.",
      400,
    );
  }
  await proveDocumentSender(context, presence, registration);
  const sandboxWorkspace =
    registration.kind === "sandbox-workspace"
      ? {
          organizationId: registration.organizationId,
          wallet: registration.wallet,
        }
      : undefined;
  const data = input.data;
  const row =
    "documentType" in data
      ? await reserveDocument(
          context.database,
          workspaceId,
          {
            requestId: data.requestId,
            documentType: data.documentType,
            ...("pdfBase64" in data
              ? { upload: decodeDocumentUpload(data.pdfBase64) }
              : { fileSha256: data.fileSha256 }),
            issuer: registration.name,
            privateTitle: data.privateTitle || undefined,
            wallet: registration.wallet,
            sandboxWorkspace,
          },
          context.now(),
        )
      : await readDocumentRequest(
          context.database,
          workspaceId,
          data.requestId,
        );
  if (!row || row.document_type === null) {
    throw new TenantError(
      "not_found",
      "This document request could not be found.",
      404,
    );
  }
  if (
    row.proof.issuer !== registration.name ||
    row.publishing_wallet !== registration.wallet ||
    row.proof.sandboxWorkspace?.organizationId !==
      sandboxWorkspace?.organizationId ||
    row.proof.sandboxWorkspace?.wallet !== sandboxWorkspace?.wallet
  ) {
    throw new TenantError(
      "forbidden",
      "This request belongs to a different issuing authority.",
      403,
    );
  }
  if (!row.anchor)
    await proveDocumentDomainAuthority(registration, context.now());
  const settled = await settleReservedIssuance(context, presence, row);
  return {
    ...documentStatus(row, settled?.anchor != null),
    ...(row.request_id !== data.requestId && {
      resumedFromRequestId: data.requestId,
    }),
  };
}

async function settleReservedIssuance(
  context: TenantContext,
  presence: SenderPresence,
  reserved: IssuanceJournalRow,
): Promise<IssuanceJournalRow | null> {
  if (reserved.anchor) return reserved;

  try {
    return await withIssuerLock(
      context.database,
      reserved.publishing_wallet,
      async (db) => {
        const row = await readReservedIssuance(
          db,
          reserved.workspace_id,
          reserved.request_id,
          reserved.network,
        );
        if (!row) {
          throw new TenantError(
            "not_found",
            "The issuance request could not be found.",
            404,
          );
        }
        if (!row.anchor) {
          await assertDocumentSourceCanDispatch(db, row);
          await settleNativeIssuance(context, presence, db, row);
        }
        return row;
      },
    );
  } catch (error) {
    if (error instanceof TenantError && error.code === "dual_uncertain") {
      return null;
    }
    throw error;
  }
}
