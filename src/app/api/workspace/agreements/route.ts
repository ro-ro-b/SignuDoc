import { smartDemoEnabled } from "@/lib/services/smart-id-demo";
import { signingProviderById } from "@/lib/services/signing-providers";
import { assembleWorkspacePackage } from "@/lib/dual-tenant/package-pdf";
import { createTenantDraft, guestsFromForm } from "@/lib/dual-tenant/draft";
import { tenantRead, tenantUpload } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { tenantAgreementList } from "@/lib/dual-tenant/view";

// A workspace's agreements: the list, and a new draft (one PDF, its title,
// and the guests who sign it in turn). The workspace is the signed-in
// session's own; nothing in the request can name another.
//
// The guests are named either one by one, as guestName and guestEmail
// repeated in signing order (1 to 10 guests, recorded under owner-update-v2),
// or as firstName, firstEmail, secondName and secondEmail (exactly two, as
// before). Never both in one request.

export const maxDuration = 30;

export async function GET(request: Request) {
  return tenantRead(request, {
    category: "dual_tenant_list",
    run: async ({ context, presence }) => ({
      smartIdDemo: context.transport.bases.network !== "mainnet" && smartDemoEnabled(presence.workspace.id),
      certificateSigning: Boolean(signingProviderById("eideasy")),
      agreements: await tenantAgreementList(
        context.database,
        presence.workspace.id,
        context.now(),
      ),
    }),
  });
}

export async function POST(request: Request) {
  return tenantUpload(request, {
    category: "dual_tenant_create",
    run: async ({ context, form, presence }) => {
      const files = form.getAll("pdf");
      const file = files[0];

      if (
        !(file instanceof File) ||
        files.some((part) => !(part instanceof File) || part.size === 0)
      ) {
        throw new TenantError(
          "invalid_request",
          "Choose the PDF to send.",
          400,
        );
      }

      const { guests, recordVersion } = guestsFromForm(form);
      const logo = form.get("coverLogo");
      if (files.length > 1 && logo !== null && !(logo instanceof File))
        throw new TenantError(
          "invalid_request",
          "Choose a PNG or JPEG for the cover.",
          400,
        );
      const source =
        files.length === 1
          ? {
              filename: file.name || "document.pdf",
              pdf: new Uint8Array(await file.arrayBuffer()),
            }
          : await assembleWorkspacePackage(files as File[], {
              workspace: presence.workspace.organizationName,
              title: form.get("coverTitle") ?? form.get("title"),
              color: form.get("coverColor"),
              logo: logo instanceof File ? logo : null,
            });
      const { envelopeId } = await createTenantDraft(context, presence, {
        ...source,
        guests,
        recordVersion,
        signerAssurance: form.has("signerAssurance") ? form.get("signerAssurance") : undefined,
        signaturePage: form.get("signaturePage") ?? undefined,
        title: form.get("title"),
      });

      return {
        envelopeId,
        redirectPath: `/workspace/agreements/${envelopeId}`,
      };
    },
  });
}
