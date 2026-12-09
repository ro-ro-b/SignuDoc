import { walletConsentNetwork } from "./wallet-participation.ts";
import { SMART_DEMO_ID, SMART_DEMO_POLICY, SMART_DEMO_NAME, validDemoSessions, matchesDemoGuest } from "../services/smart-id-demo.ts";
import {
  frozenIntegrationOrigin,
  readIntegrationOrigin,
  type IntegrationOrigin,
} from "./integration-origin.ts";
import { predecessorOf } from "../dual-contracts/successor-pointer.ts";
import { verifyHubspotDraft } from "../hubspot/origin.ts";
import { readPaymentTerms, type PaymentTerms } from "../payments/terms.ts";
import { frozenIntakeOrigin, readIntakeOrigin, type IntakeOrigin } from "./intake-origin.ts";
import { findSignatures } from "../services/pdf-incremental.ts";
import { certificateMatchesName, checkSignerSignature } from "../services/signer-cms.ts";
import { envelopeAssurance, frozenAssurance } from "./assurance.ts";
import { frozenAgreementType, type AgreementType } from "./agreement-type.ts";
import { assignedWallets, frozenWallets } from "./wallet-participation.ts";
import { verifyWalletConsent } from "./wallet-consent.ts";
import { frozenCorrectionOf } from "./correction-pointer.ts";
import { randomBytes } from "node:crypto";

import type { DbExecutor } from "../db/connection.ts";
import {
  buildManifest,
  buildSignerEvidence,
  buildSignerEvidenceAt,
  orderedSignerFields,
  readAgreementFacts,
  readVerifiedAuditChain,
  type AgreementFacts,
} from "../dual-human/agreement.ts";
import { DualHumanError } from "../dual-human/protocol.ts";
import { findChoiceFieldProblem } from "../field-choices.ts";
import type { StorageService } from "../services/storage.ts";
import { frozenRoutingDecision, routingForDecision, type RoutingDecision } from "./conditional-routing.ts";
import {
  routingPredecessor,
  signedStageOf,
  TENANT_GUEST_SLOTS,
  TENANT_SNAPSHOT_SCHEMA,
  TENANT_V2_MAX_SIGNERS,
  TENANT_V2_POLICY,
  TENANT_V2_SNAPSHOT_SCHEMA,
  TenantError,
  tenantRecordOf,
  type TenantGuestSlot,
  type TenantRouting,
} from "./protocol.ts";
import { documentBytes, isPlainObject, sha256Hex } from "./snapshot.ts";
import type { TenantAgreement, TenantInvitation } from "./store.ts";

// What an agreement is, read from the app's own tables. The private
// documents are built by the same code as the pilot's (src/lib/dual-human/
// agreement.ts: the frozen manifest, and each signer's evidence proven from
// the envelope's verified audit chain: the email code accepted, then consent
// to the exact disclosure, then the signature, in that order and inside the
// signer's turn), labelled for this convention. They stay private; only
// their SHA-256 is public, and each carries a random salt.

export const TENANT_MANIFEST_KIND = "signudoc-tenant-agreement-manifest";
export const TENANT_EVIDENCE_KIND = "signudoc-tenant-signer-evidence";

/** Why the envelope cannot be recorded as a tenant agreement, if anything. */
export function tenantAgreementProblems(facts: AgreementFacts): string[] {
  const problems: string[] = [];
  const { envelope, signers } = facts;

  if (envelope.signatureLevel !== "simple") {
    problems.push("the agreement must use simple signatures");
  }

  if (envelope.part11) {
    problems.push("the agreement must not be a Part 11 record");
  }

  if (!/^[0-9a-f]{64}$/.test(envelope.sourcePdfHash)) {
    problems.push("the document has no SHA-256 on record");
  }

  if (facts.copyRecipients !== 0) {
    problems.push("the agreement must have no copy recipients");
  }

  if (signers.length !== TENANT_GUEST_SLOTS.length) {
    problems.push("the agreement must have exactly two guests");
  } else {
    for (const [index, signer] of signers.entries()) {
      const slot = TENANT_GUEST_SLOTS[index];

      if (signer.signOrder !== index + 1) {
        problems.push(`the ${slot} guest must sign in position ${String(index + 1)}`);
      }

      if (!signer.requireEmailCode) {
        problems.push(
          `the ${slot} guest must confirm their email address with a code`,
        );
      }

      if (
        !facts.fields.some(
          (field) => field.signerId === signer.id && field.type === "signature",
        )
      ) {
        problems.push(`the ${slot} guest needs a Signature field`);
      }
    }

    if (
      signers[0]!.email.toLowerCase() === signers[1]!.email.toLowerCase()
    ) {
      problems.push("the two guests must be different people");
    }
  }

  const signerIds = new Set(signers.map((signer) => signer.id));

  if (facts.fields.some((field) => !signerIds.has(field.signerId))) {
    problems.push("every field must belong to one of the two guests");
  }

  // As for sending any envelope: a draft may hold a dropdown short of
  // choices or a radio button on its own, but it is not recorded so.
  const choice = findChoiceFieldProblem(facts.fields);

  if (choice) {
    const index = signers.findIndex((signer) => signer.id === choice.signerId);
    const whose = index === -1 ? "a" : `the ${TENANT_GUEST_SLOTS[index] ?? "other"} guest's`;

    problems.push(
      choice.kind === "dropdown_options"
        ? `${whose} dropdown needs at least two choices`
        : `${whose} radio button needs another in its group, or to be removed`,
    );
  }

  return problems;
}

