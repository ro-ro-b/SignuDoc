import { frozenAssurance } from "../dual-tenant/assurance.ts";
import { checkCertificateAgreement, checkWorkspaceSeal } from "../../../public/verify/dual/lib/seal-check.js";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  readAgreementFacts,
  type AgreementFacts,
} from "../dual-human/agreement.ts";
import {
  assertManifestUnchanged,
  frozenApprovalOf,
  readApprovalSetting,
} from "../dual-tenant/agreement.ts";
import { frozenCorrectionOf } from "../dual-tenant/correction-pointer.ts";
import { copyApprovalAssignments } from "../dual-tenant/approval-clone.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import { frozenRoutingDecision } from "../dual-tenant/conditional-routing.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { createTenantDraft, listTenantParties } from "../dual-tenant/draft.ts";
import { intakeDraftDigest } from "../dual-tenant/intake-origin.ts";
import { TenantError, tenantRecordOf } from "../dual-tenant/protocol.ts";
import { sha256Hex } from "../dual-tenant/snapshot.ts";
import { renderTermsPdf } from "../negotiations/pdf.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { dayNumberOf } from "./due.ts";
import { proveAgreementForBoundOwner, proveOwnerAndAgreement } from "./items.ts";
import { readTenantAgreement, type TenantAgreement } from "../dual-tenant/store.ts";
import { assignedWallets, frozenWallets } from "../dual-tenant/wallet-participation.ts";
import {
  isReplacementQuoteTotal,
  QUOTE_TOTAL_REPLACEMENT_HEADING,
  quoteTotalReplacementTerms,
} from "./quote-amendment-terms.ts";
import { quoteIdFromTitle, readLabelledPdfQuote } from "./quote-version.ts";
import { predecessorOf, SUCCESSOR_POINTER } from "./successor-pointer.ts";

type Link = {
  predecessor_id: string;
  envelope_id: string;
  request_sha256: string;
  draft_sha256: string;
  pointer: string;
};
const mismatch = () =>
  new TenantError(
    "mismatch",
    "The reviewed predecessor, its seal, or the successor draft differs. Review the agreement again.",
    409,
  );

export async function successorsInstalled(db: DbExecutor) {
  return (
    await queryOne<{ ready: boolean }>(
      db,
      "SELECT to_regclass('public.dual_contract_successors') IS NOT NULL AS ready",
    )
  )?.ready;
}

async function linkFor(db: DbExecutor, workspace: string, envelopeId: string) {
  if (!(await successorsInstalled(db))) return null;
  return queryOne<Link>(
    db,
    "SELECT * FROM dual_contract_successors WHERE workspace_id=$1 AND envelope_id=$2",
    [workspace, envelopeId],
  );
}

export async function assertSuccessorDraft(
  db: DbExecutor,
  workspace: string,
  facts: AgreementFacts,
  expected?: string,
) {
  const link = await linkFor(db, workspace, facts.envelope.id);
  if (
    link?.pointer !== expected ||
    (link && link.draft_sha256 !== (await intakeDraftDigest(db, facts)))
  )
    throw mismatch();
  if (link) {
    // Older, unissued successor drafts may have lost their required wallets.
    const parent = await readTenantAgreement(db, link.predecessor_id);
    if (!parent || parent.workspaceId !== workspace) throw mismatch();
    const required = frozenWallets(parent.manifest) ?? [];
    const offered = assignedWallets(facts.signers.map(signer => signer.signingWalletAddress)) ?? [];
    if (canonicalJson(required) !== canonicalJson(offered)) {
      throw new TenantError("mismatch", "This draft does not preserve the previous signers’ assigned wallets. Prepare a new linked version.", 409);
    }
  }
}

async function provePredecessor(
  ctx: TenantContext,
  presence: SenderPresence,
  id: string,
  kind: string,
) {
  const { agreement, completion, envelope } = await proveOwnerAndAgreement(
    ctx,
    presence,
    id,
  );
  return provePredecessorSeal(ctx, { agreement, completion, envelope }, kind);
}

