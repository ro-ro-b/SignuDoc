import { timingSafeEqual } from "node:crypto";

import { after, NextResponse } from "next/server";

import { tenantContextOrNull } from "@/lib/dual-tenant/context";
import { runKickoffWorker } from "@/lib/dual-tenant/kickoff";
import { scan } from "@/lib/verified-events/outbox";
import { runReminderTimers } from "@/lib/dual-tenant/reminder-timer-worker";
import {
  runTenantWorker,
  TENANT_WORK_BUDGET_MS,
} from "@/lib/dual-tenant/worker";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import { getClientIpAddress } from "@/lib/security/request";
import { readEnv } from "@/lib/utils/env";

// Moves every open workspace agreement on: reads Dual back, records the
// stages that are due with each agreement's own key, and releases what
// waits on them. For a scheduler: Vercel's cron (CRON_SECRET) or one of your
// own (DUAL_TENANT_WORKER_SECRET). Closed, not open, without a secret.

const NO_STORE = { "cache-control": "private, no-store" };

function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);

  return a.length === b.length && timingSafeEqual(a, b);
}

type WorkerScope = "all" | "kickoffs" | "settlement";

function authorized(request: Request, scope: WorkerScope): boolean {
  const names = scope === "settlement"
    ? ["SIGNUDOC_LOCAL_AGREEMENT_WORKER_SECRET"]
    : ["DUAL_TENANT_WORKER_SECRET", "CRON_SECRET"];
  const secrets = names
    .map((name) => readEnv(process.env, name))
    .filter((secret): secret is string => Boolean(secret));
  const presented = /^Bearer (.+)$/.exec(
    request.headers.get("authorization") ?? "",
  )?.[1];

  return Boolean(
    presented && secrets.some((secret) => sameSecret(presented, secret)),
  );
}

export async function handleTenantWorker(
  request: Request,
  scope: WorkerScope,
) {
  const path = new URL(request.url).pathname;
  const deadline = Date.now() + TENANT_WORK_BUDGET_MS;
  const context = tenantContextOrNull();

  if (!context) {
    return NextResponse.json(
      { error: "Not found." },
      { headers: NO_STORE, status: 404 },
    );
  }

  if (!authorized(request, scope)) {
    logSecurityEvent("warn", {
      category: "dual_tenant_worker",
      ipAddress: getClientIpAddress(request.headers),
      message: "Workspace agreement worker called without a valid secret.",
      path,
    });

    return NextResponse.json(
      { error: "Unauthorized." },
      { headers: NO_STORE, status: 401 },
    );
  }

  try {
    if (scope === "kickoffs") {
      const agreements = await runKickoffWorker(context, 5, deadline);
      return NextResponse.json({ agreements }, { headers: NO_STORE });
    }

    if (scope === "settlement") {
      const agreements = await runTenantWorker(context, 5, deadline);
      return NextResponse.json({ agreements }, { headers: NO_STORE });
    }

    const [agreementRun, timerRun] = await Promise.allSettled([
      runTenantWorker(context, 5, deadline),
      runReminderTimers(context),
    ]);
    if (timerRun.status === "rejected")
      console.warn(
        "[reminder-timers] Scheduled reminders could not be checked.",
      );
    if (agreementRun.status === "rejected") throw agreementRun.reason;
    const agreements = agreementRun.value;
    if (process.env.SIGNUDOC_WEBHOOK_DESTINATIONS?.trim()) {
      // Delivery has its own durable journal. It cannot interrupt agreement release.
      after(async () => {
        try {
          await scan(context);
        } catch {
          console.warn(
            "[verified-events] Scheduled completion delivery could not be checked.",
          );
        }
      });
    }
    return NextResponse.json({ agreements }, { headers: NO_STORE });
  } catch (error) {
    logRouteError(error, {
      category: "dual_tenant_worker",
      message: "The workspace agreement worker failed.",
      path,
    });

    return NextResponse.json(
      { error: "The worker failed; nothing was sent twice." },
      { headers: NO_STORE, status: 500 },
    );
  }
}