/**
 * owner-update-v2: why the envelope cannot be recorded, if anything. The
 * same rules for 1 to 10 guests, each in their own position, and (once
 * recorded) exactly as many guests as were frozen.
 */
export function tenantV2AgreementProblems(
  facts: AgreementFacts,
  frozenCount?: number,
): string[] {
  const problems: string[] = [];
  const { envelope, signers } = facts;

  try {
    const policy = envelopeAssurance(envelope.signatureLevel, envelope.signatureProvider);
    if (policy === SMART_DEMO_POLICY && (signers.length !== 1 || !matchesDemoGuest(signers[0]!.name))) {
      problems.push("Smart-ID Demo requires one guest named OK TEST");
    }
  } catch {
    problems.push("the signing certificate policy is unsupported");
  }

  if (envelope.part11) {
    problems.push("the agreement must not be a Part 11 record");
  }

  if (!/^[0-9a-f]{64}$/.test(envelope.sourcePdfHash)) {
    problems.push("the document has no SHA-256 on record");
  }

  if (facts.copyRecipients !== 0) {
    problems.push("the agreement must have no copy recipients");
  }

  if (signers.length < 1 || signers.length > TENANT_V2_MAX_SIGNERS) {
    problems.push(
      `the agreement must have between 1 and ${String(TENANT_V2_MAX_SIGNERS)} guests`,
    );
  }

  if (frozenCount !== undefined && signers.length !== frozenCount) {
    problems.push(
      `the agreement must have the ${String(frozenCount)} guests it was recorded with`,
    );
  }

  for (const [index, signer] of signers.entries()) {
    const position = index + 1;

    if (signer.signOrder !== position) {
      problems.push(`guest ${String(position)} must sign in position ${String(position)}`);
    }

    if (!signer.requireEmailCode) {
      problems.push(
        `guest ${String(position)} must confirm their email address with a code`,
      );
    }

    if (
      !facts.fields.some(
        (field) => field.signerId === signer.id && field.type === "signature",
      )
    ) {
      problems.push(`guest ${String(position)} needs a Signature field`);
    }
  }

  const addresses = new Set(
    signers.map((signer) => signer.email.trim().toLowerCase()),
  );

  if (addresses.size !== signers.length) {
    problems.push("every guest must be a different person");
  }

  const signerIds = new Set(signers.map((signer) => signer.id));

  if (facts.fields.some((field) => !signerIds.has(field.signerId))) {
    problems.push("every field must belong to one of the guests");
  }

  const choice = findChoiceFieldProblem(facts.fields);

  if (choice) {
    const index = signers.findIndex((signer) => signer.id === choice.signerId);
    const whose = index === -1 ? "a" : `guest ${String(index + 1)}'s`;

    problems.push(
      choice.kind === "dropdown_options"
        ? `${whose} dropdown needs at least two choices`
        : `${whose} radio button needs another in its group, or to be removed`,
    );
  }

  return problems;
}

/** The workspace owner approves or rejects on Dual. */
export const TENANT_APPROVAL_POLICY = "owner-v1";
/** One named, accepted member of the organization approves or rejects on Dual. */
export const TENANT_MEMBER_APPROVAL_POLICY = "member-v1";
/**
 * An ordered route of 2 to 5 distinct approvers decides on Dual, one step
 * after another: accepted members and, at most once, the workspace owner.
 */
export const TENANT_ROUTE_APPROVAL_POLICY = "route-v1";
export const TENANT_APPROVAL_ROUTE_MIN_STEPS = 2;
export const TENANT_APPROVAL_ROUTE_MAX_STEPS = 5;

/**
 * One step of an approval route: the workspace owner, or one accepted member
 * by their Dual wallet and membership. Never their email.
 */
export type TenantApprovalRouteStep =
  | { kind: "owner" }
  | { kind: "member"; memberId: string; walletId: string };

/**
 * A draft's approval setting (dual_tenant_approvals), seeded with the draft
 * from an approval template and frozen into its manifest at Record on Dual:
 * the template's identity and version digest, and the policy. A named
 * approval also freezes the member chosen: their Dual wallet and membership.
 * A route freezes every step, in order.
 */
