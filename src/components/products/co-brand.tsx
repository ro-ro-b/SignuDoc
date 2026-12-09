import Link from "next/link";

import styles from "./co-brand.module.css";

export function CoBrand({ href, label }: { href: string; label: string }) {
  return (
    <Link className={styles.brand} href={href} aria-label={label}>
      <span>Dual</span>
      <span className={styles.separator} aria-hidden="true">
        ×
      </span>
      <span>SignuDoc</span>
    </Link>
  );
}
