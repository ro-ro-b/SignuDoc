import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  checkForUpdate,
  clearUpdateCheckCache,
  compareVersions,
  getDeployRepository,
  getRunningCommit,
  getRunningVersion,
  getUpdateStatus,
  toReleaseInfo,
} from "./software-update.ts";

beforeEach(() => clearUpdateCheckCache());

function release(overrides: Record<string, unknown> = {}) {
  return {
    body: "## Added\n- Update checks",
    draft: false,
    html_url: "https://github.com/ro-ro-b/SignuDoc/releases/tag/v0.2.0",
    name: "SignuDoc 0.2.0",
    prerelease: false,
    published_at: "2026-11-15T10:00:00Z",
    tag_name: "v0.2.0",
    ...overrides,
  };
}

function fakeFetch(
  response: () => Response,
  comparison = () => Response.json({ status: "ahead" }),
) {
  const requests: Request[] = [];
  const impl: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return Promise.resolve(
      request.url.includes("/compare/") ? comparison() : response(),
    );
  };

  return { calls: () => requests.length, requests, impl };
}

test("versions compare by number, and a pre-release comes first", () => {
  assert.ok(compareVersions("0.1.0", "0.2.0") < 0);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.equal(compareVersions("v1.2.3", "1.2.3"), 0);
  assert.ok(compareVersions("1.0.0-beta.1", "1.0.0") < 0);
  assert.equal(compareVersions("not a version", "1.0.0"), 0);
});

test("the running version and commit come from the build", () => {
  assert.equal(
    getRunningVersion({ NEXT_PUBLIC_SIGNUDOC_VERSION: "0.2.0" }),
    "0.2.0",
  );
  assert.equal(getRunningVersion({}), "0.0.0");
  assert.equal(
    getRunningCommit({
      VERCEL_GIT_COMMIT_SHA: "8678487b2550620e9f8141f6c78c333421127d9c",
    }),
    "8678487",
  );
  assert.equal(getRunningCommit({ VERCEL_GIT_COMMIT_SHA: "<script>" }), null);
});

test("the deploy repository comes from Vercel's git variables", () => {
  const repository = getDeployRepository({
    VERCEL_ENV: "production",
    VERCEL_GIT_COMMIT_REF: "main",
    VERCEL_GIT_PROVIDER: "github",
    VERCEL_GIT_REPO_OWNER: "acme",
    VERCEL_GIT_REPO_SLUG: "signudoc",
  });

  assert.deepEqual(repository, {
    actionsUrl:
      "https://github.com/acme/signudoc/actions/workflows/update-signudoc.yml",
    addWorkflowUrl:
      "https://github.com/acme/signudoc/new/main?filename=.github%2Fworkflows%2Fupdate-signudoc.yml",
    branch: "main",
    isUpstream: false,
    owner: "acme",
    slug: "signudoc",
    url: "https://github.com/acme/signudoc",
  });
});

test("no deploy repository off GitHub, or with odd names", () => {
  assert.equal(getDeployRepository({}), null);
  assert.equal(
    getDeployRepository({
      VERCEL_GIT_PROVIDER: "gitlab",
      VERCEL_GIT_REPO_OWNER: "acme",
      VERCEL_GIT_REPO_SLUG: "signudoc",
    }),
    null,
  );
  assert.equal(
    getDeployRepository({
      VERCEL_GIT_PROVIDER: "github",
      VERCEL_GIT_REPO_OWNER: "acme/../x",
      VERCEL_GIT_REPO_SLUG: "signudoc",
    }),
    null,
  );
});

test("a preview deployment still points at main, and upstream is recognised", () => {
  const repository = getDeployRepository({
    VERCEL_ENV: "preview",
    VERCEL_GIT_COMMIT_REF: "signudoc-update/v0.2.0",
    VERCEL_GIT_PROVIDER: "github",
    VERCEL_GIT_REPO_OWNER: "RO-RO-B",
    VERCEL_GIT_REPO_SLUG: "SigNuDoc",
  });

  assert.equal(repository?.branch, "main");
  assert.equal(repository?.isUpstream, true);
});

