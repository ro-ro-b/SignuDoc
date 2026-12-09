import { ZodError } from "zod";

import { withTransaction, type DbExecutor } from "../db/connection.ts";
import {
  buildPrepareEnvelopeData,
  EnvelopeMutationError,
  replaceHeldDraftFields,
  type PrepareEnvelopeData,
} from "../envelopes.ts";
import {
  replaceFieldsResponseSchema,
  replaceFieldsSchema,
  type ReplaceFieldsResponse,
} from "../schemas/field.ts";
import type { SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { lockTenantEnvelope, readTenantEnvelope } from "./draft.ts";
import { draftRecordVersionOf, TenantError } from "./protocol.ts";
import { requireTenantTables, tenantTablesExist } from "./store.ts";

// The fields of a workspace's draft: placed in the same editor as any
// envelope's (src/components/envelopes/prepare-live-shell.tsx) and saved by
// the same code (src/lib/envelopes.ts). Only the workspace that owns the
// draft reads or changes them, the workspace always being the session's own
// and never one named by the request, and only until the first "Record on
// Dual" freezes the draft.

/** The agreement's own page: where the editor goes back to, and on to once saved. */
export function tenantAgreementPath(envelopeId: string): string {
  return `/workspace/agreements/${encodeURIComponent(envelopeId)}`;
}

async function fieldLockReason(database: DbExecutor, envelopeId: string) {
  const result = await database.query<{ corrected: boolean; recorded: boolean }>(
    `SELECT dual_tenant_correction_parent($1) IS NOT NULL AS corrected,
            EXISTS(SELECT 1 FROM dual_tenant_agreements WHERE envelope_id = $1) AS recorded`,
    [envelopeId],
  );

  const { corrected, recorded } = result.rows[0]!;
  if (corrected) return "A recipient correction keeps the original agreement's fields.";
  return recorded ? "This agreement is recorded on Dual, so its fields can no longer change." : null;
}

/**
 * What the editor shows of one of the workspace's envelopes, or null when
 * the workspace has no such envelope. Only a draft not yet recorded on Dual
 * is editable, and a replacement keeps the original field layout.
 */
export async function readTenantDraftEditor(
  database: DbExecutor,
  workspaceId: string,
  envelopeId: string,
): Promise<
  { editable: false } | { editable: true; record: PrepareEnvelopeData } | null
> {
  const envelope = await readTenantEnvelope(database, workspaceId, envelopeId);

  if (!envelope) {
    return null;
  }

  if (
    envelope.status !== "draft" ||
    ((await tenantTablesExist(database)) && (await fieldLockReason(database, envelopeId)))
  ) {
    return { editable: false };
  }

  return {
    editable: true,
    record: await buildPrepareEnvelopeData(
      {
        id: envelope.id,
        pageCount: Number(envelope.pageCount),
        status: envelope.status,
        title: envelope.title,
      },
      `/api/workspace/agreements/${encodeURIComponent(envelope.id)}/document`,
      database,
    ),
  };
}

/**
 * Replaces the fields of one of the workspace's drafts, as the editor saves
 * them. Holding the draft's row first, it checks that the draft is the
 * workspace's, still a draft and not recorded on Dual, then checks every
 * field against the draft's guests and pages: nothing is written unless all
 * of it holds. A dropdown short of choices, or a radio button on its own,
 * may be saved; "Record on Dual" refuses them.
 */
export async function replaceTenantDraftFields(
  context: TenantContext,
  presence: SenderPresence,
  envelopeId: string,
  input: unknown,
): Promise<ReplaceFieldsResponse> {
  const parsed = replaceFieldsSchema.safeParse(input);

  if (!parsed.success) {
    throw new TenantError(
      "invalid_request",
      parsed.error.issues[0]?.message ?? "Invalid field update request.",
      400,
    );
  }

  await requireTenantTables(context.database);

  const updatedAt = Math.floor(context.now() / 1000);
  let fields: Awaited<ReturnType<typeof replaceHeldDraftFields>>;

  try {
    fields = await withTransaction(async (tx) => {
      const envelope = await lockTenantEnvelope(
        tx,
        presence.workspace.id,
        envelopeId,
      );

      if (!envelope) {
        throw new TenantError("not_found", "No such agreement.", 404);
      }

      if (envelope.status !== "draft") {
        throw new TenantError(
          "conflict",
          "This agreement was already sent, so its fields can no longer change.",
          409,
        );
      }

      const locked = await fieldLockReason(tx, envelopeId);
      if (locked) throw new TenantError("conflict", locked, 409);

      // A draft of a convention this version does not know is left as it is.
      draftRecordVersionOf(envelope.recordVersion);

      return replaceHeldDraftFields(
        tx,
        envelopeId,
        parsed.data.fields,
        updatedAt,
      );
    }, context.database);
  } catch (error) {
    if (error instanceof EnvelopeMutationError) {
      throw new TenantError("invalid_request", error.message, error.statusCode);
    }

    if (error instanceof ZodError) {
      throw new TenantError(
        "invalid_request",
        error.issues[0]?.message ?? "Invalid field update request.",
        400,
      );
    }

    throw error;
  }

  return replaceFieldsResponseSchema.parse({
    envelopeId,
    fields,
    redirectPath: tenantAgreementPath(envelopeId),
    updatedAt,
  });
}
