import { createHash } from "node:crypto";
import type { DbExecutor } from "@/lib/db/connection";
import {
  parseDocuSignTemplate,
  reviewDocuSignTemplate,
} from "@/lib/docusign-import/model";
import { MAX_IMPORT_BYTES, getImportPdfPages } from "@/lib/docusign-import/pdf";
import {
  createTenantDraft,
  guestsFromForm,
  validateV2Guests,
} from "@/lib/dual-tenant/draft";
import { saveTenantTemplate } from "@/lib/dual-tenant/templates";
import { tenantUpload } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { canonicalJson } from "@/lib/utils/canonical-json";

const bad = (message: string) =>
  new TenantError("invalid_request", message, 400);
export const maxDuration = 30;

async function readImport(form: FormData) {
  const allowed = new Set([
    "action",
    "requestId",
    "keepTemplate",
    "template",
    "pdf",
    "decisions",
    "guestName",
    "guestEmail",
  ]);
  for (const key of form.keys()) {
    if (
      !allowed.has(key) ||
      (!key.startsWith("guest") && form.getAll(key).length !== 1)
    ) {
      throw bad("The import contains an unexpected or repeated setting.");
    }
  }
  const templateFile = form.get("template"),
    pdfFile = form.get("pdf");
  const requestId = form.get("requestId"),
    decisions = form.get("decisions");
  if (
    form.get("action") !== "draft" ||
    !(templateFile instanceof File) ||
    (pdfFile !== null && !(pdfFile instanceof File)) ||
    typeof requestId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      requestId,
    ) ||
    typeof decisions !== "string" ||
    decisions.length > 128 * 1024
  ) {
    throw bad(
      "Review a single template and its field decisions before saving a draft.",
    );
  }
  if (templateFile.size + (pdfFile?.size ?? 0) > MAX_IMPORT_BYTES)
    throw bad("Use files totalling 4 MB or less.");
  const keepTemplate = form.get("keepTemplate") === "yes";
  if (
    form.has("keepTemplate") &&
    !keepTemplate &&
    form.get("keepTemplate") !== "no"
  )
    throw bad("Choose whether to keep the reusable template.");
  const source = await templateFile.text();
  const template = parseDocuSignTemplate(source);
  if (pdfFile && template.document.base64)
    throw bad("This template already includes its PDF.");
  if (!pdfFile && !template.document.base64)
    throw bad("Choose the original PDF for this template.");
  const bytes = pdfFile
    ? Buffer.from(await pdfFile.arrayBuffer())
    : Buffer.from(template.document.base64!, "base64");
  const pages = await getImportPdfPages(bytes);
  const fixes = JSON.parse(decisions);
  if (!fixes || typeof fixes !== "object" || Array.isArray(fixes))
    throw bad("Review the field decisions again.");
  const review = reviewDocuSignTemplate(template, pages, fixes);
  if (!review.ready)
    throw bad(
      review.issues[0]?.message ?? "Resolve every blocking item before saving.",
    );
  const guests = validateV2Guests(guestsFromForm(form).guests);
  if (guests.length !== template.roles.length)
    throw bad("Assign one recipient to each imported role.");
  const input = {
    title: template.name,
    filename: pdfFile?.name || template.document.name,
    pdf: bytes,
    guests,
    recordVersion: 2 as const,
    routing: template.routing,
    layout: {
      fields: review.fields,
      roleIds: template.roles.map((role) => role.id),
    },
  };
  const hash = createHash("sha256")
    .update(
      canonicalJson({
        sourceHash: createHash("sha256").update(source).digest("hex"),
        pdfHash: createHash("sha256").update(bytes).digest("hex"),
        fixes,
        guests,
        keepTemplate,
      }),
    )
    .digest("hex");
  return {
    requestId,
    hash,
    input,
    keepTemplate,
    roleNames: template.roles.map((role) => role.name),
  };
}

export async function POST(request: Request) {
  return tenantUpload(request, {
    category: "docusign_template_import",
    run: async ({ form, context, presence }) => {
      let parsed: Awaited<ReturnType<typeof readImport>>;
      try {
        parsed = await readImport(form);
      } catch (error) {
        if (error instanceof TenantError) throw error;
        throw bad(
          error instanceof SyntaxError
            ? "Choose valid JSON for this import."
            : error instanceof Error
              ? error.message
              : "This template could not be imported.",
        );
      }
      const { input, requestId, hash, roleNames, keepTemplate } = parsed;
      const keys = [presence.workspace.id, requestId];
      const existing = async (database: DbExecutor = context.database) => {
        const { rows } = await database.query<{
          input_hash: string;
          envelope_id: string | null;
          template_id: string | null;
        }>(
          "SELECT input_hash, envelope_id, template_id FROM docusign_draft_imports WHERE workspace_id = $1 AND request_id = $2",
          keys,
        );
        const row = rows[0];
        if (!row) return null;
        if (row.input_hash !== hash) {
          throw new TenantError(
            "mismatch",
            "This import was already saved with different details. Start a new import.",
            409,
          );
        }
        if (!row.envelope_id) {
          throw new TenantError(
            "not_found",
            "The private draft from this import was deleted.",
            410,
          );
        }
        return { envelopeId: row.envelope_id, templateId: row.template_id };
      };
      const restored = await existing();
      const { envelopeId } =
        restored ??
        (await createTenantDraft(context, presence, input, {
          lookupExisting: async (tx) => {
            await tx.query(
              "SELECT pg_advisory_xact_lock(hashtextextended($1, 31))",
              [JSON.stringify(keys)],
            );
            return existing(tx);
          },
          linkSource: async (tx, id) => {
            await tx.query(
              "INSERT INTO docusign_draft_imports(workspace_id, request_id, input_hash, envelope_id) VALUES ($1,$2,$3,$4)",
              [...keys, hash, id],
            );
          },
        }));
      let templateId = restored?.templateId;
      if (keepTemplate && !templateId) {
        try {
          const saved = await saveTenantTemplate(
            context,
            presence,
            envelopeId,
            {
              name: input.title,
              routing: input.routing,
              roleNames,
            },
            {
              linkSource: async (tx, id) => {
                const linked = await tx.query(
                  "UPDATE docusign_draft_imports SET template_id = $3 WHERE workspace_id = $1 AND request_id = $2 AND template_id IS NULL",
                  [...keys, id],
                );
                if (linked.rowCount !== 1)
                  throw new TenantError(
                    "mismatch",
                    "This template is already saved.",
                    409,
                  );
              },
            },
          );
          templateId = saved.id;
        } catch (error) {
          templateId = (await existing())?.templateId;
          if (!templateId)
            throw new TenantError(
              "not_ready",
              "Your private draft was saved. Saving the reusable template is still pending. " +
                (error instanceof TenantError
                  ? error.message
                  : "Try this same save again."),
              409,
            );
        }
      }
      return {
        envelopeId,
        templateId,
        redirectPath: `/workspace/agreements/${envelopeId}`,
      };
    },
  });
}
