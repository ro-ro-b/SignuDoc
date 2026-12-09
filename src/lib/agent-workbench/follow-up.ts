import type { evaluateWorkPlan, WorkPlan } from "./model.ts";

const referencePattern =
  /^([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})\.([1-9]\d{0,9})$/i;

export function followUpReference(value: unknown) {
  if (typeof value !== "string" || value.trim() !== value) return null;
  const match = referencePattern.exec(value);
  if (!match || Number(match[2]) > 2147483647) return null;
  return { caseId: match[1], version: Number(match[2]) };
}

export function workFollowUp(record: {
  id: string;
  version: number;
  plan: WorkPlan;
  result: ReturnType<typeof evaluateWorkPlan>;
}) {
  const open = record.result.findings.filter((f) => f.status !== "pass");
  if (open.length === 0) return undefined;
  const labels = open.map((f) => "- " + f.label.replace(/\s+/g, " "));
  const lead =
    record.plan.question +
    "\n\nInvestigate these open checks from version " +
    record.version +
    ":";
  // Keep whole check names within the private job request limit.
  const lines = [lead];
  for (const label of labels) {
    if ([...lines, label].join("\n").length > 2320) {
      lines.push(
        "Additional open checks remain in the owner’s private review.",
      );
      break;
    }
    lines.push(label);
  }
  return {
    reference: record.id + "." + record.version,
    title: ("Follow up on " + record.plan.name.replace(/\s+/g, " ")).slice(
      0,
      160,
    ),
    request: lines.join("\n"),
    deliverable:
      "For each listed check, report what the evidence supports, cite the source, and identify anything still unresolved.",
  };
}