export type TenantApprovalSetting =
  | { policy: typeof TENANT_APPROVAL_POLICY; templateSha256: string }
  | {
      approverMemberId: string;
      approverWalletId: string;
      policy: typeof TENANT_MEMBER_APPROVAL_POLICY;
      templateSha256: string;
    }
  | {
      policy: typeof TENANT_ROUTE_APPROVAL_POLICY;
      route: TenantApprovalRouteStep[];
      templateSha256: string;
    };

export type TenantRouteApprovalSetting = Extract<
  TenantApprovalSetting,
  { policy: typeof TENANT_ROUTE_APPROVAL_POLICY }
>;

const DIGEST = /^[0-9a-f]{64}$/;
const DUAL_REF = /^[A-Za-z0-9_-]{1,128}$/;
const dualRef = (value: unknown): value is string =>
  typeof value === "string" && DUAL_REF.test(value);
const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join() === [...keys].sort().join();

/**
 * Whether a route is one: 2 to 5 steps, the owner at most once, and every
 * member once (by wallet and by membership).
 */
export function isApprovalRoute(
  route: readonly TenantApprovalRouteStep[],
): boolean {
  const members = route.filter((step) => step.kind === "member");

  return (
    route.length >= TENANT_APPROVAL_ROUTE_MIN_STEPS &&
    route.length <= TENANT_APPROVAL_ROUTE_MAX_STEPS &&
    route.length - members.length <= 1 &&
    new Set(members.map((step) => step.walletId)).size === members.length &&
    new Set(members.map((step) => step.memberId)).size === members.length
  );
}

/**
 * A route as a frozen manifest names it: [{"kind": "owner"} |
 * {"kind": "member", "approver_wallet_id", "approver_member_id"}], exactly
 * those keys. Null for anything else.
 */
function manifestRouteOf(value: unknown): TenantApprovalRouteStep[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const route: TenantApprovalRouteStep[] = [];

  for (const step of value) {
    if (isPlainObject(step) && step.kind === "owner" && hasExactKeys(step, ["kind"])) {
      route.push({ kind: "owner" });
    } else if (
      isPlainObject(step) &&
      step.kind === "member" &&
      hasExactKeys(step, ["approver_member_id", "approver_wallet_id", "kind"]) &&
      dualRef(step.approver_wallet_id) &&
      dualRef(step.approver_member_id)
    ) {
      route.push({
        kind: "member",
        memberId: step.approver_member_id,
        walletId: step.approver_wallet_id,
      });
    } else {
      return null;
    }
  }

  return isApprovalRoute(route) ? route : null;
}

/** A route step as a template or a draft keeps it, with the label shown for it. */
export type KeptApprovalRouteStep =
  | { kind: "owner" }
  | { kind: "member"; label: string; memberId: string; walletId: string };

/**
 * A route as a template (dual_tenant_template_approval_routes) or a draft
 * (dual_tenant_approvals.approval_route) keeps it: [{"kind": "owner"} |
 * {"kind": "member", "wallet_id", "member_id", "label"}], as the database's
 * own check holds. Null for anything else.
 */
export function keptApprovalRouteOf(value: unknown): KeptApprovalRouteStep[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const route: KeptApprovalRouteStep[] = [];

  for (const step of value) {
    if (isPlainObject(step) && step.kind === "owner" && hasExactKeys(step, ["kind"])) {
      route.push({ kind: "owner" });
    } else if (
      isPlainObject(step) &&
      step.kind === "member" &&
      hasExactKeys(step, ["kind", "label", "member_id", "wallet_id"]) &&
      dualRef(step.wallet_id) &&
      dualRef(step.member_id) &&
      typeof step.label === "string" &&
      step.label.length >= 3 &&
      step.label.length <= 320
    ) {
      route.push({
        kind: "member",
        label: step.label,
        memberId: step.member_id,
        walletId: step.wallet_id,
      });
    } else {
      return null;
    }
  }

  return isApprovalRoute(route) ? route : null;
}

/** A kept route's identities, its labels set aside. */
export const approvalRouteIdentity = (
  route: readonly KeptApprovalRouteStep[],
): TenantApprovalRouteStep[] =>
  route.map((step) =>
    step.kind === "owner"
      ? { kind: "owner" }
      : { kind: "member", memberId: step.memberId, walletId: step.walletId },
  );

/** The JSON a template or a draft keeps for a route (keptApprovalRouteOf reads it back). */
export const keptApprovalRouteJson = (route: readonly KeptApprovalRouteStep[]) =>
  route.map((step) =>
    step.kind === "owner"
      ? { kind: "owner" }
      : {
          kind: "member",
          label: step.label,
          member_id: step.memberId,
          wallet_id: step.walletId,
        },
  );

export const sameApprovalRoute = (
  a: readonly TenantApprovalRouteStep[],
  b: readonly TenantApprovalRouteStep[],
) =>
  a.length === b.length &&
  a.every((step, index) => {
    const other = b[index]!;

    return step.kind === "owner"
      ? other.kind === "owner"
      : other.kind === "member" &&
          other.walletId === step.walletId &&
          other.memberId === step.memberId;
  });

