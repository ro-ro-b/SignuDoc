import { createHash } from "node:crypto";
import { z } from "zod";
import type {
  ActionLogRead,
  ObjectHistoryRead,
  PublicObjectRead,
  TenantTemplateRead,
} from "../dual-tenant/contract.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  sameAddress,
  sameHash,
  tenantDataHash,
} from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

export const PILOT_SCHEMA = "signudoc-agent-pilot-v1";
export const PILOT_JOB_ID = "catalogue-100";
/** `negotiated-brief` has a UUID run ID.  It is deliberately a distinct
 * native record type: it never shares the catalogue merchant or its journal. */
export type PilotJobId =
  | "catalogue-100"
  | "museum-attribution"
  | "negotiated-brief"
  | "workflow-review";
const hash = (value: unknown) =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");
export const mismatch = (message: string): never => {
  throw new TenantError("mismatch", `Pilot record: ${message}`, 409);
};
export type LegacyPilotInput = {
  jobId?: PilotJobId;
  runId: string;
  buyerKeySha256: string;
  sellerKeySha256: string;
  termsSha256: string;
  deliverySha256: string;
  finalAcceptanceEventHash: string;
};
export type PrivateWorkflowPilotInput = {
  /** A sealed workflow review keeps its public object to one opaque fact. */
  kind: "private-workflow-review";
  jobId: "workflow-review";
  runId: string;
  buyerKeySha256: string;
  sellerKeySha256: string;
  termsSha256: string;
  deliverySha256: string;
  finalAcceptanceEventHash: string;
  fingerprint: string;
};
export type PrivatePilotInput = {
  /** Non-workflow commerce receipts publish one salted commitment only. */
  kind: "private-agent-pilot-receipt";
  jobId: Exclude<PilotJobId, "workflow-review">;
  runId: string;
  buyerKeySha256: string;
  sellerKeySha256: string;
  termsSha256: string;
  deliverySha256: string;
  finalAcceptanceEventHash: string;
  fingerprint: string;
};
export type PilotInput =
  LegacyPilotInput | PrivateWorkflowPilotInput | PrivatePilotInput;
export type NormalizedPilotInput =
  | (LegacyPilotInput & { jobId: PilotJobId })
  | PrivateWorkflowPilotInput
  | PrivatePilotInput;
const nativeId = z.string().regex(/^[a-f0-9]{24}$/i);
export const nativeReceiptSchema = z.strictObject({
  objectId: nativeId,
  actionId: nativeId,
  templateId: nativeId,
  changeId: nativeId,
  stateHash: z.string().regex(/^(?:0x)?[a-f0-9]{64}$/i),
  nonce: z.number().int().nonnegative(),
});
export type Receipt = z.infer<typeof nativeReceiptSchema>;

