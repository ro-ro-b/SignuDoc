import { ArrowLeft } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  documentationTitle,
  publicArticles,
  readPublicArticle,
  renderDocumentation,
} from "@/lib/public-docs";

import styles from "../../documentation.module.css";

export const dynamicParams = false;

export function generateStaticParams() {
  return [...publicArticles.keys()].map((slug) => ({ slug: slug.split("/") }));
}

type Props = { params: Promise<{ slug: string[] }> };

function getArticle(slug: string[]) {
  const article = readPublicArticle(slug.join("/"));
  if (!article) notFound();
  return article;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { markdown } = getArticle((await params).slug);
  return { title: `${documentationTitle(markdown)} | SignuDoc documentation` };
}

export default async function DocumentationArticlePage({ params }: Props) {
  const { source, markdown } = getArticle((await params).slug);
  const html = renderDocumentation(markdown, source);

  return (
    <main id="main-content" tabIndex={-1} className={styles.article}>
      <Link className={styles.cardLink} href="/docs#technical-reference">
        <ArrowLeft aria-hidden="true" /> Documentation library
      </Link>
      <article
        className={styles.prose}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </main>
  );
}
