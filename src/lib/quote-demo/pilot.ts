export const participants = [1, 2, 3, 4, 5] as const;
export type Participant = (typeof participants)[number];

export const outcomeLabels = {
  unobserved: "Unobserved",
  unaided: "Completed unaided",
  helped: "Completed with help",
  stopped: "Stopped",
} as const;

export const stepLabels = {
  sample: "Sign and check the sample",
  own: "Find how to send their own quote",
  workspace: "Get into a workspace",
  send: "Send the quote to their own inbox",
  mobile: "Sign the invitation on a phone",
  verify: "Verify the downloaded sealed PDF",
} as const;

export type Outcome = keyof typeof outcomeLabels;
export type Step = keyof typeof stepLabels;
export type Observation = {
  outcome: Outcome;
  step: Step | "";
  note: string;
  nextQuote: string;
};
export const noteLimit = 200;

export function needsStep(outcome: Outcome) {
  return outcome === "helped" || outcome === "stopped";
}

function storageKey(participant: Participant) {
  return `signudoc.first-quote-pilot.v1.${participant}`;
}

function readNote(value: unknown) {
  return typeof value === "string" ? value.slice(0, noteLimit) : "";
}

function readObservation(raw: string | null): Observation {
  const blank: Observation = {
    outcome: "unobserved",
    step: "",
    note: "",
    nextQuote: "",
  };
  if (raw === null) return blank;
  try {
    const record = JSON.parse(raw);
    if (
      typeof record?.outcome !== "string" ||
      !Object.hasOwn(outcomeLabels, record.outcome)
    ) {
      return blank;
    }
    const outcome = record.outcome as Outcome;
    const step =
      needsStep(outcome) &&
      typeof record.step === "string" &&
      Object.hasOwn(stepLabels, record.step)
        ? (record.step as Step)
        : "";
    return {
      outcome,
      step,
      note: readNote(record.note),
      nextQuote: readNote(record.nextQuote),
    };
  } catch {
    return blank;
  }
}

export function readWorksheet(storage?: Pick<Storage, "getItem">) {
  return participants.map((participant) =>
    readObservation(storage?.getItem(storageKey(participant)) ?? null),
  );
}

export function saveObservation(
  storage: Pick<Storage, "setItem">,
  participant: Participant,
  observation: Observation,
) {
  // Each person has their own key so edits to different slots in two tabs coexist.
  storage.setItem(storageKey(participant), JSON.stringify(observation));
}

export function summarize(observations: Observation[]) {
  const counts = { unaided: 0, helped: 0, stopped: 0 };
  for (const { outcome, step } of observations) {
    if (outcome === "unobserved" || (needsStep(outcome) && !step)) continue;
    counts[outcome] += 1;
  }
  const observed = counts.unaided + counts.helped + counts.stopped;
  const decision =
    observed < participants.length
      ? "pending"
      : counts.unaided >= 4
        ? "widen"
        : "retest";
  return { ...counts, observed, decision };
}
