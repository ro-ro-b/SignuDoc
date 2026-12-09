import Link from "next/link";
import type { ReactNode } from "react";

import { BrandMark } from "@/components/layout/brand";
import styles from "./quote.module.css";

export default function QuoteLayout({ children }: { children: ReactNode }) {
  return (
    <div className={styles.site}>
      <header className={styles.header}>
        <div className={styles.headerInner}>
          <Link
            href="/quote"
            aria-label="SignuDoc sample quote home"
            className={styles.brand}
          >
            <BrandMark className="size-9 rounded-[0.7rem]" />
            SignuDoc
          </Link>
          <nav aria-label="Quote navigation" className={styles.nav}>
            <Link className={styles.anchorLink} href="/quote#how">
              How it works
            </Link>
            <Link className={styles.anchorLink} href="/quote#pricing">
              Pricing
            </Link>
            <Link
              className={styles.signIn}
              href="/workspace/start?mode=sign-in"
            >
              Sign in
            </Link>
          </nav>
        </div>
      </header>
      {children}
      <footer className={styles.footer}>
        <div className={styles.footerInner}>
          <span>SignuDoc Sandbox</span>
          <nav aria-label="More information">
            <Link href="/signer-privacy">Privacy</Link>
            <Link href="/electronic-signatures">E-signatures</Link>
            <Link href="/workspace/start?mode=join">Join a workspace</Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
