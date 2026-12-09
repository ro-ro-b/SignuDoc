import { createTenantDraft, guestsFromForm } from "@/lib/dual-tenant/draft";
import { tenantUpload } from "@/lib/dual-tenant/http";
import {
  buildQuotePdf,
  quoteBuildInputFromForm,
  QuotePdfError,
} from "@/lib/dual-tenant/quote-pdf";
import { TenantError } from "@/lib/dual-tenant/protocol";

export const maxDuration = 30;

/** Creates a workspace-local quote draft. It does not send or write to Dual. */
export async function POST(request: Request) {
  return tenantUpload(request, {
    category: "dual_tenant_quote_draft",
    run: async ({ context, form, presence }) => {
      const { guests, recordVersion } = guestsFromForm(form);
      if (guests.length !== 1 || typeof guests[0]?.name !== "string") {
        throw new TenantError(
          "invalid_request",
          "Name one guest who will accept this quote.",
          400,
        );
      }

      let quote;
      try {
        quote = await buildQuotePdf(quoteBuildInputFromForm(form));
      } catch (error) {
        if (error instanceof QuotePdfError) {
          throw new TenantError("invalid_request", error.message, 400);
        }
        throw error;
      }

      const { envelopeId } = await createTenantDraft(context, presence, {
        filename: quote.filename,
        pdf: quote.pdf,
        guests,
        recordVersion,
        title: quote.title,
      }, { agreementType: "service_quote" });

      return {
        envelopeId,
        redirectPath: `/workspace/agreements/${envelopeId}`,
      };
    },
  });
}