async function provePredecessorSeal(
  ctx: TenantContext,
  { agreement, completion, envelope }: Pick<Awaited<ReturnType<typeof proveAgreementForBoundOwner>>, "agreement" | "completion" | "envelope">,
  kind: string,
) {
  if (tenantRecordOf(agreement).policy === "legacy")
    throw new TenantError(
      "not_ready",
      "This predecessor has no verifiable owner history.",
      409,
    );
  if (!envelope.signedPdfKey || !agreement.objectId) throw mismatch();
  const facts = await readAgreementFacts(agreement.envelopeId, ctx.database);
  if (!facts) throw mismatch();
  assertManifestUnchanged(agreement, facts);
  const registration = JSON.parse(agreement.registration!).record;
  const pin = registration.seal?.certificate_sha256;
  if (
    typeof pin !== "string" || !/^[a-f0-9]{64}$/.test(pin) ||
    registration.stages[0]?.snapshot?.manifest_sha256 !==
      agreement.manifestSha256
  )
    throw mismatch();
  const { body } = await ctx.storage().getObject(envelope.signedPdfKey);
  if (sha256Hex(body) !== completion.finalSha256) throw mismatch();
  const assurance = frozenAssurance(agreement.manifest);
  if (registration.stages[0]?.snapshot?.signer_assurance !== assurance) throw mismatch();
  const sealInput = { bytes: new Uint8Array(body), pinSha256: pin };
  const seal = assurance
    ? await checkCertificateAgreement(sealInput, tenantRecordOf(agreement).signerCount)
    : await checkWorkspaceSeal(sealInput);
  if (String(seal?.verdict) !== "SEAL_VALID_PINNED") throw mismatch();
  const pointer = [
    kind,
    agreement.businessRef,
    agreement.objectId,
    completion.actionId,
    completion.finalSha256,
  ].join(":");
  if (!SUCCESSOR_POINTER.test(pointer)) throw mismatch();
  return { agreement, pointer, envelope, signedPdf: body };
}

export async function freshPredecessor(
  ctx: TenantContext,
  presence: SenderPresence,
  id: string,
) {
  const link = await linkFor(ctx.database, presence.workspace.id, id);
  if (!link) return undefined;
  const match = SUCCESSOR_POINTER.exec(link.pointer);
  if (
    !match ||
    (await provePredecessor(ctx, presence, link.predecessor_id, match[1]!))
      .pointer !== link.pointer
  )
    throw mismatch();
  return link.pointer;
}

/** The kickoff already proved the owner when this exact manifest was frozen. */
export async function freshPredecessorForKickoff(ctx: TenantContext, agreement: TenantAgreement) {
  const link = await linkFor(ctx.database, agreement.workspaceId, agreement.envelopeId);
  if (!link) return undefined;
  const match = SUCCESSOR_POINTER.exec(link.pointer);
  if (!match) throw mismatch();
  const checked = await proveAgreementForBoundOwner(ctx, agreement, link.predecessor_id);
  if ((await provePredecessorSeal(ctx, checked, match[1]!)).pointer !== link.pointer) throw mismatch();
  return link.pointer;
}

