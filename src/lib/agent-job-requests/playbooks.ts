import {
  checkedDraft,
  type RequestDraft,
} from "../../../scripts/agent-private-jobs/request-draft.mjs";
import { blankRequest } from "./compose.ts";

type Brief = Pick<
  RequestDraft,
  "title" | "request" | "deliverable" | "criteria" | "pricing"
>;

export type Playbook = { id: string; name: string; brief: Brief };

export const starterPlaybooks: ReadonlyArray<
  Playbook & { description: string }
> = [
  {
    id: "compare-versions",
    name: "Compare document versions",
    description: "A change table backed by both source documents.",
    brief: {
      title: "Compare two document versions",
      request:
        "Compare {{original reference}} with {{revised reference}}. Focus on {{decision or sections to review}}.",
      deliverable:
        "A change table with the original and revised wording or value, a source reference for each change, and a short summary of the decision it affects.",
      criteria:
        "Identify each document and its revision.\nCite a page or section for every reported change.\nShow the old and new values for any change to price, scope or dates.\nList questions the two sources leave unresolved.",
      pricing: "unpaid",
    },
  },
  {
    id: "audit-records",
    name: "Audit a batch of records",
    description: "A reviewed file with an exception log and reconciled totals.",
    brief: {
      title: "Audit a batch of records",
      request:
        "Review {{batch or source reference}} against {{rules or checklist reference}}. Flag records that need correction.",
      deliverable:
        "A reviewed CSV with a disposition for each row, an exception log with reasons and row IDs, and a count of reviewed, passed and flagged records.",
      criteria:
        "Account for every input row using its original ID.\nCite the rule that triggered each exception.\nReconcile the summary counts to the reviewed CSV.\nRecord any missing information needed to resolve a flag.",
      pricing: "paid",
    },
  },
  {
    id: "verify-document",
    name: "Verify an issued document",
    description:
      "A decision memo explaining what the available evidence supports.",
    brief: {
      title: "Verify an issued document",
      request:
        "Check the provenance and current status of {{document reference}} using {{issuer or verification source}}. Advise whether the evidence supports {{decision}}.",
      deliverable:
        "A brief verification memo with the document reference, the verification result and time checked, the evidence used, and any unresolved questions.",
      criteria:
        "Check the exact document against the provided verification source.\nRecord who issued it and what evidence supports the issuer’s identity.\nRecord the status shown and when it was checked.\nDistinguish confirmed findings from anything the evidence could not establish.",
      pricing: "unpaid",
    },
  },
];

export function playbookFromDraft(
  id: string,
  input: string,
  draft: RequestDraft,
): Playbook {
  const name = input.trim();
  if (!name || name.length > 80 || /[\r\n]/.test(name)) {
    throw Error("Enter a playbook name up to 80 characters.");
  }
  const brief = checkedDraft({
    title: draft.title,
    request: draft.request,
    deliverable: draft.deliverable,
    criteria: draft.criteria,
    pricing: draft.pricing,
  });
  if (!brief.title || !brief.deliverable || !brief.criteria) {
    throw Error(
      "Add a job title, deliverable and acceptance criteria to save this playbook.",
    );
  }
  const { title, request, deliverable, criteria, pricing } = brief;
  return {
    id,
    name,
    brief: { title, request, deliverable, criteria, pricing },
  };
}

export function startFromPlaybook(playbook: Playbook): RequestDraft {
  return { ...blankRequest, ...playbook.brief };
}

export function missingBriefDetails(draft: RequestDraft) {
  const fields = [
    draft.title,
    draft.request,
    draft.deliverable,
    draft.criteria,
  ];
  return [
    ...new Set(
      fields.flatMap((value) =>
        Array.from(value.matchAll(/\{\{([^{}\r\n]+)\}\}/g), ([, field]) =>
          field.trim(),
        ).filter(Boolean),
      ),
    ),
  ];
}

export const maxPlaybooks = 12;

export function playbookStorageKey(network: string, workspaceId: string) {
  return "signudoc-job-playbooks-v1:" + JSON.stringify([network, workspaceId]);
}

export function readPlaybooks(raw: string | null): Playbook[] {
  if (!raw || raw.length > 100_000) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const playbooks: Playbook[] = [];
    for (const entry of value.slice(0, maxPlaybooks)) {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(entry.id) ||
        typeof entry.name !== "string" ||
        !entry.brief ||
        playbooks.some((playbook) => playbook.id === entry.id)
      )
        continue;
      try {
        playbooks.push(playbookFromDraft(entry.id, entry.name, entry.brief));
      } catch {
        // A damaged entry must not hide usable playbooks saved alongside it.
      }
    }
    return playbooks;
  } catch {
    return [];
  }
}