test("release info is read from GitHub's answer", () => {
  assert.deepEqual(toReleaseInfo(release()), {
    name: "SignuDoc 0.2.0",
    notes: "## Added\n- Update checks",
    publishedAt: "2026-11-15T10:00:00Z",
    tag: "v0.2.0",
    url: "https://github.com/ro-ro-b/SignuDoc/releases/tag/v0.2.0",
    version: "0.2.0",
  });
  assert.equal(toReleaseInfo(release({ prerelease: true })), null);
  assert.equal(toReleaseInfo(release({ draft: true })), null);
  assert.equal(toReleaseInfo(release({ tag_name: "v0.2.0-rc.1" })), null);
  assert.equal(toReleaseInfo(release({ tag_name: "latest" })), null);
  // A link anywhere else is replaced with the project's own.
  assert.equal(
    toReleaseInfo(release({ html_url: "https://evil.example/x" }))?.url,
    "https://github.com/ro-ro-b/SignuDoc/releases/tag/v0.2.0",
  );
});

test("a newer release is an update, and the answer is cached", async () => {
  const github = fakeFetch(() => Response.json(release()));
  const first = await checkForUpdate({
    current: "0.1.0",
    fetchImpl: github.impl,
  });
  const second = await checkForUpdate({
    current: "0.1.0",
    fetchImpl: github.impl,
  });

  assert.equal(first.ok && first.updateAvailable, true);
  assert.deepEqual(second, first);
  assert.equal(github.calls(), 2);
  assert.equal(
    github.requests[1].url,
    "https://api.github.com/repos/ro-ro-b/SignuDoc/compare/v0.2.0...main?per_page=1",
  );
  assert.equal(
    github.requests[0].url,
    "https://api.github.com/repos/ro-ro-b/SignuDoc/releases/latest",
  );
  assert.equal(github.requests[0].headers.has("authorization"), false);
  assert.equal(github.requests[0].redirect, "error");
});

test("an unverified or off-branch release cannot be offered as an update", async () => {
  for (const comparison of [
    () => Response.json({ status: "diverged" }),
    () => new Response(null, { status: 404 }),
  ]) {
    clearUpdateCheckCache();
    const github = fakeFetch(() => Response.json(release()), comparison);
    const result = await checkForUpdate({
      current: "0.1.0",
      fetchImpl: github.impl,
    });
    assert.equal(result.ok, false);
    assert.match(
      result.error,
      /Could not confirm release v0.2.0 on the main branch/,
    );
  }
});

test("the same release is not an update", async () => {
  const github = fakeFetch(() => Response.json(release()));
  const result = await checkForUpdate({
    current: "0.2.0",
    fetchImpl: github.impl,
  });

  assert.equal(result.ok && result.updateAvailable, false);
});

test("failures are reported, not thrown, and retried sooner", async () => {
  let now = 1_000_000;
  const limited = fakeFetch(() => new Response("{}", { status: 403 }));
  const result = await checkForUpdate({
    current: "0.1.0",
    fetchImpl: limited.impl,
    now: () => now,
  });

  assert.equal(result.ok, false);
  assert.match(!result.ok ? result.error : "", /limiting/);

  now += 6 * 60 * 1000;
  const offline = fakeFetch(() => {
    throw new TypeError("fetch failed");
  });
  const later = await checkForUpdate({
    current: "0.1.0",
    fetchImpl: offline.impl,
    now: () => now,
  });

  assert.equal(offline.calls(), 1);
  assert.match(!later.ok ? later.error : "", /could not be reached/);
});

test("a private fork or an unpublished release leaves the install on its candidate", async () => {
  const none = fakeFetch(() => new Response("{}", { status: 404 }));
  const missing = await checkForUpdate({
    current: "0.1.0",
    fetchImpl: none.impl,
  });

  assert.equal(missing.ok, true);
  assert.equal(missing.latest, null);
  assert.equal(missing.updateAvailable, false);
  assert.equal(none.calls(), 1);
  const status = getUpdateStatus(missing, {});
  assert.equal(
    status.releasesUrl,
    "https://github.com/ro-ro-b/SignuDoc/releases",
  );
  assert.equal(
    status.docsUrl,
    "https://github.com/ro-ro-b/SignuDoc/blob/main/docs/self-hosting.md#keep-your-install-up-to-date",
  );
  assert.equal(
    status.workflowSourceUrl,
    "https://github.com/ro-ro-b/SignuDoc/blob/main/.github/workflows/update-signudoc.yml",
  );
});