export async function createContractSuccessor(
  ctx: TenantContext,
  presence: SenderPresence,
  id: string,
  body: Record<string, unknown>,
) {
  const { kind, effective, ends, terms, requestId, replacementQuoteTotal } = body;
  const replacesTotal = replacementQuoteTotal !== undefined;
  if (
    body.confirm !== true ||
    (kind !== "amendment" && kind !== "renewal") ||
    typeof effective !== "string" ||
    dayNumberOf(effective) === null ||
    typeof ends !== "string" ||
    (ends !== "" && (dayNumberOf(ends) === null || ends < effective)) ||
    (kind === "renewal" && !ends) ||
    typeof terms !== "string" ||
    (replacesTotal
      ? kind !== "amendment" ||
        typeof replacementQuoteTotal !== "string" ||
        !isReplacementQuoteTotal(replacementQuoteTotal) ||
        terms.trim() !== ""
      : !terms.trim()) ||
    terms.length > 4000 ||
    /[\u0000-\u0009\u000b-\u001f\u007f]/u.test(terms) ||
    typeof requestId !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(requestId)
  ) {
    throw new TenantError(
      "invalid_request",
      "Review the terms, dates and signers. Renewals need a valid end date.",
      400,
    );
  }
  const { agreement, pointer, envelope, signedPdf } = await provePredecessor(
    ctx,
    presence,
    id,
    kind,
  );
  if (body.finalSha256 !== pointer.split(":")[4]) throw mismatch();
  const quoteId = replacesTotal ? quoteIdFromTitle(envelope.title) : null;
  if (replacesTotal) {
    const priorWasAmended = predecessorOf(agreement.manifest)?.startsWith("amendment:") ?? false;
    if (!quoteId || !await readLabelledPdfQuote(signedPdf, quoteId, priorWasAmended).catch(() => null)) {
      throw new TenantError(
        "invalid_request",
        "A price-only amendment requires a quote with a labelled total in the signed predecessor.",
        400,
      );
    }
  }
  if (frozenCorrectionOf(agreement.manifest)?.startsWith("v2:"))
    throw new TenantError(
      "not_ready",
      "This corrected agreement includes participants from another version. Review a new recipient mandate before preparing a successor.",
      409,
    );
  const { routing } = tenantRecordOf(agreement);
  if (
    frozenRoutingDecision(agreement.manifest) ||
    !["ordered", "parallel"].includes(routing)
  ) {
    throw new TenantError(
      "not_ready",
      "This agreement needs a new routing decision before a successor can be prepared.",
      409,
    );
  }
  const db = ctx.database,
    workspace = presence.workspace.id;
  const parties = await listTenantParties(db, id);
  const guests = parties.map(({ name, email }) => ({ name, email }));
  if (
    canonicalJson(guests) !== canonicalJson(body.guests ?? null) ||
    parties.some((p) => !p.requireEmailCode || !p.signedAt) ||
    (await queryOne(
      db,
      "SELECT 1 FROM signers WHERE envelope_id=$1 AND access_code_hash IS NOT NULL LIMIT 1",
      [id],
    ))
  )
    throw mismatch();
  const requiredWallets = frozenWallets(agreement.manifest);
  if (requiredWallets && requiredWallets.length !== guests.length) throw mismatch();
  const successorGuests = requiredWallets
    ? guests.map((guest, index) => ({ ...guest, signingWalletAddress: requiredWallets[index]! }))
    : guests;
  const requestHash = sha256Hex(
    canonicalJson({
      pointer, terms, effective, ends, guests,
      ...(replacesTotal ? { replacementQuoteTotal } : {}),
    }),
  );
  const existing = async () => {
    const prior = await queryOne<Link>(
      db,
      "SELECT * FROM dual_contract_successors WHERE workspace_id=$1 AND request_id=$2",
      [workspace, requestId],
    );
    if (
      prior &&
      (prior.request_sha256 !== requestHash || prior.predecessor_id !== id)
    )
      throw mismatch();
    if (!prior) return null;
    const envelope = await queryOne(
      db,
      "SELECT id FROM envelopes WHERE workspace_id=$1 AND id=$2",
      [workspace, prior.envelope_id],
    );
    if (!envelope)
      throw new TenantError(
        "conflict",
        "The reviewed draft was removed. This request has already been used.",
        409,
      );
    return { envelopeId: prior.envelope_id };
  };
  const previous = await existing();
  if (previous) return previous;
  const label = kind === "renewal" ? "Renewal" : "Amendment";
  const title = `${label} · ${envelope.title}`.slice(0, 160);
  const pdf = await renderTermsPdf({
    title,
    guest: guests.map((g) => g.name).join(", "),
    signatureSheet: true,
    footer: `${label} · ${agreement.businessRef}`,
    clauses: [
      {
        title: "Predecessor agreement",
        text: `${envelope.title}\n${agreement.businessRef}\nSigned PDF SHA-256: ${body.finalSha256}`,
      },
      { title: "Effective date", text: effective },
      ...(ends ? [{ title: "End date", text: ends }] : []),
      ...(quoteId && typeof replacementQuoteTotal === "string"
        ? [{
            title: QUOTE_TOTAL_REPLACEMENT_HEADING,
            text: quoteTotalReplacementTerms(quoteId, replacementQuoteTotal).join("\n"),
          }]
        : [{ title: `${label} terms`, text: terms }]),
      {
        title: "Signatures",
        text: "Each signature on this document records agreement to these terms. The predecessor retains its own signatures.",
      },
    ],
  });
  try {
    return await createTenantDraft(
      ctx,
      presence,
      {
        title,
        guests: successorGuests,
        pdf,
        filename: kind + ".pdf",
        recordVersion: 2,
        routing,
        signerAssurance: frozenAssurance(agreement.manifest),
      },
      {
        ...(replacesTotal ? { agreementType: "service_quote_amendment" } : {}),
        linkedSignerWallets: requiredWallets,
        linkSource: async (tx, envelopeId) => {
          await copyApprovalAssignments(tx, id, envelopeId, ctx.now());
          if (
            canonicalJson(await readApprovalSetting(tx, envelopeId)) !==
            canonicalJson(frozenApprovalOf(agreement.manifest))
          )
            throw mismatch();
          const facts = await readAgreementFacts(envelopeId, tx);
          if (!facts) throw mismatch();
          await tx.query(
            `INSERT INTO dual_contract_successors(workspace_id,request_id,request_sha256,predecessor_id,envelope_id,pointer,draft_sha256)
                        VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              workspace,
              requestId,
              requestHash,
              id,
              envelopeId,
              pointer,
              await intakeDraftDigest(tx, facts),
            ],
          );
        },
      },
    );
  } catch (error) {
    const won = await existing();
    if (won) return won;
    throw error;
  }
}
