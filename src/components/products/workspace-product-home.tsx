"use client";

import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { createContext, useContext } from "react";

import { ProductMark } from "./product-brand";
import {
  mainnetIssuance,
  productContentForNetwork,
} from "./product-content";
import type { ProductAccess } from "./workspace-product-nav";

export const ProductAccessContext = createContext<ProductAccess | null>(null);

type Action = { href: string; label: string; description: string };

export function IssuanceWorkspaceGuide() {
  const access = useContext(ProductAccessContext);
  const mainnet = access?.mainnet ?? false;
  const product = productContentForNetwork("issuance", mainnet);
  const actions: Action[] = [];

  if (mainnet) {
    actions.push(
      {
        ...mainnetIssuance.publicLink,
        description: "Choose the sealed PDF and its holder receipt to check the recorded signing steps.",
      },
      {
        ...mainnetIssuance.issuedFileLink,
        description: "Open the issuer’s verification link and choose the original PDF, PNG or JPEG.",
      },
    );
  } else {
    actions.push({
      href: "/verify/statement/index.html",
      label: "Verify an issued file",
      description: "Check the PDF, PNG or JPEG against its issuance record.",
    });
  }
  actions.push({
    href: "/workspace/proof-and-recovery",
    label: "Proof and recovery",
    description: mainnet
      ? "Find which files you need to verify an agreement or a Sandbox issuance."
      : "Check an issued file or recover it from an encrypted backup.",
  });

  return (
    <div className="space-y-5">
      <header className="panel space-y-3 p-5 sm:p-8">
        <ProductMark app="issuance" />
        <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">
          {product.name}
        </h1>
        <p className="max-w-xl text-sm leading-6 text-(--secondary) sm:text-base">
          {product.description}
        </p>
        {!access?.statementIssuer && (
          <p className="notice notice-warning max-w-2xl" role="status">
            An enrolled workspace owner can issue a file. Anyone with the issued file and verification link can check it.
          </p>
        )}
      </header>
      {actions.length > 0 && (
        <nav aria-label={`${product.name} tools`}>
          <ul className="grid gap-3 sm:grid-cols-2">
            {actions.map(({ href, label, description }) => (
              <li key={href}>
                <Link
                  className="panel flex h-full items-start gap-4 p-5 transition-colors hover:border-(--accent) sm:p-6"
                  href={href}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block font-extrabold">{label}</span>
                    <span className="mt-1 block text-sm leading-6 text-(--secondary)">
                      {description}
                    </span>
                  </span>
                  <ArrowRight
                    aria-hidden="true"
                    className="mt-0.5 size-5 shrink-0 text-(--accent-ink)"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
