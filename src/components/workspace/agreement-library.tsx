"use client";

import { ArrowRight, ChevronRight, Files, Layers2 } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import {
  agreementTemplates,
  type AgreementTemplate,
} from "@/lib/agreement-library/catalog";
import styles from "./agreement-library.module.css";

const libraryPath = "/workspace/agreements/library";
const categories = ["All", "Commercial", "Operations", "Creative"] as const;
type Category = (typeof categories)[number];

function DocumentCover({ template }: { template: AgreementTemplate }) {
  const document = template.initial;
  return (
    <div
      aria-hidden="true"
      className={styles.art}
      data-template={template.id}
      data-layout={document.layout}
      data-palette={document.palette}
    >
      <div className={styles.paperBack} />
      <div className={styles.paper}>
        <div className={styles.letterhead}>
          <span className={styles.imprint} />
          <span>{document.from}</span>
        </div>
        <div className={styles.coverTitle}>{document.title}</div>
        <div className={styles.rule} />
        <div className={styles.coverMeta}>
          <span>{document.to}</span>
          <span>{document.reference}</span>
        </div>
        <div className={styles.excerpt}>
          <strong>{document.sections[0]?.heading}</strong>
          <span>{document.sections[0]?.body}</span>
        </div>
      </div>
    </div>
  );
}

export function AgreementLibrary() {
  const [category, setCategory] = useState<Category>("All");
  const visible = agreementTemplates.filter(
    (template) => category === "All" || template.category === category,
  );

  return (
    <div className={styles.library}>
      <nav className={styles.trail} aria-label="Breadcrumb">
        <Link href="/workspace/agreements">Prepare &amp; send</Link>
        <ChevronRight aria-hidden="true" size={13} />
        <span aria-current="page">Library</span>
      </nav>
      <header className={styles.intro}>
        <div>
          <h1>Agreement library</h1>
          <p>
            Choose a starting point. Make the terms and the design your own.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
        <Link className={styles.saved} href="/workspace/agreements/import">Import from DocuSign</Link>
        <Link className={styles.saved} href="/workspace/agreements/templates">
          <Files size={16} aria-hidden="true" /> Saved workspace templates
        </Link>
        </div>
      </header>
      <div
        className={styles.filters}
        role="group"
        aria-label="Filter by agreement category"
      >
        {categories.map((name) => (
          <button
            type="button"
            key={name}
            aria-pressed={name === category}
            onClick={() => setCategory(name)}
          >
            {name === "All" && <Layers2 size={15} aria-hidden="true" />}
            {name === "All" ? "All agreements" : name}
          </button>
        ))}
      </div>
      <div className="sr-only" role="status">
        {visible.length} agreements
      </div>
      <ul className={styles.grid} aria-label="Pre-built agreements">
        {visible.map((template) => {
          const featured =
            category === "All" && template.id === "statement-of-work";
          return (
            <li
              key={template.id}
              className={featured ? styles.feature : styles.card}
            >
              <Link
                href={libraryPath + "/" + template.id}
                aria-label={"Open " + template.name}
                className={styles.cardLink}
              >
                <DocumentCover template={template} />
                <div className={styles.details}>
                  <span className={styles.category}>{template.category}</span>
                  <h2>{template.name}</h2>
                  <p>{template.description}</p>
                  <span className={styles.openCard}>
                    <ArrowRight size={18} aria-hidden="true" />
                  </span>
                </div>
              </Link>
            </li>
          );
        })}
      </ul>
      <footer className={styles.footer}>
        <span>Need an itemised quote?</span>
        <Link href="/workspace/agreements/quote">
          Open quote builder <ArrowRight size={14} aria-hidden="true" />
        </Link>
      </footer>
    </div>
  );
}
