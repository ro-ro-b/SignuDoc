import assert from "node:assert/strict";
import { test } from "node:test";

import { buildVercelConfig } from "../../vercel.ts";

// vercel.ts replaced vercel.json. Without Dual hosted mode it must say
// exactly what vercel.json said; with it, one cron job more.

const UPSTREAM = {
  buildCommand: "node db/migrate.mjs --optional && next build",
  crons: [
    { path: "/api/internal/retention", schedule: "0 9 * * *" },
    { path: "/api/internal/backup", schedule: "0 8 * * *" },
  ],
};

test("an install without Dual hosted mode gets exactly the old vercel.json", () => {
  for (const env of [{}, { DUAL_HOSTED: "" }, { DUAL_HOSTED: "0" }]) {
    assert.deepEqual(buildVercelConfig(env), UPSTREAM);
  }
});

test("the excluded hosted worker has no schedule", () => {
  assert.deepEqual(buildVercelConfig({ DUAL_HOSTED: "1" }), {
    ...UPSTREAM,
    crons: [
      ...UPSTREAM.crons,
    ],
  });
});

test("the kickoff schedule runs only when the full agreement worker is absent", () => {
  const narrow = buildVercelConfig({ DUAL_KICKOFF_CRON: "1" }).crons;
  assert.deepEqual(narrow, [
    ...UPSTREAM.crons,
    { path: "/api/internal/dual-tenant-kickoffs", schedule: "*/5 * * * *" },
  ]);
  const full = buildVercelConfig({
    DUAL_KICKOFF_CRON: "1",
    DUAL_TENANT_CRON: "1",
  }).crons;
  assert.deepEqual(full, [
    ...UPSTREAM.crons,
    { path: "/api/internal/dual-tenant", schedule: "*/5 * * * *" },
  ]);
});

test("only an opted-in combined Sandbox installation adds the review watch schedule", () => {
  const enabled = {
    DUAL_HOSTED: "1",
    DUAL_TENANT_CRON: "1",
    SIGNUDOC_AGENT_REVIEW_CRON: "1",
  };
  const expected = {
    ...buildVercelConfig({ DUAL_HOSTED: "1", DUAL_TENANT_CRON: "1" }),
    crons: [
      ...UPSTREAM.crons,
      { path: "/api/internal/dual-tenant", schedule: "*/5 * * * *" },
      { path: "/api/internal/agent-review-watches", schedule: "*/15 * * * *" },
    ],
  };
  assert.deepEqual(buildVercelConfig(enabled), expected);
  assert.deepEqual(
    buildVercelConfig({ ...enabled, DUAL_WORKSPACE_NETWORK: " Sandbox " }),
    expected,
  );
  for (const network of ["mainnet", "invalid"]) {
    assert.deepEqual(
      buildVercelConfig({
        DUAL_WORKSPACE_NETWORK: network,
        SIGNUDOC_AGENT_REVIEW_CRON: "1",
      }),
      UPSTREAM,
    );
  }
  assert.deepEqual(
    buildVercelConfig({ SIGNUDOC_AGENT_REVIEW_CRON: "0" }),
    UPSTREAM,
  );
});

test("three product deployments leave shared jobs and migrations with the existing installation", () => {
  for (const app of ["issuance", "agreements", "agents"]) {
    assert.deepEqual(
      buildVercelConfig({
        SIGNUDOC_APP: app,
        DUAL_TENANT_CRON: "1",
        SIGNUDOC_AGENT_REVIEW_CRON: "1",
      }),
      { buildCommand: "next build", crons: [] },
    );
  }
  assert.throws(() => buildVercelConfig({ SIGNUDOC_APP: "other" }));
});
