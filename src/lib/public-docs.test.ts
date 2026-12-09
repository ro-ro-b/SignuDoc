import assert from "node:assert/strict";
import { test } from "node:test";

import {
  documentationIndex,
  publicArticles,
  publicFiles,
  readPublicArticle,
  readPublicFile,
  renderDocumentation,
  resolveDocumentationLink,
} from "./public-docs.ts";

test("the catalog publishes guides and downloadable files without exposing the repository", () => {
  assert.ok(publicArticles.size >= 6);
  for (const slug of [
    "verification",
    "guides/agents-sandbox",
    "dual-release-quickstart",
    "self-hosting",
  ]) {
    assert.match(readPublicArticle(slug)?.markdown ?? "", /^# /);
  }
  for (const slug of [
    "../README",
    "mainnet-agreement-parity",
    "src/lib/auth",
    ".env",
  ]) {
    assert.equal(readPublicArticle(slug), undefined);
  }
  for (const name of publicFiles.keys()) {
    const file = readPublicFile(name);
    assert.ok(file && file.content.byteLength > 0, name);
  }
  assert.equal(readPublicFile("../README.md"), undefined);
  assert.equal(readPublicFile("app-release.example.json"), undefined);
  assert.equal(readPublicFile("SignuDoc-User-Guide.pdf"), undefined);
});

test("rendered public articles and index links resolve to published pages, anchors and files", () => {
  const pages = new Map<string, string>();
  pages.set("/docs", renderDocumentation(documentationIndex, "docs/README.md"));
  for (const slug of publicArticles.keys()) {
    const article = readPublicArticle(slug);
    assert.ok(article, slug);
    pages.set(
      `/docs/read/${slug}`,
      renderDocumentation(article.markdown, article.source),
    );
  }

  for (const [page, html] of pages) {
    for (const [, href] of html.matchAll(
      /\b(?:href|src)="((?:#|\/docs)[^"]*)"/g,
    )) {
      const [path, fragment] = href.split("#");
      if (path.startsWith("/docs/files/")) {
        assert.ok(
          publicFiles.has(path.slice("/docs/files/".length)),
          `${page} → ${href}`,
        );
        continue;
      }
      const target = pages.get(path || page);
      assert.ok(target, `${page} → ${href}`);
      if (fragment) {
        assert.ok(
          target.includes(`id="${decodeURIComponent(fragment)}"`),
          `${page} → ${href}`,
        );
      }
    }
  }
});

test("the renderer discards unapproved markup and distinguishes private source links", () => {
  const markdown = [
    '<span class="hidden">raw markup</span>',
    "[Documentation](javascript:void%280%29)",
    "[Code example](../src/lib/private-agent-room/API.md)",
    "![External image](https://example.com/photo.jpg)",
  ].join("\n\n");
  const html = renderDocumentation(markdown, "docs/README.md");
  assert.match(html, /source on GitHub/);
  assert.doesNotMatch(html, /class="hidden"|href="javascript:|<img /);
  assert.equal(
    resolveDocumentationLink("../../../README.md", "docs/README.md"),
    undefined,
  );
});
