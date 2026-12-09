import { workspaceNetwork, workspaceNetworkOrigin } from "../dual-workspace/protocol.ts";
import { SUCCESSOR_POINTER } from "./successor-pointer.ts";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import {
  checkAgainstDual,
  DUAL_SANDBOX_ORIGIN,
  DUAL_MAINNET_ORIGIN,
} from "../../../public/verify/tenant/record-check.js";
import type { DbExecutor } from "../db/connection.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { ACTION_ID_PATTERN } from "../dual-tenant/protocol.ts";
import { isPlainObject } from "../dual-tenant/snapshot.ts";
import type { TenantAgreement } from "../dual-tenant/store.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { buildEnvelopeSignedPdfKey } from "../services/storage-keys.ts";
import type { StorageService } from "../services/storage.ts";

// The proof of one signed agreement, as the public verifier gives it: the
// record this app published for it (exactly as stored), the SHA-256 of the
// sealed PDF it holds, and Dual's public routes read afresh for the
// agreement's object, template, every action and the object's whole
// history. The same reads, routes and record check as the retention proof
// (src/lib/dual-tenant/retention-proof.ts), kept apart from it so that
// retention stays exactly as it is; this one reports each check, for the
// register's explicit proof states.

export type ProofOutcome = "behind" | "fail" | "pass" | "unavailable";

export type ProofCheck = {
  detail: string;
  id: string;
  status: "fail" | "not_run" | "pass" | "unavailable";
  title: string;
};

export type AgreementProof = {
  checkedAt: number;
  checks: ProofCheck[];
  /**
   * From the published record once it passed: the action that completed the
   * agreement, and the sealed PDF's SHA-256. Null unless the outcome is pass.
   */
  completion: { actionId: string; finalSha256: string } | null;
  outcome: ProofOutcome;
};

const check = (
  id: string,
  title: string,
  status: ProofCheck["status"],
  detail: string,
): ProofCheck => ({ detail, id, status, title });

function jsonReply(outcome: Awaited<ReturnType<typeof callTenantDual>>) {
  return {
    status: outcome.status ?? 503,
    json: outcome.kind === "ok" ? outcome.json : null,
  };
}

/** The published record of an agreement, if it is plainly this agreement's. */
function publishedRecordOf(
  context: Pick<TenantContext, "transport">,
  agreement: TenantAgreement,
): Record<string, unknown> | null {
  let parsed: unknown;

  try {
    parsed = JSON.parse(agreement.registration ?? "");
  } catch {
    return null;
  }

  const record = isPlainObject(parsed) ? parsed.record : null;

  if (
    !isPlainObject(record) ||
    record.business_ref !== agreement.businessRef ||
    record.organization_id !== agreement.organizationId ||
    record.dual_origin !== workspaceNetworkOrigin(context.transport.bases) ||
    record.owner !== agreement.ownerAddress ||
    record.template_id !== agreement.templateId ||
    record.object_id !== agreement.objectId
  ) {
    return null;
  }

  return record;
}

/** The completing action and final digest a passed record names. */
function completionOf(
  record: Record<string, unknown>,
): AgreementProof["completion"] {
  const stages = Array.isArray(record.stages) ? record.stages : [];
  const last: unknown = stages[stages.length - 1];
  const actionId =
    isPlainObject(last) && typeof last.action_id === "string"
      ? last.action_id
      : null;
  const finalSha256 =
    typeof record.final_sha256 === "string" ? record.final_sha256 : null;

  return actionId &&
    ACTION_ID_PATTERN.test(actionId) &&
    isPlainObject(last) &&
    last.stage === "completed" &&
    finalSha256 &&
    /^[0-9a-f]{64}$/.test(finalSha256)
    ? { actionId, finalSha256 }
    : null;
}

/**
 * Proves one completed agreement now. Never throws for what it finds: the
 * outcome says pass, fail (something differs), behind (Dual has not settled
 * its last action yet) or unavailable (the PDF or Dual could not be read).
 */
