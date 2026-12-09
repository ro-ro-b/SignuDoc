import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const readme = readFileSync(path.join(repoRoot, "README.md"), "utf8");

test("the clean install points to this public repository and starts all three apps", () => {
  assert.match(readme, /^git clone https:\/\/github\.com\/ro-ro-b\/SignuDoc\.git$/m);
  assert.match(readme, /^docker compose up --build$/m);
  const compose = readFileSync(path.join(repoRoot, "docker-compose.yml"), "utf8");
  for (const port of [3000, 3001, 3002, 3003]) {
    const url = "http://localhost:" + port;
    assert.ok(readme.includes(url));
    assert.ok(compose.includes("APP_URL: " + url));
  }
  assert.match(readme, /NYLLON-SOFTWARE\/SignuDoc/);
});

test("every picture and page the README and the guides link to is in the repository", () => {
  // Markdown pictures and links, and the <img> and <a> tags the README
  // centres.
  const localTarget =
    /!?\[[^\]]*\]\((?!https?:|#|mailto:)([^)\s#]+)[^)]*\)|<(?:img[^>]*\ssrc|a[^>]*\shref)="(?!https?:|#|mailto:)([^"#]+)[^"]*"/g;

  for (const document of [
    "README.md",
    "docs/self-hosting.md",
    "docs/dual-release-quickstart.md",
    "docs/development.md",
    "docs/guides/agents-sandbox.md",
  ]) {
    const text = readFileSync(path.join(repoRoot, document), "utf8");
    const targets = [...text.matchAll(localTarget)].map(
      (match) => match[1] ?? match[2] ?? "",
    );

    assert.ok(targets.length > 0, document);

    for (const target of targets) {
      assert.ok(
        existsSync(path.join(repoRoot, path.dirname(document), target)),
        `${document}: ${target}`,
      );
    }
  }
});
