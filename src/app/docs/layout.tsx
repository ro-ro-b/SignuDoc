import { BookOpen } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";

import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { CoBrand } from "@/components/products/co-brand";
import { productDestinations } from "@/components/products/product-content";
import { WorkspaceAppSwitcher } from "@/components/products/workspace-app-switcher";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";

import styles from "./documentation.module.css";

export default function DocumentationLayout({
  children,
}: {
  children: ReactNode;
}) {
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  const apps = productDestinations(signuDocAppLinks(), null, "/", mainnet);

  return (
    <div className={styles.site}>
      <a className={styles.skip} href="#main-content">
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.frame}>
          <CoBrand href="/docs" label="Dual x SignuDoc" />
          <nav aria-label="Documentation">
            <Link href="/docs#technical-reference">
              <BookOpen aria-hidden="true" /> Library
            </Link>
            <WorkspaceAppSwitcher apps={apps} showDirectory />
          </nav>
        </div>
      </header>
      {children}
      <PublicLegalFooter showContact={false} />
    </div>
  );
}