export async function proveSignedAgreement(
  context: Pick<TenantContext, "now" | "transport">,
  storage: StorageService,
  input: {
    agreement: TenantAgreement;
    envelopeId: string;
    signedPdfKey: string | null;
    workspaceId: string;
  },
): Promise<AgreementProof> {
  const { agreement } = input;
  const at = () => context.now();
  const record = publishedRecordOf(context, agreement);

  if (!record || !agreement.objectId || !agreement.templateId) {
    return {
      checkedAt: at(),
      checks: [
        check(
          "record",
          "What this site published about the agreement is consistent",
          "fail",
          "The published record is missing, or does not name this agreement's reference, organization, owner, template and object.",
        ),
      ],
      completion: null,
      outcome: "fail",
    };
  }

  if (
    input.signedPdfKey !==
    buildEnvelopeSignedPdfKey({
      envelopeId: input.envelopeId,
      userId: workspaceOwnerRef(input.workspaceId),
    })
  ) {
    return {
      checkedAt: at(),
      checks: [
        check(
          "file",
          "This file's SHA-256 is the final digest of the record",
          "fail",
          "The agreement's sealed PDF is not stored where this workspace keeps it.",
        ),
      ],
      completion: null,
      outcome: "fail",
    };
  }

  let fileSha256: string;

  try {
    const pdf = await storage.getObjectStream(input.signedPdfKey);
    const hash = createHash("sha256");

    for await (const chunk of Readable.fromWeb(
      pdf.stream as import("node:stream/web").ReadableStream<Uint8Array>,
    )) {
      hash.update(chunk);
    }

    fileSha256 = hash.digest("hex");
  } catch {
    return {
      checkedAt: at(),
      checks: [
        check(
          "file",
          "This file's SHA-256 is the final digest of the record",
          "unavailable",
          "The sealed PDF could not be read from storage just now.",
        ),
      ],
      completion: null,
      outcome: "unavailable",
    };
  }

  const stages = Array.isArray(record.stages) ? record.stages : [];
  const pointer = stages[0]?.snapshot?.predecessor;
  const predecessorId =
    typeof pointer === "string"
      ? SUCCESSOR_POINTER.exec(pointer)?.[3]
      : undefined;
  const objectId = agreement.objectId;
  const templateId = agreement.templateId;
  const credential = { kind: "none" } as const;
  let result: { checks: ProofCheck[]; outcome: ProofOutcome };

  try {
    const proofOrigin = workspaceNetwork(context.transport.bases) === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  result = (await checkAgainstDual({
      // The browser's fixed route contract, read with the app's permitted
      // transport (the local stand-in in fixture runs).
      record: { ...record, dual_origin: proofOrigin },
      fileSha256,
      getJson: async (urlText: string) => {
        const url = new URL(urlText);
        const objectPath = `/public/objects/${objectId}`;

        if (url.origin !== proofOrigin) {
          throw new Error("Unexpected agreement verification origin");
        }

        if (
          predecessorId &&
          url.pathname === `/public/objects/${predecessorId}` &&
          [...url.searchParams.keys()].every((key) => key === "_cb")
        ) {
          return jsonReply(
            await callTenantDual(
              "publicObject",
              { credential, params: { objectId: predecessorId } },
              context.transport,
            ),
          );
        }
        if (url.pathname === objectPath) {
          return jsonReply(
            await callTenantDual(
              "publicObject",
              { credential, params: { objectId } },
              context.transport,
            ),
          );
        }

        if (url.pathname === `/public/templates/${templateId}`) {
          return jsonReply(
            await callTenantDual(
              "publicTemplate",
              { credential, params: { templateId } },
              context.transport,
            ),
          );
        }

        if (url.pathname === `${objectPath}/state-changes`) {
          const limit = url.searchParams.get("limit") ?? "";

          if (!/^([1-9]|1[0-3])$/.test(limit)) {
            throw new Error("Unexpected agreement history read");
          }

          return jsonReply(
            await callTenantDual(
              "publicObjectHistory",
              { credential, params: { objectId }, query: { limit } },
              context.transport,
            ),
          );
        }

        if (url.pathname !== "/public/action-logs") {
          throw new Error("Unexpected agreement verification route");
        }

        const actionId = url.searchParams.get("id") ?? "";

        if (!ACTION_ID_PATTERN.test(actionId)) {
          throw new Error("Unexpected agreement action identifier");
        }

        return jsonReply(
          await callTenantDual(
            "publicActionLogs",
            { credential, query: { id: actionId, limit: "1" } },
            context.transport,
          ),
        );
      },
    })) as { checks: ProofCheck[]; outcome: ProofOutcome };
  } catch {
    result = {
      checks: [
        check(
          "dual",
          "Public Dual records respond",
          "unavailable",
          "The public Dual record could not be read just now.",
        ),
      ],
      outcome: "unavailable",
    };
  }

  const checks = result.checks.map((entry) =>
    check(
      String(entry.id),
      String(entry.title),
      entry.status === "pass" ||
        entry.status === "fail" ||
        entry.status === "unavailable"
        ? entry.status
        : "not_run",
      String(entry.detail ?? "").slice(0, 600),
    ),
  );
  const completion = result.outcome === "pass" ? completionOf(record) : null;

  return {
    checkedAt: at(),
    checks,
    completion,
    // A pass whose record does not name its completion cannot bind items.
    outcome: result.outcome === "pass" && !completion ? "fail" : result.outcome,
  };
}

/** Keeps an agreement's latest proof for the register's list. Display only. */
export async function rememberProof(
  database: DbExecutor,
  input: { envelopeId: string; proof: AgreementProof; workspaceId: string },
): Promise<void> {
  await database.query(
    `INSERT INTO dual_contract_proofs (envelope_id, workspace_id, outcome, checks, checked_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (envelope_id) DO UPDATE
       SET outcome = EXCLUDED.outcome, checks = EXCLUDED.checks,
           checked_at = EXCLUDED.checked_at
     WHERE dual_contract_proofs.workspace_id = EXCLUDED.workspace_id
       AND dual_contract_proofs.checked_at <= EXCLUDED.checked_at`,
    [
      input.envelopeId,
      input.workspaceId,
      input.proof.outcome,
      JSON.stringify(input.proof.checks),
      input.proof.checkedAt,
    ],
  );
}
