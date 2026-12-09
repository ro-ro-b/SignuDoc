// Browser-safe view contract. No database, authority, keys or native write logic.
export type BulkRowInput = {
  title: string;
  guests: Array<{ name: string; email: string }>;
};
export type BulkPlan = {
  templateId: string;
  expiresInDays: number;
  rows: BulkRowInput[];
};
export type BulkBatchView = {
  batchId: string;
  state:
    | "pending"
    | "ready"
    | "held"
    | "dispatched"
    | "cancel_pending"
    | "cancelled";
  canContinue?: boolean;
  reason: string | null;
  rowCount: number;
  nativeReadback: "not_checked" | "verified" | "blocked";
  native: null | {
    templateId: string;
    objectId: string;
    actionId: string;
    nonce: number;
    stateHash: string;
    previousStateHash: string | null;
    stateChangeId: string;
    snapshot: {
      stage: "authorized" | "running" | "held" | "dispatched" | "cancelled";
      revision: number;
      prepared_count: number;
      dispatched_count: number;
    };
  };
  rows: Array<{
    position: number;
    state: string;
    envelopeId: string | null;
    businessRef: string | null;
    reason: string | null;
  }>;
};

export function safeBulkId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function safeBulkAttempt(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16,80}$/.test(value);
}

/** Only opaque identifiers go into a reopen URL; never titles or recipients. */
export function bulkReopenPath(
  kind: "batch" | "attempt",
  value: string,
): string {
  if (kind === "attempt" ? !safeBulkAttempt(value) : !safeBulkId(value))
    throw new Error("Invalid batch reference.");
  return `/workspace/bulk-send?${kind}=${encodeURIComponent(value)}`;
}

export function bulkPlanProblem(
  plan: BulkPlan,
  roleCount: number,
): string | null {
  if (!safeBulkId(plan.templateId))
    return "Choose a reusable agreement template.";
  if (
    !Number.isInteger(plan.expiresInDays) ||
    plan.expiresInDays < 1 ||
    plan.expiresInDays > 60
  )
    return "Choose a deadline from 1 to 60 days.";
  if (plan.rows.length < 2 || plan.rows.length > 10)
    return "Add 2 to 10 agreements.";
  if (!Number.isInteger(roleCount) || roleCount < 1 || roleCount > 10)
    return "This template's roles cannot be used.";
  for (const [index, row] of plan.rows.entries()) {
    if (!row.title.trim() || row.title.length > 160)
      return `Give agreement ${index + 1} a title of up to 160 characters.`;
    if (
      row.guests.length !== roleCount ||
      row.guests.some(
        (guest) =>
          !guest.name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email),
      )
    )
      return `Complete every role's name and email in agreement ${index + 1}.`;
    if (
      new Set(row.guests.map((guest) => guest.email.trim().toLowerCase()))
        .size !== roleCount
    )
      return `Use a different email for each role in agreement ${index + 1}.`;
  }
  return null;
}

export function readBulkBatch(value: unknown): BulkBatchView | null {
  if (typeof value !== "object" || value === null) return null;
  const batch = value as BulkBatchView;
  if (
    !safeBulkId(batch.batchId) ||
    (batch.canContinue !== undefined &&
      typeof batch.canContinue !== "boolean") ||
    !["not_checked", "verified", "blocked"].includes(batch.nativeReadback) ||
    (batch.reason !== null && typeof batch.reason !== "string") ||
    ![
      "pending",
      "ready",
      "held",
      "dispatched",
      "cancel_pending",
      "cancelled",
    ].includes(batch.state) ||
    !Number.isInteger(batch.rowCount) ||
    batch.rowCount < 2 ||
    batch.rowCount > 10 ||
    !Array.isArray(batch.rows) ||
    batch.rows.length !== batch.rowCount
  )
    return null;
  if (
    batch.rows.some(
      (row, index) =>
        !row ||
        row.position !== index + 1 ||
        ![
          "planned",
          "draft_intent",
          "draft_ready",
          "record_pending",
          "issued",
          "send_intent",
          "dispatched",
          "held",
        ].includes(row.state) ||
        (row.reason !== null && typeof row.reason !== "string") ||
        (row.businessRef !== null && typeof row.businessRef !== "string") ||
        (row.envelopeId !== null &&
          row.envelopeId !== undefined &&
          !safeBulkId(row.envelopeId)),
    )
  )
    return null;
  if (batch.native !== null) {
    const native = batch.native;
    if (
      !native ||
      !safeBulkId(native.objectId) ||
      !safeBulkId(native.actionId) ||
      !safeBulkId(native.templateId) ||
      typeof native.stateHash !== "string" ||
      !native.snapshot ||
      !["authorized", "running", "held", "dispatched", "cancelled"].includes(
        native.snapshot.stage,
      ) ||
      !Number.isInteger(native.snapshot.revision)
    )
      return null;
  } else if (batch.nativeReadback === "verified") return null;
  if (
    batch.state === "cancelled" &&
    batch.native?.snapshot.stage !== "cancelled"
  )
    return null;
  return batch;
}

/** A missing first authorization can be explicitly attempted; a ready record with failed readback is held. */
export function canAdvanceBulk(batch: BulkBatchView): boolean {
  return (
    batch.canContinue !== false &&
    (batch.state === "pending" ||
      (batch.state === "ready" && batch.nativeReadback !== "blocked"))
  );
}

export function canCancelBulk(batch: BulkBatchView): boolean {
  return (
    batch.state === "ready" &&
    batch.nativeReadback === "verified" &&
    batch.native?.snapshot.stage === "authorized" &&
    batch.rows.every((row) => row.state === "planned")
  );
}

/** Mainnet always exposes the local draft before offering its paid row review. */
export function bulkNextAction(
  batch: BulkBatchView,
  mainnet: boolean,
): "authorize" | "prepare" | "send" {
  const row = batch.rows.find((item) => item.state !== "dispatched");
  if (batch.state === "pending" || !row) return "authorize";
  return mainnet && row.state === "planned" ? "prepare" : "send";
}
