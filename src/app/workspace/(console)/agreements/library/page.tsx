import type { Metadata } from "next";
import { AgreementLibrary } from "@/components/workspace/agreement-library";

export const metadata: Metadata = { title: "Agreement library" };

export default function AgreementLibraryPage() {
  return <AgreementLibrary />;
}