/**
 * What every step's decision on Dual commits to of the whole route: its
 * steps in order, salted with the agreement's business reference, so the
 * public record names no wallet or membership in the clear. The signing
 * gate (store.ts) computes the same in SQL from the frozen manifest.
 */
export function approvalRouteSha256(
  businessRef: string,
  route: readonly TenantApprovalRouteStep[],
): string {
  return sha256Hex(
    Buffer.from(
      `${businessRef}:${TENANT_ROUTE_APPROVAL_POLICY}:${route
        .map((step) =>
          step.kind === "owner"
            ? "owner"
            : `member:${step.walletId}:${step.memberId}`,
        )
        .join("|")}`,
    ),
  );
}

const approvalSettingOf = (
  value: {
    approver_member_id?: unknown;
    approver_wallet_id?: unknown;
    policy?: unknown;
    template_sha256?: unknown;
  },
  /** How the route is read where one is named: a manifest's, or a draft's. */
  routeOf: () => TenantApprovalRouteStep[] | null,
): TenantApprovalSetting | null => {
  if (typeof value.template_sha256 !== "string" || !DIGEST.test(value.template_sha256)) {
    return null;
  }

  if (value.policy === TENANT_APPROVAL_POLICY) {
    return value.approver_wallet_id == null && value.approver_member_id == null
      ? { policy: TENANT_APPROVAL_POLICY, templateSha256: value.template_sha256 }
      : null;
  }

  if (value.policy === TENANT_ROUTE_APPROVAL_POLICY) {
    const route =
      value.approver_wallet_id == null && value.approver_member_id == null
        ? routeOf()
        : null;

    return route
      ? {
          policy: TENANT_ROUTE_APPROVAL_POLICY,
          route,
          templateSha256: value.template_sha256,
        }
      : null;
  }

  return value.policy === TENANT_MEMBER_APPROVAL_POLICY &&
    typeof value.approver_wallet_id === "string" &&
    DUAL_REF.test(value.approver_wallet_id) &&
    typeof value.approver_member_id === "string" &&
    DUAL_REF.test(value.approver_member_id)
    ? {
        approverMemberId: value.approver_member_id,
        approverWalletId: value.approver_wallet_id,
        policy: TENANT_MEMBER_APPROVAL_POLICY,
        templateSha256: value.template_sha256,
      }
    : null;
};

/** The approval object a manifest names: owner-v1 and member-v1 exactly as before. */
function manifestApproval(setting: TenantApprovalSetting) {
  switch (setting.policy) {
    case TENANT_APPROVAL_POLICY:
      return { policy: setting.policy, template_sha256: setting.templateSha256 };
    case TENANT_MEMBER_APPROVAL_POLICY:
      return {
        approver_member_id: setting.approverMemberId,
        approver_wallet_id: setting.approverWalletId,
        policy: setting.policy,
        template_sha256: setting.templateSha256,
      };
    case TENANT_ROUTE_APPROVAL_POLICY:
      // Identities only: a member's email is never frozen into the manifest.
      return {
        policy: setting.policy,
        route: setting.route.map((step) =>
          step.kind === "owner"
            ? { kind: "owner" }
            : {
                approver_member_id: step.memberId,
                approver_wallet_id: step.walletId,
                kind: "member",
              },
        ),
        template_sha256: setting.templateSha256,
      };
  }
}

/**
 * The approval a frozen manifest commits to, or null where it names none (as
 * every manifest made before). One it names but this app cannot read is
 * refused, never read as none.
 */
export function frozenApprovalOf(
  manifest: Uint8Array,
): TenantApprovalSetting | null {
  let parsed: unknown = null;

  try {
    parsed = JSON.parse(Buffer.from(manifest).toString("utf8"));
  } catch {
    // Unreadable: refused below.
  }

  if (isPlainObject(parsed) && !Object.hasOwn(parsed, "approval")) {
    return null;
  }

  const approval = isPlainObject(parsed) ? parsed.approval : null;
  const setting = isPlainObject(approval)
    ? approvalSettingOf(approval, () => manifestRouteOf(approval.route))
    : null;

  if (
    !setting ||
    !isPlainObject(approval) ||
    Object.keys(approval).sort().join() !==
      Object.keys(manifestApproval(setting)).sort().join()
  ) {
    throw new TenantError(
      "mismatch",
      "This agreement's approval setting is not one this version of the app can read. Nothing is sent or released for it.",
      409,
    );
  }

  return setting;
}

