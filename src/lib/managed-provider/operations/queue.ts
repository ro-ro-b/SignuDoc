// The operations work queue: one row per scoped client item that needs a
// person or a safe Dual readback. Rows carry operations metadata only. Titles,
// file names, contact details, signing or download links, amounts and the
// private bytes or fingerprints of documents and receipts stay with the
// client, whose signed-in owner opens the full item through `handoff`.

export type NextParty = "client_owner" | "client_participants" | "signudoc";

export const NEXT_PARTY_LABELS: Record<NextParty, string> = {
  client_owner: "Client owner",
  client_participants: "Client’s guests or reviewers",
  signudoc: "SignuDoc (automatic)",
};

/**
 * What is known about the item's latest Dual write.
 * - none: no Dual write is in flight.
 * - pending: Dual accepted the write; only the exact readback is outstanding.
 * - uncertain: the write may or may not have applied. It must be read back
 *   and reconciled by its action number before anything else happens.
 * - failed: Dual definitely did not apply it, so nothing changed on Dual.
 */
export type DualWriteState = "none" | "pending" | "uncertain" | "failed";

export const DUAL_WRITE_LABELS: Record<DualWriteState, string> = {
  none: "No Dual write in flight",
  pending: "Dual accepted, readback pending",
  uncertain: "Dual outcome uncertain",
  failed: "Not applied on Dual",
};

export type Urgency = "attention" | "action" | "watch";

export type OperationsEvidence = {
  label: string;
  kind: "object" | "action" | "template";
  value: string;
};

export type OperationsItem = {
  key: string;
  kind: "agreement" | "document" | "booking" | "job";
  clientWorkspaceId: string;
  clientName: string;
  /** A non-private description of the item, such as "Agreement". */
  label: string;
  /** A short, non-private handle that the client owner can match. */
  handle: string;
  stage: string;
  urgency: Urgency;
  next: { party: NextParty; label: string } | null;
  dualWrite: { state: DualWriteState; detail: string } | null;
  /** The safe readback or reconciliation step, never a resend or reissue. */
  safeStep: string | null;
  evidence: OperationsEvidence[];
  /** Milliseconds since the epoch; dateOnly when the source has no time. */
  deadline: { at: number; label: string; dateOnly: boolean } | null;
  /** A path in the client's own workspace, for its signed-in owner. */
  handoff: { path: string; label: string } | null;
  /** Milliseconds since the epoch, when known. */
  since: number | null;
};

export type ClientQueueSummary = {
  attention: number;
  action: number;
  watch: number;
  /** Open items that need nobody right now, such as guests with time left. */
  onTrack: number;
  /** Candidates beyond the per-client read limit, not examined here. */
  notExamined: number;
};

export type QueueSection = {
  items: OperationsItem[];
  summaries: Map<string, ClientQueueSummary>;
  /** Clients whose part of this section could not be read, with the reason. */
  unavailable: Array<{ clientWorkspaceId: string; reason: string }>;
};

export const DEADLINE_WATCH_MS = 3 * 24 * 60 * 60 * 1000;
export const PER_CLIENT_LIMIT = 25;

export function emptySummary(): ClientQueueSummary {
  return { attention: 0, action: 0, watch: 0, onTrack: 0, notExamined: 0 };
}

export function summaryFor(
  summaries: Map<string, ClientQueueSummary>,
  clientWorkspaceId: string,
): ClientQueueSummary {
  let summary = summaries.get(clientWorkspaceId);
  if (!summary) {
    summary = emptySummary();
    summaries.set(clientWorkspaceId, summary);
  }
  return summary;
}

export function emptySection(): QueueSection {
  return { items: [], summaries: new Map(), unavailable: [] };
}

/** Last characters of an opaque identifier, enough for a person to match. */
export function shortHandle(value: string, keep = 6): string {
  return value.length <= keep ? value : `…${value.slice(-keep)}`;
}

/** SDOC-ABCD…1234 style references: the prefix and the last four only. */
export function maskedReference(reference: string): string {
  const dash = reference.indexOf("-");
  const prefix = dash > 0 ? reference.slice(0, dash) : "REF";
  return `${prefix}-…${reference.slice(-4)}`;
}

const urgencyRank: Record<Urgency, number> = {
  attention: 0,
  action: 1,
  watch: 2,
};

/** Most urgent first; then the nearest deadline; then the oldest item. */
export function compareItems(a: OperationsItem, b: OperationsItem): number {
  return (
    urgencyRank[a.urgency] - urgencyRank[b.urgency] ||
    (a.deadline?.at ?? Number.POSITIVE_INFINITY) -
      (b.deadline?.at ?? Number.POSITIVE_INFINITY) ||
    (a.since ?? Number.POSITIVE_INFINITY) -
      (b.since ?? Number.POSITIVE_INFINITY) ||
    a.key.localeCompare(b.key)
  );
}

export function mergeSections(sections: QueueSection[]): QueueSection {
  const merged = emptySection();
  for (const section of sections) {
    merged.items.push(...section.items);
    merged.unavailable.push(...section.unavailable);
    for (const [client, summary] of section.summaries) {
      const total = summaryFor(merged.summaries, client);
      total.attention += summary.attention;
      total.action += summary.action;
      total.watch += summary.watch;
      total.onTrack += summary.onTrack;
      total.notExamined += summary.notExamined;
    }
  }
  merged.items.sort(compareItems);
  return merged;
}

export function countItem(section: QueueSection, item: OperationsItem) {
  section.items.push(item);
  summaryFor(section.summaries, item.clientWorkspaceId)[item.urgency] += 1;
}

export function safeStepFor(state: DualWriteState | undefined): string | null {
  return state && state !== "none" ? SAFE_STEPS[state] : null;
}

export const SAFE_STEPS = {
  uncertain:
    "Reconcile before anything else: the client owner reopens this item, which reads the saved write back from Dual by its action number. It is never resent or reissued blindly.",
  pending:
    "Dual accepted the write. Opening the item reads the exact result back from Dual; nothing needs to be sent again.",
  failed:
    "Dual did not apply this write, so nothing changed on Dual. The client owner reviews the cause; any retry runs through the item’s own checked flow, not from here.",
} as const;
