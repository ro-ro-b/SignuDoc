import { ArrowRight } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";

import { PublicDocumentShell } from "@/components/layout/public-document-shell";
import {
  issuedFileCheckHref,
  productTitle,
} from "@/components/products/product-content";
import { VerifyForm } from "@/components/verify/verify-form";
import { currentSignuDocApp, signuDocNetworkName } from "@/lib/signudoc-app";
import { signuDocAppLinks, signuDocProductHref } from "@/lib/signudoc-app-links";

export async function generateMetadata(): Promise<Metadata> {
  await connection();
  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  const title = "Verify a file";
  const appTitle = app
    ? productTitle(app)
    : mainnet
      ? `SignuDoc | ${signuDocNetworkName(mainnet)}`
      : null;
  return {
    description: mainnet
      ? "Check a sealed agreement or an issued PDF, JPEG or PNG on Mainnet."
      : "Find the right check for an issued document or image, a signed PDF or an audit certificate.",
    title: appTitle ? `${title} | ${appTitle}` : title,
  };
}

export default async function VerifyPage() {
  await connection();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  const app = currentSignuDocApp();
  const issuedFile = issuedFileCheckHref(app, mainnet, signuDocAppLinks());
  // The shared agreement checker reads the issuer records on this installation.
  const agreement = mainnet
    ? "/verify/tenant"
    : (signuDocProductHref("agreements", "/verify/tenant") ?? "/verify/tenant");

  const optionClass =
    "block rounded-xl border border-(--border-strong) p-4 hover:bg-(--accent-softer) focus-visible:bg-(--accent-softer)";

  return (
    <PublicDocumentShell
      title="Verify a file"
      description="Choose the type of file you received. You can check it without signing in."
    >
      <nav aria-label="File verification options" className="grid gap-3">
        {issuedFile && (
          <Link className={optionClass} href={issuedFile}>
            <strong className="mb-1 flex items-center justify-between gap-3 text-lg text-(--accent-ink)">
              Issued document or image{" "}
              <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
            </strong>
            A PDF, JPEG or PNG from an issuer. If you received a verification
            link, open it first.
          </Link>
        )}
        <Link className={optionClass} href={agreement}>
          <strong className="mb-1 flex items-center justify-between gap-3 text-lg text-(--accent-ink)">
            Signed agreement{" "}
            <ArrowRight aria-hidden="true" className="size-4 shrink-0" />
          </strong>
          Choose a .signudoc bundle, or a sealed PDF and its holder receipt.
        </Link>
      </nav>
      {!mainnet && (
        <details
          className="panel p-4"
          open={!app || undefined}
        >
          <summary className="cursor-pointer font-bold text-(--fg)">
            Classic signed PDF or audit certificate
          </summary>
          <div className="mt-4">
            <VerifyForm />
          </div>
          <p className="mt-4">
            For a guest certificate signature, use a compatible PDF reader to
            inspect the certificate chain and any timestamps.
          </p>
        </details>
      )}
    </PublicDocumentShell>
  );
}
