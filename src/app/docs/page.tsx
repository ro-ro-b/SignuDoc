import type { Metadata } from "next";
import Link from "next/link";
import { documentationIndex, publicGuideTitles, renderDocumentation } from "@/lib/public-docs";
import styles from "./documentation.module.css";
import { LibrarySearch } from "./library-search";

export const metadata: Metadata = { title: "SignuDoc guides" };

export default function DocumentationPage() {
  return (
    <main id="main-content" tabIndex={-1}>
      <section className={styles.section} aria-labelledby="documentation-title">
        <Link href="/">Back to the app</Link>
        <h1 id="documentation-title">SignuDoc guides</h1>
        <LibrarySearch guides={publicGuideTitles()} />
        <div className={styles.prose} dangerouslySetInnerHTML={{
          __html: renderDocumentation(documentationIndex, "docs/README.md"),
        }} />
      </section>
    </main>
  );
}
