import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";

import { Marked, marked, type Tokens } from "marked";

const root = realpathSync(process.cwd());
const repository = "https://github.com/ro-ro-b/SignuDoc";
const docsIndexSource = "docs/README.md";
const overviewSource = "README.md";

function readDocumentation(source: string) {
  const path = join(root, source);
  if (!lstatSync(path).isFile() || realpathSync(path) !== path) {
    throw new Error(`Expected a checked-in documentation file at ${source}`);
  }
  return readFileSync(path);
}

export const overview = readDocumentation(overviewSource).toString("utf8");
export const documentationIndex =
  readDocumentation(docsIndexSource).toString("utf8");

const repositoryEvidence = new Set([
  "docs/fairfax-notarization-readback.md",
  "docs/mainnet-agreement-parity.md",
  "docs/mainnet-archive-parity.md",
  "docs/post-quantum-documentation-audit-2026-12-06.md",
]);

const downloadTypes: Record<string, string> = {
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".html": "application/octet-stream",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

const screenshots = {
  "sandbox-agents.jpg": [1216, 708],
  "sandbox-agreement-fields.jpg": [2123, 1895],
  "sandbox-agreement-progress.jpg": [1215, 832],
  "sandbox-altered-pdf-mismatch.jpg": [579, 472],
  "sandbox-amendment-verification.jpg": [642, 394],
  "sandbox-app-directory.jpg": [1211, 962],
  "sandbox-guest-signing.jpg": [390, 649],
  "sandbox-issued-pdf-match.jpg": [579, 430],
  "sandbox-issuer-workspace.jpg": [1203, 878],
  "sandbox-mobile-verification.jpg": [365, 817],
  "sandbox-prepare-pdf.jpg": [1208, 996],
  "sandbox-sealed-agreement.jpg": [642, 416],
  "sandbox-sign-sample-quote.jpg": [1112, 807],
  "sandbox-workspace-setup.jpg": [1210, 835],
} as Readonly<Record<string, readonly [number, number]>>;

const readmeImage =
  /^<img src="([^"]+)"(?: width="\d+")? alt="([^"]*)"\s*\/?>\s*$/;

type PublicFile = {
  name: string;
  source: string;
  mime: string;
  size?: readonly [number, number];
};

function repositoryTarget(href: string, source: string) {
  const match = /^([\w./-]*)(#[\w./%&-]+)?$/.exec(href);
  if (!match) return undefined;
  const [, path, anchor = ""] = match;
  const target = path ? posix.join(posix.dirname(source), path) : source;
  if (target === ".." || target.startsWith("../") || target.startsWith("/")) {
    return undefined;
  }
  return { target, anchor };
}

// Direct links from docs/README.md opt a Markdown guide or guide download
// into the website. Historical evidence, config examples and links outside
// docs/ stay behind the repository's access controls.
function catalogSources() {
  const paths = new Set<string>();
  marked.walkTokens(marked.lexer(documentationIndex), (token) => {
    if (token.type !== "link") return;
    const target = repositoryTarget(
      (token as Tokens.Link).href,
      docsIndexSource,
    )?.target;
    if (target) paths.add(target);
  });
  return [...paths];
}

export const publicArticles = new Map<string, string>([
  ["overview", overviewSource],
]);
export const publicFiles = new Map<string, PublicFile>();

for (const source of catalogSources()) {
  if (
    /^docs\/[\w/-]+\.md$/.test(source) &&
    source !== docsIndexSource &&
    !repositoryEvidence.has(source)
  ) {
    const slug = source.slice("docs/".length).replace(/(?:\/README)?\.md$/, "");
    publicArticles.set(slug, source);
  }
  if (
    /^docs\/(?:guides|reference)\/[\w.-]+\.(?:docx|html|pdf|zip)$/.test(source)
  ) {
    const name = posix.basename(source);
    if (publicFiles.has(name))
      throw new Error(`Duplicate documentation download ${name}`);
    publicFiles.set(name, {
      name,
      source,
      mime: downloadTypes[posix.extname(name)],
    });
  }
}

// Screenshots enter the website when linked by the overview or an opted-in
// article. Keep the source path under docs/images and only allow JPEGs.
for (const [source, markdown] of [
  [overviewSource, overview],
  ...[...publicArticles.values()]
    .filter((source) => source !== overviewSource)
    .map((source) => [source, readDocumentation(source).toString("utf8")]),
]) {
  marked.walkTokens(marked.lexer(markdown), (token) => {
    const href =
      token.type === "image"
        ? (token as Tokens.Image).href
        : token.type === "html"
          ? readmeImage.exec(token.raw)?.[1]
          : undefined;
    const image = href && repositoryTarget(href, source)?.target;
    if (!image || !/^docs\/images\/[\w-]+\.jpg$/.test(image)) return;
    const name = posix.basename(image);
    publicFiles.set(name, {
      name,
      size: screenshots[name],
      source: image,
      mime: "image/jpeg",
    });
  });
}

export function readPublicArticle(slug: string) {
  const source = publicArticles.get(slug);
  return source
    ? { source, markdown: readDocumentation(source).toString("utf8") }
    : undefined;
}

export function documentationTitle(markdown: string) {
  return markdown.match(/^# (.+)$/m)?.[1] ?? "Documentation";
}

export function publicGuideTitles() {
  return [...publicArticles].map(([slug, source]) => ({
    slug,
    title: documentationTitle(readDocumentation(source).toString("utf8")),
  }));
}

export function readPublicFile(name: string) {
  const file = publicFiles.get(name);
  return file
    ? { ...file, content: readDocumentation(file.source) }
    : undefined;
}

const articleUrls = new Map([
  [docsIndexSource, "/docs"],
  ...[...publicArticles].map(
    ([slug, source]) => [source, `/docs/read/${slug}`] as const,
  ),
]);
const filesBySource = new Map(
  [...publicFiles.values()].map((file) => [file.source, file]),
);

export function resolveDocumentationLink(href: string, source: string) {
  if (/^https?:\/\//i.test(href)) {
    const url = URL.parse(href);
    if (!url || url.username || url.password) return undefined;
    return { href: url.href };
  }
  if (/^mailto:[^\s@]+@[^\s@]+$/i.test(href)) return { href };

  const relative = repositoryTarget(href, source);
  if (!relative) return undefined;
  const { target, anchor } = relative;
  if (href.startsWith("#")) return { href: anchor };

  const article =
    articleUrls.get(target) ?? (target === "docs" ? "/docs" : undefined);
  if (article) return { href: article + anchor };
  const file = filesBySource.get(target);
  if (file)
    return {
      href: `/docs/files/${file.name}${anchor}`,
      download: file.mime !== "image/jpeg",
    };

  const kind =
    posix.extname(target) || target.endsWith("LICENSE") ? "blob" : "tree";
  return {
    href: `${repository}/${kind}/main/${target}${anchor}`,
    repository: true,
  };
}

export function markdownSection(
  markdown: string,
  title: string,
  stop?: number,
) {
  const tokens = marked.lexer(markdown);
  const start = tokens.findIndex(
    (token) => token.type === "heading" && token.text === title,
  );
  const heading = tokens[start];
  if (heading?.type !== "heading") {
    throw new Error(`Missing documentation section: ${title}`);
  }
  const end = tokens.findIndex(
    (token, index) =>
      index > start &&
      token.type === "heading" &&
      token.depth <= (stop ?? heading.depth),
  );
  return tokens
    .slice(start + 1, end < 0 ? undefined : end)
    .map((token) => token.raw)
    .join("");
}

function escapeHtml(value: string) {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[char]!,
  );
}

function renderScreenshot(href: string, alt: string, source: string) {
  const target = repositoryTarget(href, source)?.target;
  const file = target && filesBySource.get(target);
  if (!file || file.mime !== "image/jpeg") return escapeHtml(alt);
  const dimensions = file.size
    ? ` width="${file.size[0]}" height="${file.size[1]}"`
    : "";
  const src = `/docs/files/${file.name}`;
  return `<a class="docs-screenshot" href="${src}"><img src="${src}" alt="${escapeHtml(alt)}"${dimensions} loading="lazy" decoding="async"></a>`;
}

export function renderDocumentation(
  markdown: string,
  source: string,
  headingOffset = 0,
) {
  const usedIds = new Set<string>();
  const parser = new Marked({
    renderer: {
      heading({ tokens, depth }) {
        const label = this.parser.parseInline(tokens, this.parser.textRenderer);
        const base = label
          .toLowerCase()
          .trim()
          .replace(/&[\w#]+;/g, "")
          .replace(/[^\p{L}\p{N}_ -]/gu, "")
          .replace(/ /g, "-");
        let id = base;
        let suffix = 0;
        while (usedIds.has(id)) id = `${base}-${++suffix}`;
        usedIds.add(id);
        const level = Math.min(depth + headingOffset, 6);
        return `<h${level} id="${id}">${this.parser.parseInline(tokens)}</h${level}>\n`;
      },
      link({ href, tokens }) {
        const label = this.parser.parseInline(tokens);
        const target = resolveDocumentationLink(href, source);
        if (!target) return label;
        const end = target.repository
          ? ' <span class="docs-source-label">(source on GitHub)</span>'
          : "";
        return `<a href="${escapeHtml(target.href)}"${target.download ? " download" : ""}>${label}${end}</a>`;
      },
      image({ href, text }) {
        return renderScreenshot(href, text, source);
      },
      html({ text }) {
        // README uses fixed-width image tags for its phone screenshots.
        // Project only their image path and alt text, never the HTML itself.
        const image = readmeImage.exec(text);
        return image ? renderScreenshot(image[1], image[2], source) : "";
      },
    },
    hooks: {
      postprocess(html) {
        return html
          .replaceAll(
            "<table>",
            '<div class="docs-table" role="region" aria-label="Table" tabindex="0"><table>',
          )
          .replaceAll("</table>", "</table></div>");
      },
    },
  });
  return parser.parse(markdown, { async: false });
}
