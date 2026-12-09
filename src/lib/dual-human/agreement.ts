import { readDocumentPackage, type WorkspaceDocumentPackage } from "../dual-tenant/package-proof.ts";
import type { DbExecutor } from "../db/connection.ts";
import {
  CONSENT_STATEMENT,
  ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
} from "../electronic-records-disclosure.ts";
import { computeAuditRowHash } from "../services/audit.ts";
import {
  DUAL_HUMAN_SLOTS,
  DUAL_SNAPSHOT_SCHEMA,
  DualHumanError,
  type DualHumanSlot,
} from "./protocol.ts";
import { isPlainObject, sha256Hex } from "./snapshot.ts";

// What the agreement is, read from the app's own tables: the frozen manifest
// (who signs what, in which order, on which document, under which consent
// terms) and each signer's private evidence (the verification, consent and
// signature events the app recorded for them). Both stay private. Only their
// SHA-256 goes into a public snapshot, and each carries a random salt so the
// hash says nothing about names or email addresses.

/** The app source this integration was written against. */
export const UPSTREAM_COMMIT = "1df503d85e4ae1da2ec8b7ed970119c5e6038516";

export const MANIFEST_KIND = "dual-human-agreement-manifest";
export const EVIDENCE_KIND = "dual-human-signer-evidence";
export const DOCUMENT_VERSION = 1;

export type AgreementEnvelope = {
  documentPackage?: WorkspaceDocumentPackage | null;
  completedAt: number | null;
  id: string;
  pageCount: number;
  part11: boolean;
  sentAt: number | null;
  signatureLevel: string;
  signatureProvider?: string | null;
  signedPdfKey: string | null;
  signedPdfSha256: string | null;
  sourcePdfFilename: string;
  sourcePdfHash: string;
  sourcePdfKey: string;
  sourcePdfSizeBytes: number;
  status: string;
  title: string;
  userId: string;
};

export type AgreementSigner = {
  consentedAt: number | null;
  email: string;
  hasAccessCode: boolean;
  id: string;
  name: string;
  requireEmailCode: boolean;
  signOrder: number;
  signedAt: number | null;
  signingWalletAddress?: string | null;
  walletConsentSha256?: string | null;
  status: string;
};

export type AgreementField = {
  checked: boolean | null;
  groupId: string | null;
  height: number;
  id: string;
  imageKey: string | null;
  inputMethod: string | null;
  label: string | null;
  options: string[] | null;
  page: number;
  required: boolean;
  signerId: string;
  submittedAt: number | null;
  type: string;
  value: string | null;
  width: number;
  x: number;
  y: number;
};

export type AgreementPage = {
  heightPt: number;
  pageNumber: number;
  widthPt: number;
};

export type AgreementFacts = {
  copyRecipients: number;
  envelope: AgreementEnvelope;
  fields: AgreementField[];
  pages: AgreementPage[];
  /** The people who sign, in signing order. */
  signers: AgreementSigner[];
};