/** The draft's own approval setting, or null for every other draft. */
export async function readApprovalSetting(
  database: DbExecutor,
  envelopeId: string,
): Promise<TenantApprovalSetting | null> {
  // The route through to_jsonb, so this reads the same before its column
  // exists (…_dual_tenant_approval_route.sql): none.
  const row = (
    await database.query<{
      approval_route: unknown;
      approver_member_id: string | null;
      approver_wallet_id: string | null;
      policy: string;
      template_sha256: string;
    }>(
      `SELECT policy, template_sha256, approver_wallet_id, approver_member_id,
              to_jsonb(a) -> 'approval_route' AS approval_route
       FROM dual_tenant_approvals a WHERE envelope_id = $1`,
      [envelopeId],
    )
  ).rows[0];

  if (!row) {
    return null;
  }

  const setting = approvalSettingOf(row, () => {
    const kept = keptApprovalRouteOf(row.approval_route);

    return kept ? approvalRouteIdentity(kept) : null;
  });

  if (!setting) {
    throw new TenantError(
      "mismatch",
      "This draft's approval setting cannot be read. Nothing is recorded or sent for it.",
      409,
    );
  }

  return setting;
}

/**
 * owner-update-v2: the frozen manifest's exact bytes. The ordered guests,
 * each with their position, name, address and fields, and the document:
 * private, with a random salt; only its SHA-256 is on Dual.
 *
 * A parallel agreement's manifest also names its routing, so the issued
 * record commits to every guest being invited at Send. An ordered one names
 * none: exactly the bytes every manifest before had. Likewise only a draft
 * from an approval template names its approval; a release before this one
 * rebuilds such a manifest without it and so refuses to send it.
 */
export function tenantV2ManifestBytes(
  facts: AgreementFacts & { intakeOrigin?: IntakeOrigin; paymentTerms?: PaymentTerms; integrationOrigin?: IntegrationOrigin },
  input: {
    agreementType?: AgreementType;
    approval?: TenantApprovalSetting | null;
    intake?: IntakeOrigin;
    payment?: PaymentTerms;
    integration?: IntegrationOrigin;
    correction?: string;
    predecessor?: string;
    businessRef: string;
    organizationId: string;
    routing?: TenantRouting;
    routingDecision?: RoutingDecision;
    salt: string;
  },
): Buffer {
  const manifest = buildManifest(facts, {
    businessRef: input.businessRef,
    salt: input.salt,
  });
  const signers = Array.isArray(manifest.signers) ? manifest.signers : [];
  if (input.routingDecision && input.routing !== routingForDecision(input.routingDecision, facts.signers.length)) {
    throw new TenantError("mismatch", "The recorded groups differ from the conditional signing plan.", 409);
  }

  const integration = facts.integrationOrigin ?? input.integration;
  const intake = facts.intakeOrigin ?? input.intake;
  const payment = facts.paymentTerms ?? input.payment;
  const assurance = envelopeAssurance(facts.envelope.signatureLevel, facts.envelope.signatureProvider);
  const wallets = assignedWallets(facts.signers.map((signer) => signer.signingWalletAddress));
  if (assurance && input.routing && input.routing !== "ordered") {
    throw new TenantError("mismatch", "Certificate signatures must be made in order.", 409);
  }
  if (wallets && (assurance || (input.routing && input.routing !== "ordered"))) {
    throw new TenantError("mismatch", "Wallet consent requires ordered guests using ordinary electronic signatures.", 409);
  }
  return documentBytes({
    ...manifest,
    ...(intake ? { intake } : {}),
    ...(payment ? { payment } : {}),
    ...(assurance ? { signer_assurance: assurance } : {}),
    ...(wallets ? { participant_wallets: wallets } : {}),
    ...(integration ? { integration } : {}),
    ...(input.agreementType ? { agreement_type: input.agreementType } : {}),
    ...(input.predecessor ? { predecessor: input.predecessor } : {}),
    ...(input.correction ? { correction: input.correction } : {}),
    ...(input.approval ? { approval: manifestApproval(input.approval) } : {}),
    kind: TENANT_MANIFEST_KIND,
    organization_id: input.organizationId,
    policy: TENANT_V2_POLICY,
    ...(input.routing && input.routing !== "ordered" ? { routing: input.routing } : {}),
    ...(input.routingDecision ? { routing_decision: input.routingDecision } : {}),
    schema: TENANT_V2_SNAPSHOT_SCHEMA,
    signer_count: facts.signers.length,
    signers: signers.map((signer, index) =>
      isPlainObject(signer)
        ? { ...signer, position: index + 1, slot: undefined }
        : signer,
    ),
  });
}

/** The frozen manifest's exact bytes. Built again with the same salt, they must match. */
export function tenantManifestBytes(
  facts: AgreementFacts,
  input: { businessRef: string; organizationId: string; salt: string },
): Buffer {
  const manifest = buildManifest(facts, {
    businessRef: input.businessRef,
    salt: input.salt,
  });
  const signers = Array.isArray(manifest.signers) ? manifest.signers : [];

  return documentBytes({
    ...manifest,
    kind: TENANT_MANIFEST_KIND,
    organization_id: input.organizationId,
    schema: TENANT_SNAPSHOT_SCHEMA,
    signers: signers.map((signer, index) =>
      isPlainObject(signer)
        ? { ...signer, slot: TENANT_GUEST_SLOTS[index] ?? `guest-${String(index + 1)}` }
        : signer,
    ),
  });
}

