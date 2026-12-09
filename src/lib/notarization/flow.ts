import type { Policy } from "./settings.ts";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { queryOne } from "../db/connection.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  digest,
  proveEvent,
  publishEvent,
  readEvent,
  type FairfaxScope,
  type NativeReceipt,
} from "../dual-tenant/delegation-native.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { maxSource, reviewedRequest, sha, type Provider } from "./case.ts";
import { txId, type FairfaxBinding } from "./fairfax.ts";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const operation = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("authorize"),
      review: hash,
      pdf: z.string().max(Math.ceil(maxSource / 3) * 4),
      confirm: z.literal(true),
    })
    .strict(),
  z
    .object({
      action: z.literal("send"),
      review: hash,
      pdf: z.string().max(Math.ceil(maxSource / 3) * 4),
      confirm: z.literal(true),
    })
    .strict(),
  z.object({ action: z.literal("reconcile"), transactionId: txId }).strict(),
  z
    .object({
      action: z.literal("complete"),
      finalSha256: hash,
      confirm: z.literal(true),
    })
    .strict(),
]);
const hold = (message: string) => new TenantError("not_ready", message, 409);
const schema = "signudoc-fairfax-notarization-v1";
type Row = {
  id: string;
  workspace_id: string;
  organization_id: string;
  actor: string;
  review_sha256: string;
  request_sha256: string;
  attempted_at: number | null;
  transaction_id: string | null;
  document_id: string | null;
  signer_id: string | null;
  source_readback_mac: string | null;
};
type Op = z.infer<typeof operation>;
export type FairfaxCaseView = Omit<Policy, "workspaceId"> & {
  review: string;
  state: "review" | "authorized" | "sent" | "reconcile" | "completed";
  authorized?: NativeReceipt;
  completion?: NativeReceipt;
  transactionId?: string | null;
  evidence?: Awaited<ReturnType<Provider["verify"]>>;
};
export async function manageFairfax(
  c: TenantContext,
  p: SenderPresence,
  policy: Policy,
  provider: Provider,
  input?: Op,
): Promise<FairfaxCaseView> {
  if (policy.workspaceId !== p.workspace.id)
    throw new TenantError("not_found", "Notarization is unavailable.", 404);
  const actor = await proveSender(c, p);
  const mac = (label: string, value: unknown) =>
    createHmac("sha256", c.key.key)
      .update("signudoc/fairfax/v1/" + label + "|")
      .update(canonicalJson(value))
      .digest("hex");
  const review = mac("owner-review", policy);
  const db = await c.database.connect();
  let locked = false,
    discard = false;
  try {
    locked =
      (
        await queryOne<{ ok: boolean }>(
          db,
          "select pg_try_advisory_lock(hashtextextended($1,23)) as ok",
          [policy.caseId],
        )
      )?.ok === true;
    if (!locked)
      throw hold(
        "A notary operation is already running. Refresh to check its outcome.",
      );
    const row = () =>
      queryOne<Row>(db, "select * from dual_fairfax_cases where id=$1", [
        policy.caseId,
      ]);
    let r = await row();
    let wire: string | undefined;
    if (input?.action === "authorize" || input?.action === "send") {
      if (input.review !== review)
        throw hold("The approved test case changed. Review it again.");
      try {
        wire = await reviewedRequest(policy, input.pdf);
      } catch {
        throw hold("The PDF differs from the approved QA document.");
      }
      if (!r && input.action === "authorize") {
        await db.query(
          `insert into dual_fairfax_cases(id,workspace_id,organization_id,actor,review_sha256,request_sha256) values($1,$2,$3,$4,$5,$6)`,
          [
            policy.caseId,
            p.workspace.id,
            actor.organizationId,
            actor.address,
            review,
            sha(wire),
          ],
        );
        r = await row();
      }
    }
    const reviewView = {
      caseId: policy.caseId,
      organizationId: policy.organizationId,
      signerEmail: policy.signerEmail,
      sourceSha256: policy.sourceSha256,
      notaryName: policy.notaryName,
      notaryRegistration: policy.notaryRegistration,
      act: policy.act,
      review,
    };
    if (!r) {
      if (input)
        throw hold("Review the original PDF and authorize this case first.");
      return { ...reviewView, state: "review" };
    }
    if (
      r.workspace_id !== p.workspace.id ||
      r.organization_id !== actor.organizationId ||
      r.actor !== actor.address ||
      r.review_sha256 !== review ||
      (wire && sha(wire) !== r.request_sha256)
    )
      throw hold("The saved review differs from this workspace or document.");
    const scope: FairfaxScope = {
      schema,
      scope: "fairfax_qa_notarization",
      grant_id: policy.caseId,
      organization_id: actor.organizationId,
      workspace_sha256: digest(p.workspace.id),
      review_sha256: review,
      request_commitment_sha256: mac("wire", r.request_sha256),
      source_sha256: policy.sourceSha256,
      provider_evidence_sha256: "",
      finalized_pdf_sha256: "",
    };
    if (input?.action === "authorize")
      await publishEvent(c, db, p, {
        actor: actor.address,
        scope,
        kind: "grant",
      });
    const grant = await readEvent(db, policy.caseId, "grant", schema);
    if (!grant?.receipt) {
      if (input)
        throw hold(
          "Dual has not confirmed the reviewed authorization. Check the saved authorization.",
        );
      return { ...reviewView, state: "review" };
    }
    if (
      grant.actor !== actor.address ||
      digest(grant.snapshot) !==
        digest({
          ...scope,
          event: "grant",
          grant_object_id: "",
          grant_action_id: "",
        })
    )
      throw hold("The saved authorization differs from the reviewed request.");
    await proveEvent(c, grant, grant.receipt);
    let binding: FairfaxBinding | undefined;
    const pinned = (row: Row): FairfaxBinding | null =>
      row.transaction_id && row.signer_id && row.document_id
        ? {
            organizationId: policy.organizationId,
            transactionId: row.transaction_id,
            externalId: policy.caseId,
            signerId: row.signer_id,
            signerEmail: policy.signerEmail,
            documentId: row.document_id,
            trackingId: null,
            sourceSha256: policy.sourceSha256,
            notaryName: policy.notaryName,
            notaryRegistration: policy.notaryRegistration,
            act: policy.act,
          }
        : null;
    const sealBinding = (b: FairfaxBinding) =>
      mac("source-readback", {
        binding: b,
        authorization: grant.receipt,
        wireSha256: r!.request_sha256,
      });
    if (input?.action === "send" && r.attempted_at === null) {
      if (!wire) throw hold("Review the request file before sending.");
      try {
        await provider.account(policy);
      } catch {
        throw hold(
          "The configured Fairfax organization could not be verified.",
        );
      }
      // This autocommitted compare-and-set survives any later request timeout.
      const claim = await db.query(
        "update dual_fairfax_cases set attempted_at=$2 where id=$1 and attempted_at is null returning id",
        [r.id, c.now()],
      );
      if (claim.rowCount !== 1)
        throw hold(
          "A delivery was already attempted. Reconcile its original transaction.",
        );
      let id: string;
      try {
        id = await provider.send(wire);
      } catch {
        throw hold(
          "Fairfax delivery outcome is unknown. Enter the existing transaction ID to reconcile.",
        );
      }
      await db.query(
        "update dual_fairfax_cases set transaction_id=$2 where id=$1 and transaction_id is null",
        [r.id, id],
      );
      r = (await row())!;
    }
    if (
      input?.action === "reconcile" ||
      (input?.action === "send" && r.transaction_id && !r.source_readback_mac)
    ) {
      const id =
        input.action === "reconcile" ? input.transactionId : r.transaction_id!;
      if (
        r.attempted_at === null ||
        (r.transaction_id && r.transaction_id !== id)
      )
        throw hold(
          "Only the original attempted transaction can be reconciled.",
        );
      if (!r.source_readback_mac) {
        try {
          await provider.account(policy);
          binding = await provider.bind(policy, id);
          await provider.verify(binding, "sent", policy.sourceSha256);
        } catch {
          throw hold(
            "The original transaction and unchanged source PDF could not yet be verified in Fairfax.",
          );
        }
        await db.query(
          "update dual_fairfax_cases set transaction_id=$2,signer_id=$3,document_id=$4,source_readback_mac=$5 where id=$1 and (transaction_id is null or transaction_id=$2) and source_readback_mac is null",
          [
            r.id,
            id,
            binding.signerId,
            binding.documentId,
            sealBinding(binding),
          ],
        );
        r = (await row())!;
      }
    }
    binding = pinned(r) ?? undefined;
    if (
      r.source_readback_mac &&
      (!binding || r.source_readback_mac !== sealBinding(binding))
    )
      throw hold("The saved Fairfax binding could not be verified.");
    let completed = await readEvent(db, policy.caseId, "exercise", schema);
    if (input?.action === "complete" || completed?.receipt) {
      if (!binding || !r.source_readback_mac)
        throw hold(
          "The authorized transaction’s source PDF must be reconciled first.",
        );
      const finalSha =
        input?.action === "complete"
          ? input.finalSha256
          : completed?.snapshot.schema === schema
            ? completed.snapshot.finalized_pdf_sha256
            : "";
      let evidence;
      try {
        evidence = await provider.verify(binding, "completed", finalSha);
      } catch {
        throw hold(
          "Fairfax has not confirmed this exact meeting, notarial act and final PDF.",
        );
      }
      const finalScope = {
        ...scope,
        provider_evidence_sha256: mac("completed", { binding, evidence }),
        finalized_pdf_sha256: finalSha,
      };
      if (input?.action === "complete")
        await publishEvent(c, db, p, {
          actor: actor.address,
          scope: finalScope,
          kind: "exercise",
          grant,
        });
      completed = await readEvent(db, policy.caseId, "exercise", schema);
      if (
        !completed?.receipt ||
        completed.actor !== actor.address ||
        digest(completed.snapshot) !==
          digest({
            ...finalScope,
            event: "exercise",
            grant_object_id: grant.receipt.objectId,
            grant_action_id: grant.receipt.actionId,
          })
      )
        throw hold("Dual completion is awaiting exact readback.");
      await proveEvent(c, completed, completed.receipt, grant.receipt);
      return {
        ...reviewView,
        state: "completed",
        authorized: grant.receipt,
        completion: completed.receipt,
        evidence,
      };
    }
    return {
      ...reviewView,
      state: r.source_readback_mac
        ? "sent"
        : r.attempted_at !== null
          ? "reconcile"
          : "authorized",
      authorized: grant.receipt,
      transactionId: r.transaction_id,
    };
  } finally {
    try {
      if (locked)
        await db.query("select pg_advisory_unlock(hashtextextended($1,23))", [
          policy.caseId,
        ]);
    } catch {
      discard = true;
    } finally {
      db.release(discard);
    }
  }
}
