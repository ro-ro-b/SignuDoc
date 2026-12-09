import type { ProgressRecord, ProgressStep } from "./types.ts";

export function focusStep(record: ProgressRecord): ProgressStep | undefined {
  return (
    record.steps.find((step) => step.state === "attention") ??
    record.steps.find((step) => step.state === "current") ??
    record.steps.findLast((step) => step.state === "complete") ??
    record.steps[0]
  );
}

export const progressViews = {
  stage: "Stage",
  map: "Handoff map",
  next: "Whose turn?",
} as const;
export type ProgressView = keyof typeof progressViews;
export function progressView(value: unknown): ProgressView {
  return value === "map" || value === "next" ? value : "stage";
}

export function previousProgressDestination(record: unknown, view: unknown) {
  const match =
    typeof record === "string" &&
    /^(agreement|job):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
      record,
    );
  if (!match) return "/workspace";
  const path =
    match[1].toLowerCase() === "job"
      ? "/agent-jobs/"
      : "/workspace/agreements/";
  return (
    path +
    match[2].toLowerCase() +
    "?progress=" +
    progressView(view === "queue" ? "next" : view) +
    "#item-progress"
  );
}