export function newSalt(): string {
  return randomBytes(32).toString("hex");
}

export function manifestSalt(manifest: Buffer): string {
  const parsed: unknown = JSON.parse(manifest.toString("utf8"));
  const salt = isPlainObject(parsed) ? parsed.salt : null;

  if (typeof salt !== "string" || !/^[0-9a-f]{64}$/.test(salt)) {
    throw new TenantError(
      "mismatch",
      "The frozen manifest on record is not usable. Stop and investigate.",
      500,
    );
  }

  return salt;
}

export async function readFacts(
  database: DbExecutor,
  envelopeId: string,
): Promise<AgreementFacts & { intakeOrigin?: IntakeOrigin; paymentTerms?: PaymentTerms; integrationOrigin?: IntegrationOrigin }> {
  const facts = await readAgreementFacts(envelopeId, database);

  if (!facts) {
    throw new TenantError("not_found", "No such agreement.", 404);
  }

  await verifyHubspotDraft(database, facts);
  const intakeOrigin = await readIntakeOrigin(database, facts);
  const paymentTerms = await readPaymentTerms(database, facts);
  const integrationOrigin = await readIntegrationOrigin(database, facts);
  return {
    ...facts,
    ...(intakeOrigin ? { intakeOrigin } : {}),
    ...(integrationOrigin ? { integrationOrigin } : {}),
    paymentTerms,
  };
}

/**
 * Refuses unless the envelope, as the app holds it now, is byte for byte the
 * agreement frozen when it was recorded on Dual, by the rules of the
 * convention it was recorded under (its routing included: tenantRecordOf
 * refuses a draft whose routing is no longer the one frozen).
 */
export function assertManifestUnchanged(
  agreement: TenantAgreement,
  facts: AgreementFacts,
): void {
  const record = tenantRecordOf(agreement);
  const problems =
    record.version === 2
      ? tenantV2AgreementProblems(facts, record.signerCount)
      : tenantAgreementProblems(facts);

  if (problems.length > 0) {
    throw new TenantError(
      "mismatch",
      `The agreement no longer fits: ${problems.join("; ")}. Nothing was sent.`,
      409,
    );
  }

  const frozenPayment = JSON.parse(Buffer.from(agreement.manifest).toString("utf8")).payment as PaymentTerms | undefined;
  if (frozenPayment && "paymentTerms" in facts && !facts.paymentTerms) {
    throw new TenantError("mismatch", "The frozen payment terms could not be found.", 409);
  }
  const current = (
    record.version === 2 ? tenantV2ManifestBytes : tenantManifestBytes
  )(facts, {
    agreementType: frozenAgreementType(agreement.manifest),
    approval: frozenApprovalOf(agreement.manifest),
    intake: frozenIntakeOrigin(agreement.manifest),
    payment: frozenPayment,
    integration: frozenIntegrationOrigin(agreement.manifest),
    correction: frozenCorrectionOf(agreement.manifest),
    predecessor: predecessorOf(agreement.manifest),
    businessRef: agreement.businessRef,
    organizationId: agreement.organizationId,
    routing: record.routing,
    routingDecision: record.version === 2 ? frozenRoutingDecision(agreement.manifest) : undefined,
    salt: manifestSalt(agreement.manifest),
  });

  if (
    sha256Hex(agreement.manifest) !== agreement.manifestSha256 ||
    !current.equals(agreement.manifest)
  ) {
    throw new TenantError(
      "mismatch",
      "The agreement is not the one recorded on Dual: its document, guests or fields changed afterwards. Nothing was sent.",
      409,
    );
  }
}

/** The stored document is the one the envelope has on record. */
export async function verifiedSourceSha256(
  storage: StorageService,
  facts: AgreementFacts,
): Promise<string> {
  const source = await storage.getObject(facts.envelope.sourcePdfKey);
  const sha256 = sha256Hex(source.body);

  if (
    sha256 !== facts.envelope.sourcePdfHash ||
    source.body.length !== facts.envelope.sourcePdfSizeBytes
  ) {
    throw new TenantError(
      "mismatch",
      "The stored document is not the one this agreement has on record. Nothing was recorded.",
      409,
    );
  }

  return sha256;
}

/**
 * A guest's private evidence, from the verified audit chain. Built again it
 * must come out the same (the same salt is kept in it).
 */
