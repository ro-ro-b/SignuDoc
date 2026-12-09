import { workspaceNetwork, workspaceNetworkOrigin } from "../dual-workspace/protocol.ts";
import { SUCCESSOR_POINTER } from "../dual-contracts/successor-pointer.ts";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import {
  checkAgainstDual,
  DUAL_SANDBOX_ORIGIN,
  DUAL_MAINNET_ORIGIN,
} from "../../../public/verify/tenant/record-check.js";
import { validPriorSignatures } from "../../../public/verify/tenant/correction-check.js";
import { CORRECTION_POINTER } from "./correction-pointer.ts";
import { parsePublicObject } from "./contract.ts";
import type { StorageService } from "../services/storage.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { buildEnvelopeSignedPdfKey } from "../services/storage-keys.ts";
import { callTenantDual } from "./client.ts";
import type { TenantContext } from "./context.ts";
import { ACTION_ID_PATTERN } from "./protocol.ts";

/**
 * Use the same record validation as the public verifier before expiring a
 * completed agreement. The file must match the exact digest already sealed,
 * and freshly-read Sandbox data must confirm the template, object and history.
 */
export async function proveRetentionAgreement(
  context: Pick<TenantContext, "transport">,
  storage: StorageService,
  input: {
    businessRef: string;
    envelopeId: string;
    objectId: string;
    organizationId: string;
    ownerAddress: string;
    registration: string;
    signedPdfKey: string;
    templateId: string;
    workspaceId: string;
  },
): Promise<boolean> {
  if (
    input.signedPdfKey !==
    buildEnvelopeSignedPdfKey({
      envelopeId: input.envelopeId,
      userId: workspaceOwnerRef(input.workspaceId),
    })
  ) {
    return false;
  }

  try {
    const { record } = JSON.parse(input.registration);

    if (
      record?.business_ref !== input.businessRef ||
      record.organization_id !== input.organizationId ||
      record.dual_origin !== workspaceNetworkOrigin(context.transport.bases) ||
      record.owner !== input.ownerAddress ||
      record.template_id !== input.templateId ||
      record.object_id !== input.objectId
    ) {
      return false;
    }

    if (!Array.isArray(record.stages) || record.stages.length > 12)
      return false;
    const actions = new Set<string>(
      record.stages.map((stage: { action_id: string }) => stage.action_id),
    );
    const objectLimits = new Map([[input.objectId, record.stages.length + 1]]);
    const templates = new Set([input.templateId]);
    let partialOriginalId: string | undefined;
    const predecessor = record.stages[0]?.snapshot?.predecessor;
    const prior =
      typeof predecessor === "string"
        ? SUCCESSOR_POINTER.exec(predecessor)
        : null;
    if (predecessor !== undefined && !prior) return false;
    if (prior) actions.add(prior[4]!);
    const pointer = record.stages[0]?.snapshot?.correction;
    if (pointer !== undefined) {
      if (typeof pointer !== "string" || !CORRECTION_POINTER.test(pointer))
        return false;
      const [version, original, issue, withdrawal, mint] = pointer.split(":");
      let originalHistoryLimit = 2;
      if (version === "v2") {
        if (!validPriorSignatures(record.previous_signatures)) return false;
        partialOriginalId = original;
        originalHistoryLimit += record.previous_signatures.length;
        for (const signature of record.previous_signatures)
          actions.add(signature.actionId);
      }
      actions.add(issue!);
      actions.add(mint!);
      objectLimits.set(original!, originalHistoryLimit);
      objectLimits.set(withdrawal!, 2);
    }

    const pdf = await storage.getObjectStream(input.signedPdfKey);
    const hash = createHash("sha256");
    for await (const chunk of Readable.fromWeb(
      pdf.stream as import("node:stream/web").ReadableStream<Uint8Array>,
    )) {
      hash.update(chunk);
    }
    const fileSha256 = hash.digest("hex");
    const proofOrigin = workspaceNetwork(context.transport.bases) === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  const result = await checkAgainstDual({
      // Reuse the browser's fixed route contract with the app's permitted
      // transport, including the local stand-in in fixture runs.
      record: { ...record, dual_origin: proofOrigin },
      fileSha256,
      getJson: async (urlText: string) => {
        const url = new URL(urlText);
        const credential = { kind: "none" } as const;

        if (url.origin !== proofOrigin) {
          throw new Error("Unexpected agreement verification origin");
        }

        const path = url.pathname;

        const objectRoute =
          /^\/public\/objects\/([0-9a-f]{24})(\/state-changes)?$/.exec(path);
        const objectId = objectRoute?.[1];
        const templateId = /^\/public\/templates\/([0-9a-f]{24})$/.exec(
          path,
        )?.[1];

        if (
          objectId &&
          (objectLimits.has(objectId) || objectId === prior?.[3]) &&
          !objectRoute?.[2] &&
          [...url.searchParams.keys()].every((key) => key === "_cb")
        ) {
          const reply = jsonReply(
            await callTenantDual(
              "publicObject",
              {
                credential,
                params: { objectId },
              },
              context.transport,
            ),
          );
          // The v2 verifier checks the template of the exact authenticated original object.
          if (objectId === partialOriginalId && reply.status === 200) {
            const original = parsePublicObject(reply.json);
            if (
              original.id !== objectId ||
              original.owner.toLowerCase() !== input.ownerAddress.toLowerCase()
            )
              return { status: 409, json: null };
            templates.add(original.templateId);
          }
          return reply;
        }

        if (templateId && templates.has(templateId)) {
          return jsonReply(
            await callTenantDual(
              "publicTemplate",
              {
                credential,
                params: { templateId },
              },
              context.transport,
            ),
          );
        }

        if (objectId && objectLimits.has(objectId) && objectRoute?.[2]) {
          const limit = url.searchParams.get("limit") ?? "";

          if (limit !== String(objectLimits.get(objectId))) {
            throw new Error("Unexpected agreement history read");
          }

          return jsonReply(
            await callTenantDual(
              "publicObjectHistory",
              {
                credential,
                params: { objectId },
                query: { limit },
              },
              context.transport,
            ),
          );
        }

        if (path !== "/public/action-logs") {
          throw new Error("Unexpected agreement verification route");
        }

        const actionId = url.searchParams.get("id") ?? "";

        if (
          !actions.has(actionId) ||
          !ACTION_ID_PATTERN.test(actionId) ||
          url.searchParams.get("limit") !== "1"
        ) {
          throw new Error("Unexpected agreement action identifier");
        }

        return jsonReply(
          await callTenantDual(
            "publicActionLogs",
            {
              credential,
              query: { id: actionId, limit: "1" },
            },
            context.transport,
          ),
        );
      },
    });

    return result.outcome === "pass";
  } catch {
    return false;
  }
}

function jsonReply(outcome: Awaited<ReturnType<typeof callTenantDual>>) {
  return {
    status: outcome.status ?? 503,
    json: outcome.kind === "ok" ? outcome.json : null,
  };
}