/** Everything the manifest and the evidence are built from, as it is now. */
export async function readAgreementFacts(
  envelopeId: string,
  database: DbExecutor,
): Promise<AgreementFacts | null> {
  const envelope = (
    await database.query<AgreementEnvelope>(
      `
        SELECT
          id,
          user_id AS "userId",
          title,
          status,
          source_pdf_key AS "sourcePdfKey",
          source_pdf_filename AS "sourcePdfFilename",
          source_pdf_size_bytes AS "sourcePdfSizeBytes",
          page_count AS "pageCount",
          source_pdf_hash AS "sourcePdfHash",
          to_jsonb(envelopes) -> 'tenant_document_package' AS "documentPackage",
          part11,
          signature_level AS "signatureLevel",
          signature_provider AS "signatureProvider",
          signed_pdf_key AS "signedPdfKey",
          signed_pdf_sha256 AS "signedPdfSha256",
          sent_at AS "sentAt",
          completed_at AS "completedAt"
        FROM envelopes
        WHERE id = $1
      `,
      [envelopeId],
    )
  ).rows[0];

  if (!envelope) {
    return null;
  }

  const pages = (
    await database.query<AgreementPage>(
      `
        SELECT
          page_number AS "pageNumber",
          width_pt AS "widthPt",
          height_pt AS "heightPt"
        FROM envelope_pages
        WHERE envelope_id = $1
        ORDER BY page_number ASC
      `,
      [envelopeId],
    )
  ).rows;
  const people = (
    await database.query<AgreementSigner & { role: string }>(
      `
        SELECT
          id,
          name,
          email,
          sign_order AS "signOrder",
          status,
          role,
          require_email_code AS "requireEmailCode",
          (access_code_hash IS NOT NULL) AS "hasAccessCode",
          signed_at AS "signedAt",
          consented_at AS "consentedAt",
          to_jsonb(s)->>'signing_wallet_address' AS "signingWalletAddress",
          to_jsonb(s)->>'wallet_consent_sha256' AS "walletConsentSha256"
        FROM signers s
        WHERE envelope_id = $1
        ORDER BY sign_order ASC, id ASC
      `,
      [envelopeId],
    )
  ).rows;
  const fields = (
    await database.query<AgreementField>(
      `
        SELECT
          id,
          signer_id AS "signerId",
          type,
          page,
          x,
          y,
          width,
          height,
          required,
          label,
          options,
          group_id AS "groupId",
          input_method AS "inputMethod",
          value,
          image_key AS "imageKey",
          checked,
          submitted_at AS "submittedAt"
        FROM fields
        WHERE envelope_id = $1
        ORDER BY page ASC, y ASC, x ASC, id ASC
      `,
      [envelopeId],
    )
  ).rows;

  return {
    copyRecipients: people.filter((person) => person.role !== "signer").length,
    envelope: {
      ...envelope,
      pageCount: Number(envelope.pageCount),
      sourcePdfSizeBytes: Number(envelope.sourcePdfSizeBytes),
    },
    fields,
    pages,
    signers: people
      .filter((person) => person.role === "signer")
      .map((person) => ({
        consentedAt: person.consentedAt,
        email: person.email,
        hasAccessCode: person.hasAccessCode,
        id: person.id,
        name: person.name,
        requireEmailCode: person.requireEmailCode,
        signOrder: person.signOrder,
        signedAt: person.signedAt,
        signingWalletAddress: person.signingWalletAddress,
        walletConsentSha256: person.walletConsentSha256,
        status: person.status,
      })),
  };
}

const decimal = (value: number, digits: number) =>
  Number(value).toFixed(digits);

type ManifestField = {
  group_id: string | null;
  height: string;
  index: number;
  label: string | null;
  options: string[] | null;
  page: number;
  required: boolean;
  type: string;
  width: string;
  x: string;
  y: string;
};

/**
 * A signer's fields in one fixed order that does not depend on row ids:
 * a draft saved again gets new ids, and is still the same agreement.
 */
export function orderedSignerFields(
  facts: AgreementFacts,
  signerId: string,
): AgreementField[] {
  const key = (field: AgreementField) =>
    [
      String(field.page).padStart(6, "0"),
      decimal(field.y, 6),
      decimal(field.x, 6),
      field.type,
      decimal(field.width, 6),
      decimal(field.height, 6),
      field.label ?? "",
      field.groupId ?? "",
    ].join("|");

  return facts.fields
    .filter((field) => field.signerId === signerId)
    .sort((left, right) => {
      const a = key(left);
      const b = key(right);

      return a < b ? -1 : a > b ? 1 : 0;
    });
}

function manifestFields(
  facts: AgreementFacts,
  signerId: string,
): ManifestField[] {
  return orderedSignerFields(facts, signerId).map((field, index) => ({
    group_id: field.groupId ?? null,
    height: decimal(field.height, 6),
    index: index + 1,
    label: field.label ?? null,
    options: field.options ?? null,
    page: field.page,
    required: field.required,
    type: field.type,
    width: decimal(field.width, 6),
    x: decimal(field.x, 6),
    y: decimal(field.y, 6),
  }));
}

/**
 * Why this envelope cannot be the agreement of this mode, if anything: it
 * must be a plain two-signer envelope, both signers confirming their email
 * address with a one-time code, with the exact title.
 */
