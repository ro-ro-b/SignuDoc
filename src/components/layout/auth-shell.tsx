"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { useBranding } from "@/components/layout/branding-provider";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { PublicSessionMenu } from "@/components/layout/public-session-menu";
import { ProductBrand, ProductsLink } from "@/components/products/product-brand";
import type { SignuDocApp } from "@/lib/signudoc-app";

type AuthShellProps = {
  app: SignuDocApp | null;
  children: ReactNode;
  mainnet: boolean;
  showApps: boolean;
};

type AuthNavAction = {
  href: string;
  label: string;
};

function getAuthNavAction(pathname: string): AuthNavAction {
  if (pathname === "/signup") {
    return {
      href: "/login",
      label: "Log in",
    };
  }

  return {
    href: "/signup",
    label: "Sign up",
  };
}

export function AuthShell({ app, children, mainnet, showApps }: AuthShellProps) {
  const pathname = usePathname() ?? "/login";
  const { signupAvailable } = useBranding();
  const navAction = getAuthNavAction(pathname);
  // No "Sign up" link to a page that would only say sign-up is closed.
  const showNavAction = navAction.href !== "/signup" || signupAvailable;

  return (
    <div className="flex min-h-screen flex-col">
      <a className="skip-to-content" href="#main-content">Skip to content</a>
      <header>
        <div className="page-width flex flex-wrap items-center justify-between gap-3 py-4">
          <ProductBrand app={app} mainnet={mainnet} />
          <nav
            aria-label="Public navigation"
            className="flex flex-wrap items-center gap-2"
          >
            {mainnet && (
              <Link className="btn-quiet" href="/verify/tenant">
                Verify a PDF
              </Link>
            )}
            {showApps && <ProductsLink />}
            <PublicSessionMenu>
              {showNavAction ? (
                <Link
                  className="btn-quiet min-h-10 px-4 text-sm"
                  href={navAction.href}
                  prefetch
                >
                  {navAction.label}
                </Link>
              ) : null}
            </PublicSessionMenu>
          </nav>
        </div>
      </header>

      <main id="main-content" tabIndex={-1} className="page-width flex flex-1 items-start justify-center py-8 sm:py-14">
        <div className="flex w-full justify-center" data-animate="enter">
          {children}
        </div>
      </main>

      <PublicLegalFooter />
    </div>
  );
}
