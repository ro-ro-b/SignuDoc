import { notFound } from "next/navigation";
import { AgreementLibraryEditor } from "@/components/workspace/agreement-library-editor";
import { agreementTemplates } from "@/lib/agreement-library/catalog";

type PageProps = { params: Promise<{ templateId: string }> };

export async function generateMetadata({ params }: PageProps) {
  const { templateId } = await params;
  return {
    title:
      agreementTemplates.find((item) => item.id === templateId)?.name ??
      "Agreement library",
  };
}

export default async function AgreementDesignPage({ params }: PageProps) {
  const { templateId } = await params;
  const template = agreementTemplates.find((item) => item.id === templateId);
  if (!template) notFound();
  return <AgreementLibraryEditor key={template.id} template={template} />;
}