export async function guestEvidenceBytes(input: {
  agreement: TenantAgreement;
  database: DbExecutor;
  facts: AgreementFacts;
  predecessorSha256: string;
  salt: string;
  slot: TenantGuestSlot;
  storage: StorageService;
}): Promise<Buffer> {
  const index = TENANT_GUEST_SLOTS.indexOf(input.slot);
  const signer = input.facts.signers[index];
  const imageHashes = new Map<string, string>();

  for (const field of signer
    ? orderedSignerFields(input.facts, signer.id)
    : []) {
    if (field.imageKey) {
      imageHashes.set(
        field.id,
        sha256Hex((await input.storage.getObject(field.imageKey)).body),
      );
    }
  }

  let evidence: Record<string, unknown>;

  try {
    evidence = buildSignerEvidence({
      businessRef: input.agreement.businessRef,
      events: await readVerifiedAuditChain(
        input.agreement.envelopeId,
        input.database,
      ),
      facts: input.facts,
      imageHashes,
      manifestSha256: input.agreement.manifestSha256,
      predecessorSha256: input.predecessorSha256,
      salt: input.salt,
      // The pilot's builder names its two signers by slot; the first guest
      // is its first slot and the second its second.
      slot: index === 0 ? "supplier" : "buyer",
    });
  } catch (error) {
    if (error instanceof DualHumanError) {
      throw new TenantError("not_ready", error.message, 409);
    }

    throw error;
  }

  return documentBytes({
    ...evidence,
    kind: TENANT_EVIDENCE_KIND,
    organization_id: input.agreement.organizationId,
    schema: TENANT_SNAPSHOT_SCHEMA,
    slot: input.slot,
  });
}

/**
 * owner-update-v2: the private evidence of the guest at `position`, from the
 * verified audit chain (as for the two-guest convention), linked to the
 * evidence before it, and to the invitation that gave them their turn: made
 * by this app, for this guest, once the stage before was confirmed on Dual.
 * Built again with the same salt it must come out the same.
 *
 * Parallel: every guest's turn was given at Send, resting on the issued
 * record (`issuedActionId`, the mint confirmed on Dual), so their turn
 * begins with the envelope being sent, whoever signed before them. The
 * document is built as for an ordered guest: the manifest it commits to
 * names the routing, and its turn names the mint it rests on.
 */
