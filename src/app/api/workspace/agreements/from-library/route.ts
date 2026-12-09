import {
  AgreementLibraryError,
  readAgreementLibraryForm,
} from "@/lib/agreement-library/input";
import { buildAgreementPdf } from "@/lib/agreement-library/pdf";
import { saveAgreementLibraryDraft } from "@/lib/agreement-library/save";
import { tenantUpload } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";

export const maxDuration = 30;

export async function POST(request: Request) {
  return tenantUpload(request, {
    category: "dual_tenant_agreement_library",
    run: async ({ context, form, presence }) => {
      try {
        const input = readAgreementLibraryForm(form);
        if (input.action === "preview") {
          const { filename, pageCount, pdf } = await buildAgreementPdf(
            input.document,
          );
          return {
            filename,
            pageCount,
            pdfBase64: Buffer.from(pdf).toString("base64"),
          };
        }

        const { envelopeId } = await saveAgreementLibraryDraft(
          context,
          presence,
          input,
          form,
        );
        return {
          envelopeId,
          redirectPath: `/workspace/agreements/${envelopeId}`,
        };
      } catch (error) {
        if (error instanceof AgreementLibraryError) {
          throw new TenantError("invalid_request", error.message, 400);
        }
        throw error;
      }
    },
  });
}