export function agreementProblems(
  facts: AgreementFacts,
  expected: { title: string },
): string[] {
  const problems: string[] = [];
  const { envelope, signers } = facts;

  if (envelope.title !== expected.title) {
    problems.push(`the title must be exactly "${expected.title}"`);
  }

  if (envelope.signatureLevel !== "simple") {
    problems.push("the envelope must use simple signatures");
  }

  if (envelope.part11) {
    problems.push("the envelope must not be a Part 11 record");
  }

  if (!/^[0-9a-f]{64}$/.test(envelope.sourcePdfHash)) {
    problems.push("the source document has no SHA-256 on record");
  }

  if (facts.copyRecipients !== 0) {
    problems.push("the envelope must have no copy recipients");
  }

  if (signers.length !== DUAL_HUMAN_SLOTS.length) {
    problems.push(
      "the envelope must have exactly two signers: the supplier first, then the buyer",
    );
  } else {
    for (const [index, signer] of signers.entries()) {
      const slot = DUAL_HUMAN_SLOTS[index];

      if (signer.signOrder !== index + 1) {
        problems.push(`the ${slot} must sign in position ${String(index + 1)}`);
      }

      if (!signer.requireEmailCode) {
        problems.push(
          `the ${slot} must be asked to confirm their email address with a code`,
        );
      }

      if (
        !facts.fields.some(
          (field) => field.signerId === signer.id && field.type === "signature",
        )
      ) {
        problems.push(`the ${slot} needs a Signature field`);
      }
    }

    if (
      signers[0] &&
      signers[1] &&
      signers[0].email.toLowerCase() === signers[1].email.toLowerCase()
    ) {
      problems.push("the supplier and the buyer must be different people");
    }
  }

  const signerIds = new Set(signers.map((signer) => signer.id));

  if (facts.fields.some((field) => !signerIds.has(field.signerId))) {
    problems.push("every field must belong to one of the two signers");
  }

  return problems;
}

/**
 * The frozen, ordered manifest. Built from the prepared draft before it is
 * sent, and built again (with the same salt) at send and at each
 * attestation: the bytes must come out identical, or the agreement is not
 * the one that was minted.
 */
export function buildManifest(
  facts: AgreementFacts,
  input: { businessRef: string; salt: string },
): Record<string, unknown> {
  return {
    kind: MANIFEST_KIND,
    version: DOCUMENT_VERSION,
    schema: DUAL_SNAPSHOT_SCHEMA,
    business_ref: input.businessRef,
    salt: input.salt,
    application: {
      name: "SignuDoc",
      upstream_commit: UPSTREAM_COMMIT,
    },
    consent: {
      disclosure_version: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
      statement_sha256: sha256Hex(CONSENT_STATEMENT),
    },
    envelope: {
      id: facts.envelope.id,
      part11: facts.envelope.part11,
      signature_level: facts.envelope.signatureLevel,
      title: facts.envelope.title,
    },
    source: {
      ...(facts.envelope.documentPackage
        ? {
            document_package: readDocumentPackage(
              facts.envelope.documentPackage,
              facts.envelope.sourcePdfHash,
              facts.envelope.pageCount,
            ),
          }
        : {}),
      filename: facts.envelope.sourcePdfFilename,
      page_count: facts.envelope.pageCount,
      pages: facts.pages.map((page) => ({
        height_pt: decimal(page.heightPt, 3),
        number: page.pageNumber,
        width_pt: decimal(page.widthPt, 3),
      })),
      sha256: facts.envelope.sourcePdfHash,
      size_bytes: facts.envelope.sourcePdfSizeBytes,
    },
    signers: facts.signers.map((signer, index) => ({
      access_code: signer.hasAccessCode,
      email: signer.email,
      fields: manifestFields(facts, signer.id),
      name: signer.name,
      order: signer.signOrder,
      require_email_code: signer.requireEmailCode,
      slot: DUAL_HUMAN_SLOTS[index] ?? `signer-${String(index + 1)}`,
    })),
    copy_recipients: facts.copyRecipients,
  };
}

// ---------------------------------------------------------------- evidence

export type ChainedAuditEvent = {
  actorEmail: string | null;
  actorType: string;
  createdAt: number;
  envelopeId: string;
  event: string;
  id: string;
  ipAddress: string | null;
  metadata: Record<string, unknown> | null;
  prevHash: string | null;
  rowHash: string | null;
  sequence: number | null;
  userAgent: string | null;
};

/**
 * The envelope's audit events in chain order, checked link by link the way
 * the app's own verification does. Throws when the chain does not hold.
 */