/** Copy and validate exact permitted fields before the first await. */
export function normalizeInput(
  input: PilotInput,
): Readonly<NormalizedPilotInput> {
  const allowed = [
    "jobId",
    "runId",
    "buyerKeySha256",
    "sellerKeySha256",
    "termsSha256",
    "deliverySha256",
    "finalAcceptanceEventHash",
    "kind",
    "fingerprint",
  ];
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    mismatch("unexpected acceptance fields.");
  const {
    runId,
    buyerKeySha256,
    sellerKeySha256,
    termsSha256,
    deliverySha256,
    finalAcceptanceEventHash,
  } = input;
  const isPrivateWorkflow =
    "kind" in input && input.kind === "private-workflow-review";
  const isPrivatePilot =
    "kind" in input && input.kind === "private-agent-pilot-receipt";
  if (
    ("kind" in input && !isPrivateWorkflow && !isPrivatePilot) ||
    ("fingerprint" in input && !isPrivateWorkflow && !isPrivatePilot) ||
    (isPrivateWorkflow &&
      (input.jobId !== "workflow-review" ||
        typeof input.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.fingerprint))) ||
    (isPrivatePilot &&
      (typeof input.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.fingerprint)))
  )
    mismatch("invalid private workflow receipt.");
  const jobId = input.jobId ?? PILOT_JOB_ID;
  if (
    jobId !== "catalogue-100" &&
    jobId !== "museum-attribution" &&
    jobId !== "negotiated-brief" &&
    jobId !== "workflow-review"
  )
    mismatch("unknown pilot job.");
  if (
    typeof runId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(runId)
  )
    mismatch("invalid run ID.");
  if (
    ![
      buyerKeySha256,
      sellerKeySha256,
      termsSha256,
      deliverySha256,
      finalAcceptanceEventHash,
    ].every(
      (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    )
  )
    mismatch("acceptance requires five lower-case SHA-256 digests.");
  return Object.freeze({
    jobId,
    runId,
    buyerKeySha256,
    sellerKeySha256,
    termsSha256,
    deliverySha256,
    finalAcceptanceEventHash,
    ...(isPrivateWorkflow || isPrivatePilot
      ? {
          kind: input.kind,
          fingerprint: input.fingerprint,
        }
      : {}),
  }) as Readonly<NormalizedPilotInput>;
}
export function isPrivateWorkflowInput(
  input: NormalizedPilotInput,
): input is PrivateWorkflowPilotInput {
  return "kind" in input && input.kind === "private-workflow-review";
}
export function isPrivatePilotInput(
  input: NormalizedPilotInput,
): input is PrivatePilotInput {
  return "kind" in input && input.kind === "private-agent-pilot-receipt";
}
function isPrivateFingerprintInput(input: NormalizedPilotInput) {
  return isPrivateWorkflowInput(input) || isPrivatePilotInput(input);
}
const privatePilotFingerprintFormat = "signudoc.private-agent-pilot-receipt.v1";
const normalizedIssuer = (issuer: string) => {
  if (typeof issuer !== "string" || !/^0x[a-f0-9]{40}$/i.test(issuer))
    mismatch("invalid receipt issuer.");
  return issuer.toLowerCase();
};
/** Builds the one public commitment from private, already-validated acceptance evidence. */
export function privatePilotFingerprint(
  acceptance: LegacyPilotInput,
  issuer: string,
  salt: string,
) {
  const input = normalizeInput(acceptance);
  if (isPrivateFingerprintInput(input) || input.jobId === "workflow-review")
    mismatch("invalid non-workflow private receipt evidence.");
  if (!/^[a-f0-9]{64}$/.test(salt)) mismatch("invalid private receipt salt.");
  return hash({
    format: privatePilotFingerprintFormat,
    network: "Dual Sandbox",
    issuer: normalizedIssuer(issuer),
    salt,
    acceptance: input,
  });
}
export function privatePilotNativeInput(
  acceptance: LegacyPilotInput,
  issuer: string,
  salt: string,
): PrivatePilotInput {
  const input = normalizeInput(acceptance);
  if (isPrivateFingerprintInput(input) || input.jobId === "workflow-review")
    mismatch("invalid non-workflow private receipt evidence.");
  return {
    ...input,
    jobId: input.jobId as Exclude<PilotJobId, "workflow-review">,
    kind: "private-agent-pilot-receipt",
    fingerprint: privatePilotFingerprint(input, issuer, salt),
  };
}
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const privateAcceptanceSchema = z.strictObject({
  // These digests are disclosed to the receipt holder.
  jobId: z.enum(["catalogue-100", "museum-attribution", "negotiated-brief"]),
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  buyerKeySha256: sha256,
  sellerKeySha256: sha256,
  termsSha256: sha256,
  deliverySha256: sha256,
  finalAcceptanceEventHash: sha256,
});
const privatePilotProofSchema = z.strictObject({
  network: z.literal("Dual Sandbox"),
  issuer: z.string().regex(/^0x[a-f0-9]{40}$/i),
  salt: sha256,
  acceptance: privateAcceptanceSchema,
  native: nativeReceiptSchema,
});
export type PrivatePilotProof = z.infer<typeof privatePilotProofSchema>;
/** This value is private evidence: never return it from a public room or verifier. */
export function privatePilotProof(
  acceptance: LegacyPilotInput,
  issuer: string,
  salt: string,
  native: Receipt,
): PrivatePilotProof {
  const input = normalizeInput(acceptance);
  if (isPrivateFingerprintInput(input) || input.jobId === "workflow-review")
    mismatch("invalid non-workflow private receipt evidence.");
  privatePilotFingerprint(input, issuer, salt);
  return privatePilotProofSchema.parse({
    network: "Dual Sandbox",
    issuer,
    salt,
    acceptance: input,
    native,
  });
}
export function snapshot(raw: PilotInput) {
  const input = normalizeInput(raw);
  if (isPrivateFingerprintInput(input))
    return { fingerprint: input.fingerprint };
  return {
    schema:
      input.jobId === "workflow-review"
        ? "signudoc-workflow-review-v1"
        : PILOT_SCHEMA,
    catalogue_job_id: input.jobId,
    run_id: input.runId,
    buyer_key_sha256: input.buyerKeySha256,
    seller_key_sha256: input.sellerKeySha256,
    terms_sha256: input.termsSha256,
    delivery_sha256: input.deliverySha256,
    final_acceptance_event_hash: input.finalAcceptanceEventHash,
  };
}
export function templateName(input: PilotInput) {
  const normalized = normalizeInput(input);
  return isPrivateFingerprintInput(normalized)
    ? `receipt-${normalized.fingerprint.slice(0, 32)}`
    : `sd-pilot-${hash({ run_id: normalized.runId, job: normalized.jobId }).slice(0, 32)}`;
}
export function templateDefinition(input: PilotInput) {
  const normalized = normalizeInput(input);
  const custom = snapshot(normalized);
  const privateFingerprint = isPrivateFingerprintInput(normalized);
  return {
    name: templateName(input),
    actions: [{ name: "mint", access: { type: "private" } }],
    factory: { max_supply: 1 },
    object: {
      custom: Object.fromEntries(Object.keys(custom).map((key) => [key, ""])),
      metadata: privateFingerprint
        ? { name: "Receipt" }
        : {
            category: "signudoc-agent-pilot",
            description:
              "Accepted pilot-job digests only; no names, documents, or plaintext.",
            name: `SignuDoc accepted pilot ${hash(custom).slice(0, 16)}`,
          },
    },
    public_access: { custom: Object.keys(custom) },
  };
}
export function validateTemplate(
  input: PilotInput,
  issuer: string,
  template: TenantTemplateRead,
  privateView: boolean,
  minted: number,
) {
  const definition = templateDefinition(input);
  const privateFingerprint = isPrivateFingerprintInput(normalizeInput(input));
  if (
    template.name !== definition.name ||
    template.maxSupply !== 1 ||
    (template.mintedCount !== null && template.mintedCount !== minted) ||
    canonicalJson(template.rawActions) !== canonicalJson(definition.actions)
  )
    mismatch("template rules or supply differ from this accepted job.");
  const customDiffers =
    template.custom === null ||
    canonicalJson(template.custom) !== canonicalJson(definition.object.custom);
  const publicKeysDiffer =
    template.publicCustom === null ||
    canonicalJson([...template.publicCustom].sort()) !==
      canonicalJson([...definition.public_access.custom].sort());
  if (
    (privateView &&
      template.owner !== null &&
      !sameAddress(template.owner, issuer)) ||
    (privateView && (customDiffers || publicKeysDiffer)) ||
    (!privateView &&
      privateFingerprint &&
      (customDiffers ||
        template.publicCustom !== null ||
        template.mintedCount !== minted))
  )
    mismatch("workspace template ownership or public fields differ.");
  if (privateFingerprint) {
    if (
      canonicalJson(template.metadata) !==
      canonicalJson(definition.object.metadata)
    )
      mismatch("template metadata differs.");
  } else if (
    template.metadata &&
    Object.entries(definition.object.metadata).some(
      ([key, value]) => template.metadata?.[key] !== value,
    )
  ) {
    mismatch("template metadata differs.");
  }
}
export function actionMatches(
  input: PilotInput,
  issuer: string,
  templateId: string,
  nonce: number,
  action: ActionLogRead,
): boolean {
  return (
    action.name === "mint" &&
    sameAddress(action.account, issuer) &&
    action.nonce === nonce &&
    sameHash(action.dataHash, tenantDataHash(snapshot(input))) &&
    action.params.templateId === templateId &&
    action.params.num === 1 &&
    action.params.id === null &&
    action.params.to === null
  );
}
export type PublicReader = {
  object(id: string): Promise<PublicObjectRead>;
  template(id: string): Promise<TenantTemplateRead>;
  action(id: string): Promise<ActionLogRead>;
  history(id: string): Promise<ObjectHistoryRead>;
};
export function validateReadback(
  input: PilotInput,
  issuer: string,
  receipt: Receipt,
  read: {
    object: PublicObjectRead;
    template: TenantTemplateRead;
    action: ActionLogRead;
    history: ObjectHistoryRead;
  },
) {
  const expected = snapshot(input),
    affected = read.action.affected[0],
    change = read.history.changes[0];
  validateTemplate(input, issuer, read.template, false, 1);
  const valid =
    Number.isSafeInteger(receipt.nonce) &&
    receipt.nonce >= 0 &&
    read.object.id === receipt.objectId &&
    read.object.templateId === receipt.templateId &&
    sameAddress(read.object.owner, issuer) &&
    canonicalJson(read.object.custom) === canonicalJson(expected) &&
    (!isPrivateFingerprintInput(normalizeInput(input)) ||
      canonicalJson(read.object.metadata) ===
        canonicalJson(templateDefinition(input).object.metadata)) &&
    read.object.nonce === 1 &&
    sameHash(read.object.stateHash, receipt.stateHash) &&
    read.template.id === receipt.templateId &&
    read.action.id === receipt.actionId &&
    read.action.status === "completed" &&
    actionMatches(
      input,
      issuer,
      receipt.templateId,
      receipt.nonce,
      read.action,
    ) &&
    read.action.affected.length === 1 &&
    affected?.id === receipt.objectId &&
    affected.templateId === receipt.templateId &&
    sameHash(affected.nextStateHash, receipt.stateHash) &&
    affected.stateChangeId === receipt.changeId &&
    !read.history.more &&
    read.history.changes.length === 1 &&
    change?.id === receipt.changeId &&
    change.actionId === receipt.actionId &&
    change.actionName === "mint" &&
    change.objectId === receipt.objectId &&
    sameAddress(change.currentOwner, issuer) &&
    change.prevNonce === 0 &&
    change.nextNonce === 1 &&
    sameHash(change.nextStateHash, receipt.stateHash) &&
    (change.prevStateHash === null || /^0x0+$/.test(change.prevStateHash));
  if (!valid)
    mismatch(
      "public native record does not exactly match the accepted pilot job.",
    );
}
/** All four reads are unauthenticated and fresh. No public fields omitted by Dual are invented. */
export async function verifyReceipt(
  input: PilotInput,
  issuer: string,
  receipt: Receipt,
  reader: PublicReader,
): Promise<Receipt> {
  const [object, template, action, history] = await Promise.all([
    reader.object(receipt.objectId),
    reader.template(receipt.templateId),
    reader.action(receipt.actionId),
    reader.history(receipt.objectId),
  ]);
  validateReadback(input, issuer, receipt, {
    object,
    template,
    action,
    history,
  });
  return receipt;
}

/** Holder-side verification of a private commerce receipt against public Dual reads. */
export async function verifyPrivatePilotProof(
  raw: unknown,
  trustedOwner: string,
  reader: PublicReader,
): Promise<Receipt> {
  const parsed = privatePilotProofSchema.safeParse(raw);
  if (!parsed.success) return mismatch("invalid private pilot proof.");
  const proof = parsed.data;
  if (!sameAddress(proof.issuer, trustedOwner))
    mismatch("private receipt issuer differs from the trusted owner.");
  return verifyReceipt(
    privatePilotNativeInput(proof.acceptance, proof.issuer, proof.salt),
    trustedOwner,
    proof.native,
    reader,
  );
}
