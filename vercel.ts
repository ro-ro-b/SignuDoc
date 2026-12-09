import { reviewWatchCronEnabled } from "./src/lib/agent-reviews/runner-config.ts";

// Vercel evaluates this configuration at build time. Frequent jobs are
// opt-in because they require a Vercel plan that supports their schedules.

type CronJob = { path: string; schedule: string };

// Workspace agreements (src/lib/dual-tenant) move on by themselves after
// each signature and whenever the sender's page is open. With
// DUAL_TENANT_CRON=1 (a plan that allows frequent cron jobs) they are also
// moved on every five minutes when nobody is looking.
export const DUAL_TENANT_CRON: CronJob = {
  path: "/api/internal/dual-tenant",
  schedule: "*/5 * * * *",
};

export function buildVercelConfig(
  env: Readonly<Record<string, string | undefined>>,
) {
  // The compatibility installation operates the shared database and schedules.
  if (env.SIGNUDOC_APP?.trim()) {
    if (
      !["issuance", "agreements", "agents"].includes(env.SIGNUDOC_APP.trim())
    ) {
      throw new Error("Invalid SIGNUDOC_APP");
    }
    return { buildCommand: "next build", crons: [] };
  }

  const crons: CronJob[] = [
    { path: "/api/internal/retention", schedule: "0 9 * * *" },
    { path: "/api/internal/backup", schedule: "0 8 * * *" },
  ];

  if (env.DUAL_TENANT_CRON?.trim() === "1") {
    crons.push(DUAL_TENANT_CRON);
  } else if (env.DUAL_KICKOFF_CRON?.trim() === "1") {
    // Only advance agreements whose owner authorized automatic invitations.
    crons.push({
      path: "/api/internal/dual-tenant-kickoffs",
      schedule: "*/5 * * * *",
    });
  }
  if (reviewWatchCronEnabled(env)) {
    crons.push({
      path: "/api/internal/agent-review-watches",
      schedule: "*/15 * * * *",
    });
  }

  return {
    buildCommand: "node db/migrate.mjs --optional && next build",
    crons,
  };
}

export const config = buildVercelConfig(process.env);
if (process.env.SIGNUDOC_INSPECT_INSTALLATION_SEAL === "1") {
  config.buildCommand =
    "node scripts/inspect-installation-seal.ts && " + config.buildCommand;
}

// An operator can request one fictional signed PDF on a staged production
// build. Regular releases and project schedules use the normal build command.
if (process.env.SIGNUDOC_SEAL_PROOF_FROM) {
  if (
    process.env.VERCEL_ENV !== "production" ||
    process.env.SIGNUDOC_APP?.trim() ||
    process.env.SEAL_REQUIRE_ML_DSA_65 !== "true" ||
    !/^(?:[a-f0-9]{64}|empty)$/.test(process.env.SIGNUDOC_SEAL_PROOF_FROM)
  ) {
    throw new Error(
      "Installation proof requires an explicit production installation and strict seal policy.",
    );
  }
  config.buildCommand =
    "node scripts/prove-installation-seal.ts --release-proof && " +
    config.buildCommand;
}