export async function guestV2EvidenceBytes(input: {
  agreement: TenantAgreement;
  database: DbExecutor;
  facts: AgreementFacts;
  invitation: TenantInvitation;
  /** The confirmed issued action, which a parallel guest's turn must rest on. */
  issuedActionId: string | null;
  position: number;
  predecessorSha256: string;
  salt: string;
  storage: StorageService;
}): Promise<Buffer> {
  const record = tenantRecordOf(input.agreement);
  const index = input.position - 1;
  const signer = input.facts.signers[index];
  const stage = signedStageOf(input.position);
  const parallel = record.routing === "parallel";
  const predecessorPosition = routingPredecessor(input.position, record.routing);

  if (
    record.version !== 2 ||
    input.position > record.signerCount ||
    !signer ||
    input.invitation.position !== input.position ||
    input.invitation.signerId !== signer.id ||
    input.invitation.routing !== record.routing ||
    (parallel &&
      (input.invitation.predecessorStep !== "issued" ||
        !input.issuedActionId ||
        input.invitation.predecessorActionId !== input.issuedActionId))
  ) {
    throw new TenantError(
      "mismatch",
      `Guest ${String(input.position)}'s turn was not given by this app's record of the agreement. Nothing more is written; stop and investigate.`,
      409,
    );
  }

  const imageHashes = new Map<string, string>();

  for (const field of orderedSignerFields(input.facts, signer.id)) {
    if (field.imageKey) {
      imageHashes.set(
        field.id,
        sha256Hex((await input.storage.getObject(field.imageKey)).body),
      );
    }
  }

  let evidence: Record<string, unknown>;

  const events = await readVerifiedAuditChain(input.agreement.envelopeId, input.database);
  try {
    evidence = buildSignerEvidenceAt({
      businessRef: input.agreement.businessRef,
      events,
      facts: input.facts,
      imageHashes,
      index,
      label: `guest in position ${String(input.position)}`,
      manifestSha256: input.agreement.manifestSha256,
      predecessorSha256: input.predecessorSha256,
      salt: input.salt,
      // Parallel only: the turn of every guest began at Send.
      ...(predecessorPosition === 0 ? { turnStart: "sent" as const } : { turnStartPosition: predecessorPosition }),
    });
  } catch (error) {
    if (error instanceof DualHumanError) {
      throw new TenantError("not_ready", error.message, 409);
    }

    throw error;
  }

  const assurance = frozenAssurance(input.agreement.manifest);
  const wallets = frozenWallets(input.agreement.manifest);
  if (wallets) {
    const signed = events.filter((event) => event.event === "signed" && event.metadata?.signerId === signer.id);
    const proof = signed[0]?.metadata?.walletConsent;
    const scope = isPlainObject(proof) ? proof.scope : null;
    const walletAddress = wallets[index];
    const objectId = input.agreement.objectId;
    if (
      signed.length !== 1 || !isPlainObject(proof) || !isPlainObject(scope) ||
      typeof proof.signature !== "string" || typeof scope.answersSha256 !== "string" ||
      typeof scope.expiresAt !== "number" || !walletAddress || !objectId || !input.issuedActionId ||
      signer.signingWalletAddress !== walletAddress
    ) throw new TenantError("mismatch", "The recorded guest’s wallet consent is incomplete.", 409);
    try {
      const network = await walletConsentNetwork(input.database);
      const verified = verifyWalletConsent({
        ...(network === "mainnet" ? { network } : {}),
        agreementObjectId: objectId,
        answersSha256: scope.answersSha256,
        ...(typeof scope.viewSha256 === "string" ? { viewSha256: scope.viewSha256 } : {}),
        documentSha256: input.agreement.sourceSha256,
        expiresAt: scope.expiresAt,
        invitationSha256: input.invitation.tokenSha256,
        issuedActionId: input.issuedActionId,
        manifestSha256: input.agreement.manifestSha256,
        organizationId: input.agreement.organizationId,
        signerPosition: input.position,
        walletAddress,
      }, proof.signature, signed[0]!.createdAt);
      if (verified.proofSha256 !== proof.proofSha256 || verified.proofSha256 !== signer.walletConsentSha256)
        throw new Error("Wallet proof digest differs.");
      evidence.wallet_consent = verified;
    } catch {
      throw new TenantError("mismatch", "The guest’s wallet consent does not match this Dual agreement or invitation.", 409);
    }
  }
  if (assurance) {
    const signed = events.filter(event => event.event === "signed" && event.metadata?.signerId === signer.id);
    const proof = signed[0]?.metadata?.providerSignature;
    const session = await input.database.query<{ content_digest: string; completed_at: number; revision_key: string; revision_sha256: string }>(
      `SELECT s.content_digest, s.completed_at, e.revision_key, e.revision_sha256 FROM provider_signing_sessions s
       JOIN envelopes e ON e.id=s.envelope_id
       WHERE s.envelope_id=$1 AND s.signer_id=$2 AND s.provider=$3 AND s.level='advanced' AND s.state='completed'`,
      [input.agreement.envelopeId, signer.id, assurance===SMART_DEMO_POLICY?SMART_DEMO_ID:"eideasy"],
    );
    if (signed.length !== 1 || !isPlainObject(proof) || proof.level !== "advanced" ||
        proof.workspaceCertificate !== true || proof.provider !== (assurance===SMART_DEMO_POLICY?SMART_DEMO_NAME:"eID Easy") || (assurance === SMART_DEMO_POLICY && (proof.method !== SMART_DEMO_ID || !validDemoSessions(proof.demoSessions))) || typeof proof.certificateSha256 !== "string" || !DIGEST.test(proof.certificateSha256) ||
        session.rows.length !== 1 || session.rows[0]!.content_digest !== proof.contentDigest) {
      throw new TenantError("mismatch", "The guest certificate evidence does not match the completed provider session.", 409);
    }
    const kept = session.rows[0]!;
    const revision = (await input.storage.getObject(kept.revision_key)).body;
    const signature = findSignatures(revision)[index];
    if (!signature || sha256Hex(revision) !== kept.revision_sha256) {
      throw new TenantError("mismatch", "The stored guest certificate revision has changed.", 409);
    }
    const [, firstLength, restStart, restLength] = signature.byteRange;
    const signedContent = Buffer.concat([revision.subarray(0, firstLength), revision.subarray(restStart, restStart + restLength)]);
    const digest = sha256Hex(signedContent);
    const checked = checkSignerSignature(signature.contents, Buffer.from(digest, "hex"), {
      level: "advanced", now: new Date(kept.completed_at * 1000),
    });
    if (digest !== proof.contentDigest || sha256Hex(checked.certificate.der) !== proof.certificateSha256 ||
        !certificateMatchesName(checked.certificate, signer.name)) {
      throw new TenantError("mismatch", "The PDF signature differs from this guest's provider receipt.", 409);
    }
    evidence.signer_certificate = { policy: assurance, certificate_sha256: proof.certificateSha256, content_sha256: proof.contentDigest };
  }

  return documentBytes({
    ...evidence,
    kind: TENANT_EVIDENCE_KIND,
    organization_id: input.agreement.organizationId,
    policy: TENANT_V2_POLICY,
    position: input.position,
    schema: TENANT_V2_SNAPSHOT_SCHEMA,
    signer_count: record.signerCount,
    slot: undefined,
    stage,
    turn: {
      activated_at: input.invitation.activatedAt,
      predecessor_action_id: input.invitation.predecessorActionId,
      predecessor_step: input.invitation.predecessorStep,
    },
  });
}

/** The salt kept in a stored piece of evidence. */
export function evidenceSalt(stored: Buffer | null): string | null {
  if (!stored) {
    return null;
  }

  const parsed: unknown = JSON.parse(stored.toString("utf8"));
  const salt = isPlainObject(parsed) ? parsed.salt : null;

  return typeof salt === "string" ? salt : null;
}