export async function readVerifiedAuditChain(
  envelopeId: string,
  database: DbExecutor,
): Promise<ChainedAuditEvent[]> {
  const events = (
    await database.query<ChainedAuditEvent>(
      `
        SELECT
          id,
          envelope_id AS "envelopeId",
          event,
          actor_type AS "actorType",
          actor_email AS "actorEmail",
          ip_address AS "ipAddress",
          user_agent AS "userAgent",
          metadata,
          created_at AS "createdAt",
          sequence,
          prev_hash AS "prevHash",
          row_hash AS "rowHash"
        FROM audit_events
        WHERE envelope_id = $1
        ORDER BY sequence ASC NULLS FIRST, created_at ASC, id ASC
      `,
      [envelopeId],
    )
  ).rows.map((row) => ({ ...row, createdAt: Number(row.createdAt) }));
  let previousHash: string | null = null;

  for (const [index, event] of events.entries()) {
    const { prevHash, rowHash, ...fields } = event;

    if (
      event.sequence !== index + 1 ||
      prevHash !== previousHash ||
      rowHash === null ||
      rowHash !==
        computeAuditRowHash(
          previousHash,
          fields as Parameters<typeof computeAuditRowHash>[1],
        )
    ) {
      throw new DualHumanError(
        "AUDIT_CHAIN_BROKEN",
        `The envelope's audit chain does not verify at event ${String(index + 1)}. Nothing was attested.`,
      );
    }

    previousHash = rowHash;
  }

  return events;
}

const eventRef = (event: ChainedAuditEvent) => ({
  at: event.createdAt,
  audit_event_id: event.id,
  audit_row_hash: event.rowHash,
  audit_sequence: event.sequence,
});

