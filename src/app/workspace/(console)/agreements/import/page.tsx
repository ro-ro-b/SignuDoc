import type { Metadata } from "next";

import { ownerPageOnly } from "@/lib/dual-workspace/page-session";

import { DocuSignImport } from "./docusign-import";

export const metadata: Metadata = { title: "Import a DocuSign template" };

export default async function AgreementImportPage() {
  await ownerPageOnly();

  return <DocuSignImport />;
}
