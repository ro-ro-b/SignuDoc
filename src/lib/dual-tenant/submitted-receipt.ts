import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../utils/canonical-json.ts";
import { TenantError } from "./protocol.ts";
import type { TenantContext } from "./context.ts";
import type { ActionLogRead } from "./contract.ts";

type Attempt = {
  actor: string;
  template_id: string | null;
  nonce: number | null;
  action_id: string | null;
  snapshot: unknown;
};

export type ReceiptTarget = {
  area: "intake" | "negotiations";
  id: string;
  kind: "grant" | "exercise" | "opening" | "proposal" | "acceptance";
  reference: string;
};

export type ReceiptCheck = ReceiptTarget & { until: number; proof: string };
export const reviewReceipt = () =>
  new TenantError(
    "not_ready",
    "Review the saved action. Its exact receipt could not be confirmed.",
    409,
  );

export class SubmittedReceipt extends TenantError {
  readonly check: ReceiptCheck;
  constructor(check: ReceiptCheck) {
    super("not_ready", "Checking the submitted action on Dual…", 202);
    this.check = check;
  }
}

function proof(
  c: TenantContext,
  row: Attempt,
  target: ReceiptTarget,
  until: number,
) {
  return createHmac("sha256", c.key.key)
    .update("signudoc/submitted-receipt/v1|")
    .update(
      canonicalJson([
        target.area,
        target.id,
        target.kind,
        target.reference,
        until,
        row.actor,
        row.template_id,
        row.nonce,
        row.action_id,
        row.snapshot,
      ]),
    )
    .digest("hex");
}

export function receiptCheck(
  c: TenantContext,
  row: Attempt,
  target: ReceiptTarget,
  existing?: unknown,
): ReceiptCheck {
  if (!row.template_id || row.nonce === null || !row.action_id)
    throw reviewReceipt();
  if (existing === undefined) {
    const until = c.now() + 45_000;
    return { ...target, until, proof: proof(c, row, target, until) };
  }
  if (
    !existing ||
    typeof existing !== "object" ||
    !("until" in existing) ||
    typeof existing.until !== "number" ||
    !Number.isSafeInteger(existing.until) ||
    existing.until <= c.now() ||
    !("proof" in existing) ||
    typeof existing.proof !== "string" ||
    !/^[0-9a-f]{64}$/.test(existing.proof) ||
    !timingSafeEqual(
      Buffer.from(existing.proof, "hex"),
      Buffer.from(proof(c, row, target, existing.until), "hex"),
    )
  )
    throw reviewReceipt();
  return { ...target, until: existing.until, proof: existing.proof };
}

// Only absence in the exact action query or an explicitly pending matching mint can advance the poll.
export function checkSubmittedLog(
  rows: ActionLogRead[],
  a: Attempt,
  check: ReceiptCheck,
  dataHash: string,
) {
  if (!rows.length) throw new SubmittedReceipt(check);
  const l = rows[0];
  if (
    rows.length !== 1 ||
    l.id !== a.action_id ||
    l.account?.toLowerCase() !== a.actor ||
    l.nonce !== a.nonce ||
    l.name !== "mint" ||
    (l.params.templateId !== null && l.params.templateId !== a.template_id) ||
    (l.params.num !== null && l.params.num !== 1) ||
    (l.dataHash !== null && l.dataHash !== dataHash)
  )
    throw reviewReceipt();
  if (
    l.affected.length > 1 ||
    l.affected.some(
      (obj) => obj.templateId !== null && obj.templateId !== a.template_id,
    )
  )
    throw reviewReceipt();
  if (["pending", "queued", "processing", "submitted"].includes(l.status))
    throw new SubmittedReceipt(check);
  if (l.status !== "completed") throw reviewReceipt();
}

// Cap the whole readback, including a chain of previously recorded versions.
export function receiptReadContext(c: TenantContext): TenantContext {
  const deadline = AbortSignal.timeout(12_000);
  function bounded<T extends TenantContext["transport"]>(transport: T): T {
    const original = transport.fetch ?? fetch;
    return {
      ...transport,
      limits: {
        attempts: 1,
        backoffMs: [],
        maxResponseBytes: transport.limits?.maxResponseBytes ?? 524288,
        timeoutMs: 4000,
      },
      fetch: (url: RequestInfo | URL, init?: RequestInit) =>
        original(url, {
          ...init,
          signal: init?.signal
            ? AbortSignal.any([init.signal, deadline])
            : deadline,
        }),
    };
  }
  return {
    ...c,
    transport: bounded(c.transport),
    workspace: { ...c.workspace, transport: bounded(c.workspace.transport) },
  };
}
