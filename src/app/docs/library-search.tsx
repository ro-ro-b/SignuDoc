"use client";

import Link from "next/link";
import { useState } from "react";

import styles from "./documentation.module.css";

type Guide = { slug: string; title: string };

export function LibrarySearch({ guides }: { guides: Guide[] }) {
  const [query, setQuery] = useState("");
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const matches =
    terms.length === 0
      ? []
      : guides.filter(({ slug, title }) => {
          const words = `${title} ${slug}`.toLowerCase();
          return terms.every((term) => words.includes(term));
        });

  return (
    <div className={styles.librarySearch} role="search" aria-label="Guides">
      <label htmlFor="guide-search">Search guide titles</label>
      <input
        aria-controls="guide-search-results"
        id="guide-search"
        onChange={(event) => setQuery(event.currentTarget.value)}
        type="search"
        value={query}
      />
      <p role="status">
        {terms.length > 0 &&
          (matches.length === 0
            ? "No matching guides. Try a shorter search, such as “agreement”."
            : `${matches.length} matching ${matches.length === 1 ? "guide" : "guides"}`)}
      </p>
      <ul id="guide-search-results" hidden={terms.length === 0}>
        {matches.map(({ slug, title }) => (
          <li key={slug}>
            <Link href={`/docs/read/${slug}`}>{title}</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
