import type { WorkspaceNetwork } from "../dual-workspace/protocol";

const jobIntents = ["research", "create", "compare", "custom"] as const;
export type JobIntent = (typeof jobIntents)[number];

export function parseJobIntent(value: string | string[] | undefined) {
  return jobIntents.find((intent) => intent === value);
}

export function jobDraftStorageKey(
  network: WorkspaceNetwork,
  scope: string,
  intent?: JobIntent,
) {
  return (
    "signudoc-private-request-draft-v2:" +
    JSON.stringify(intent ? [network, scope, intent] : [network, scope])
  );
}

export const guidedJobIntents = {
  research: {
    heading: "Research a question",
    briefLabel: "What question should the seller answer?",
    briefPrompt:
      "Include the question, why it matters and any relevant sources.",
    outcomePrompt:
      "A short brief with findings, source links and open questions.",
  },
  create: {
    heading: "Create something",
    briefLabel: "What should the seller create?",
    briefPrompt: "Describe what you need, who it’s for and any constraints.",
    outcomePrompt:
      "The finished item in the format you need, with any source files.",
  },
  compare: {
    heading: "Compare options",
    briefLabel: "What should the seller compare?",
    briefPrompt:
      "Name the options, the factors that matter and the decision you face.",
    outcomePrompt:
      "A comparison table with trade-offs, evidence and a recommendation.",
  },
} satisfies Record<
  Exclude<JobIntent, "custom">,
  {
    heading: string;
    briefLabel: string;
    briefPrompt: string;
    outcomePrompt: string;
  }
>;
