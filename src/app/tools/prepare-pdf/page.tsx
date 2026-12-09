import type { Metadata } from "next";

import { PublicDocumentShell } from "@/components/layout/public-document-shell";
import { PreparePdfShell } from "@/components/tools/prepare-pdf-shell";

export const metadata: Metadata = {
  description:
    "Combine an agreement and its appendices into one PDF, in the order you choose, without uploading anything.",
  title: "Combine PDFs",
};

// Public: no account, no receiver and no administrator. The work happens in
// the visitor's browser (src/lib/pdf-packet.ts), the same code the New
// envelope page uses before it uploads.
export default function PreparePdfPage() {
  return (
    <PublicDocumentShell
      description="Put an agreement and its appendices into one PDF, in the order you choose, and pick the pages you need. It all happens in your browser: nothing is uploaded."
      title="Combine PDFs"
    >
      <div className="mx-auto w-full max-w-[52rem]">
        <PreparePdfShell />
      </div>
    </PublicDocumentShell>
  );
}
