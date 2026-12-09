import { notFound } from "next/navigation";
import { DocuSignImport } from "@/app/workspace/(console)/agreements/import/docusign-import";

export const metadata = {
  title: "DocuSign template import preview",
  robots: { index: false },
};

export default function TemplateImportPreview() {
  if (
    process.env.NODE_ENV === "production" &&
    process.env.VERCEL_ENV !== "preview"
  )
    notFound();
  return (
    <main className="page-width min-h-screen py-8">
      <DocuSignImport previewOnly />
    </main>
  );
}