function metadataOf(event: ChainedAuditEvent): Record<string, unknown> {
  return isPlainObject(event.metadata) ? event.metadata : {};
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export type SignerEvidenceInput = {
  businessRef: string;
  events: readonly ChainedAuditEvent[];
  facts: AgreementFacts;
  /** SHA-256 of each drawn signature image, by field id. */
  imageHashes?: ReadonlyMap<string, string>;
  manifestSha256: string;
  /** The supplier's evidence hash for the buyer; "" for the supplier. */
  predecessorSha256: string;
  salt: string;
  slot: DualHumanSlot;
};

/**
 * A signer's private evidence, built only from a verified submission: the
 * signer has signed, and the audit chain shows, in this order and after
 * their turn began, the email code accepted, the consent to these exact
 * terms, and the signature. Throws with every reason when that is not so.
 */
export function buildSignerEvidence(
  input: SignerEvidenceInput,
): Record<string, unknown> {
  return buildSignerEvidenceAt({
    ...input,
    index: DUAL_HUMAN_SLOTS.indexOf(input.slot),
    label: input.slot,
  });
}

/**
 * The same for the signer at `index` in signing order (from 0), named
 * `label` in its reasons and in its `slot`. Their turn begins with the
 * envelope being sent (the first signer) or with the signature before theirs.
 *
 * `turnStart: "sent"` is for signers who were all given their turn at once
 * when the envelope was sent, and sign in any order (a Dual workspace's
 * parallel agreement): each one's turn begins with the envelope being sent,
 * whoever signed before them. Every other caller keeps the rule above.
 */
export function buildSignerEvidenceAt(
  input: Omit<SignerEvidenceInput, "slot"> & {
    index: number;
    label: string;
    turnStart?: "sent";
    turnStartPosition?: number;
  },
): Record<string, unknown> {
  const { events, facts } = input;
  const slot = input.label;
  const slotIndex = input.index;
  const signer = facts.signers[slotIndex];
  const problems: string[] = [];

  if (!signer) {
    throw new DualHumanError(
      "EVIDENCE_NOT_READY",
      `The agreement has no ${slot}.`,
    );
  }

  if (signer.status !== "signed" || signer.signedAt === null) {
    throw new DualHumanError(
      "EVIDENCE_NOT_READY",
      `The ${slot} has not signed yet.`,
    );
  }

  const own = events.filter(
    (event) =>
      event.actorType === "signer" && metadataOf(event).signerId === signer.id,
  );
  const signedEvents = own.filter((event) => event.event === "signed");
  const signed = signedEvents[0];

  if (signedEvents.length !== 1 || !signed) {
    problems.push(
      `expected exactly one signed event for the ${slot}, found ${String(signedEvents.length)}`,
    );
  }

  // Their turn begins with the envelope being sent (supplier) or with the
  // signature before theirs (buyer); for signers invited all at once, with
  // the envelope being sent.
  const turnStart =
    slotIndex === 0 || input.turnStart === "sent"
      ? events.find((event) => event.event === "sent")
      : events.find(
          (event) =>
            event.event === "signed" &&
            metadataOf(event).signerId === facts.signers[(input.turnStartPosition ?? slotIndex) - 1]?.id,
        );

  if (!turnStart) {
    problems.push(`the start of the ${slot}'s turn is not in the audit chain`);
  }

  const before = (event: ChainedAuditEvent, limit?: ChainedAuditEvent) =>
    limit !== undefined && (event.sequence ?? 0) < (limit.sequence ?? 0);
  const consented = own.findLast(
    (event) => event.event === "consented" && before(event, signed),
  );
  const verified = own.findLast(
    (event) =>
      event.event === "verified" &&
      metadataOf(event).method === "email_code" &&
      before(event, consented),
  );

  if (!consented) {
    problems.push("no consent was recorded before the signature");
  } else {
    const metadata = metadataOf(consented);

    if (metadata.disclosureVersion !== ELECTRONIC_RECORDS_DISCLOSURE_VERSION) {
      problems.push("the consent is to a different disclosure version");
    }

    if (metadata.statement !== CONSENT_STATEMENT) {
      problems.push("the consent is to a different statement");
    }
  }

  if (!verified) {
    problems.push(
      "no accepted email code was recorded before the consent and the signature",
    );
  } else if (turnStart && !before(turnStart, verified)) {
    problems.push("the email code was accepted before the signer's turn began");
  }

  const authMethods = signed ? stringList(metadataOf(signed).authMethods) : [];

  if (signed && !authMethods.includes("email_code")) {
    problems.push("the signature was not made after an email code check");
  }

  if (signed && signed.createdAt !== signer.signedAt) {
    problems.push(
      "the signed event and the signer row disagree about the time",
    );
  }

  const fields = orderedSignerFields(facts, signer.id).map((field, index) => {
    if (field.required && field.submittedAt === null) {
      problems.push(`required field ${String(index + 1)} was not submitted`);
    }

    const imageSha256 = field.imageKey
      ? (input.imageHashes?.get(field.id) ?? null)
      : null;

    if (field.imageKey && !imageSha256) {
      problems.push(`the drawn image of field ${String(index + 1)} is missing`);
    }

    return {
      checked: field.checked,
      image_sha256: imageSha256,
      index: index + 1,
      input_method: field.inputMethod,
      submitted_at: field.submittedAt,
      type: field.type,
      value: field.value,
    };
  });

  if (
    !fields.some((field) => field.type === "signature" && field.submitted_at)
  ) {
    problems.push("no signature field was submitted");
  }

  if (problems.length > 0 || !signed || !consented || !verified) {
    throw new DualHumanError(
      "EVIDENCE_INVALID",
      `The ${slot}'s submission cannot be attested: ${problems.join("; ")}.`,
    );
  }

  return {
    kind: EVIDENCE_KIND,
    version: DOCUMENT_VERSION,
    business_ref: input.businessRef,
    salt: input.salt,
    slot,
    order: signer.signOrder,
    decision: "signed",
    envelope_id: facts.envelope.id,
    manifest_sha256: input.manifestSha256,
    predecessor_evidence_sha256: input.predecessorSha256,
    signer: { email: signer.email, name: signer.name },
    verification: {
      ...eventRef(verified),
      method: "email_code",
    },
    consent: {
      ...eventRef(consented),
      disclosure_version: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
      statement_sha256: sha256Hex(CONSENT_STATEMENT),
    },
    signature: {
      ...eventRef(signed),
      auth_methods: authMethods,
      signature_methods: stringList(metadataOf(signed).signatureMethods),
      ...(typeof metadataOf(signed).presentedViewSha256 === "string"
        ? { browser_presented_view_sha256: metadataOf(signed).presentedViewSha256 } : {}),
    },
    fields,
    audit_events: own
      .filter((event) => !before(signed, event))
      .map((event) => ({ ...eventRef(event), event: event.event })),
  };
}
