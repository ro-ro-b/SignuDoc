import { sha256 } from "ethers/crypto";
import { z } from "zod";

export const OUTCOME_ACTION_TYPES = [
  "booking_request",
  "purchase_request",
  "publishing_review",
  "maintenance_ticket",
  "custom_request",
] as const;

export const OUTCOME_CRITERION_OPERATORS = [
  "at_least",
  "at_most",
  "equals",
  "contains",
] as const;

export const OUTCOME_EVIDENCE_GUIDANCE =
  "Use a separate source for each option. Enter facts as Label: Value on their own lines, or link a value to an exact excerpt in the pasted text. Include units for numeric criteria and a three-letter currency code for costs. Comparison uses the criteria you enter.";

const LIMIT_ID = "spending-limit";
const numericPattern = /^([+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?)$/;

function normalized(value: string) {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function textFingerprint(value: string) {
  return sha256(new TextEncoder().encode(value)).slice(2);
}

function canonicalNumber(value: string) {
  const normalizedNumber = numericPattern.exec(value.trim())?.[1];
  if (!normalizedNumber) return null;
  const [whole, fraction = ""] = normalizedNumber
    .replaceAll(",", "")
    .split(".");
  const digits = whole.replace(/^[+-]/, "").replace(/^0+(?=\d)/, "");
  const decimal = fraction.replace(/0+$/, "");
  const negative = whole.startsWith("-") && (digits !== "0" || decimal);
  return `${negative ? "-" : ""}${digits}${decimal ? `.${decimal}` : ""}`;
}

function compareDecimal(left: string, right: string): number {
  if (left === right) return 0;
  const leftNegative = left.startsWith("-");
  const rightNegative = right.startsWith("-");
  if (leftNegative !== rightNegative) return leftNegative ? -1 : 1;
  const [leftWhole, leftFraction = ""] = left.replace(/^-/, "").split(".");
  const [rightWhole, rightFraction = ""] = right.replace(/^-/, "").split(".");
  let magnitude: number;
  if (leftWhole.length !== rightWhole.length)
    magnitude = leftWhole.length > rightWhole.length ? 1 : -1;
  else if (leftWhole !== rightWhole)
    magnitude = leftWhole > rightWhole ? 1 : -1;
  else magnitude = leftFraction > rightFraction ? 1 : -1;
  return leftNegative ? -magnitude : magnitude;
}

function numericValue(
  value: string,
  unit: string | undefined,
  isCost: boolean,
  allowBare = false,
) {
  const text = normalized(value);
  if (!unit) return canonicalNumber(text);
  const normalizedUnit = normalized(unit);
  const suffix = ` ${normalizedUnit}`;
  if (text.endsWith(suffix))
    return canonicalNumber(text.slice(0, -suffix.length));
  const prefix = `${normalizedUnit} `;
  if ((isCost || currencies.test(normalizedUnit)) && text.startsWith(prefix))
    return canonicalNumber(text.slice(prefix.length));
  return allowBare ? canonicalNumber(text) : null;
}

function isNumeric(criterion: {
  operator: (typeof OUTCOME_CRITERION_OPERATORS)[number];
  unit?: string;
}) {
  return (
    criterion.operator === "at_least" ||
    criterion.operator === "at_most" ||
    (criterion.operator === "equals" && !!criterion.unit)
  );
}

const usableText = (maximum: number) =>
  z
    .string()
    .max(maximum)
    .refine(
      (text) =>
        text.trim().length > 0 &&
        text.isWellFormed() &&
        !text.includes(String.fromCharCode(0)),
      "Enter text with valid characters.",
    );

const criterionSchema = z.strictObject({
  id: usableText(100),
  label: usableText(140),
  operator: z.enum(OUTCOME_CRITERION_OPERATORS),
  target: usableText(240),
  required: z.boolean(),
  unit: usableText(40).optional(),
});

const optionSchema = z.strictObject({
  id: usableText(100),
  name: usableText(140),
});

const sourceSchema = z.strictObject({
  id: usableText(100),
  name: usableText(140),
  optionId: usableText(100),
  content: usableText(30000),
  facts: z
    .array(
      z.strictObject({
        criterionId: usableText(100),
        value: usableText(500),
        excerpt: usableText(2500),
        line: z.number().int().positive().optional(),
      }),
    )
    .max(50)
    .optional(),
});

export const outcomeInputSchema = z
  .strictObject({
    goal: usableText(4000),
    deliverable: usableText(2000),
    actionType: z.enum(OUTCOME_ACTION_TYPES),
    spendingLimit: z
      .strictObject({
        amount: z
          .number()
          .nonnegative()
          .max(Number.MAX_SAFE_INTEGER)
          .refine((amount) => numericPattern.test(String(amount))),
        currency: z.string().regex(/^[A-Za-z]{3}$/),
        costLabel: usableText(140).optional(),
      })
      .optional(),
    criteria: z.array(criterionSchema).max(30),
    options: z.array(optionSchema).max(24),
    sources: z.array(sourceSchema).max(36),
  })
  .superRefine((input, context) => {
    for (const key of ["criteria", "options", "sources"] as const) {
      const items = input[key];
      if (new Set(items.map(({ id }) => id)).size < items.length) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "Each entry needs a unique ID.",
        });
      }
    }
    const optionIds = new Set(input.options.map(({ id }) => id));
    const criterionIds = new Set(input.criteria.map(({ id }) => id));
    if (criterionIds.has(LIMIT_ID)) {
      context.addIssue({
        code: "custom",
        path: ["criteria"],
        message: "The spending limit uses a reserved criterion ID.",
      });
    }
    if (input.spendingLimit) criterionIds.add(LIMIT_ID);
    input.criteria.forEach((criterion, index) => {
      if (
        isNumeric(criterion) &&
        numericValue(criterion.target, criterion.unit, false, true) === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["criteria", index, "target"],
          message: "Enter a number using the declared unit.",
        });
      }
      if (criterion.operator === "contains" && criterion.unit) {
        context.addIssue({
          code: "custom",
          path: ["criteria", index, "unit"],
          message: "A text-contains comparison cannot use a numeric unit.",
        });
      }
    });
    input.sources.forEach((source, index) => {
      if (!optionIds.has(source.optionId)) {
        context.addIssue({
          code: "custom",
          path: ["sources", index, "optionId"],
          message: "Select an existing option for this source.",
        });
      }
      source.facts?.forEach((fact, factIndex) => {
        if (!criterionIds.has(fact.criterionId)) {
          context.addIssue({
            code: "custom",
            path: ["sources", index, "facts", factIndex, "criterionId"],
            message: "Select an existing criterion for this excerpt.",
          });
        }
      });
    });
  });

export type OutcomeInput = z.infer<typeof outcomeInputSchema>;
export type OutcomeActionType = OutcomeInput["actionType"];
export type OutcomeCriterion = OutcomeInput["criteria"][number];
export type OutcomeOption = OutcomeInput["options"][number];
export type OutcomeSource = OutcomeInput["sources"][number];

export class OutcomeValidationError extends Error {
  readonly issues: { path: (string | number)[]; message: string }[];

  constructor(issues: OutcomeValidationError["issues"]) {
    super(issues[0]?.message ?? "Enter a valid outcome plan.");
    this.name = "OutcomeValidationError";
    this.issues = issues;
  }
}

export function parseOutcomeInput(raw: unknown): OutcomeInput {
  const result = outcomeInputSchema.safeParse(raw);
  if (result.success) return result.data;
  throw new OutcomeValidationError(
    result.error.issues.map((issue) => {
      const path = issue.path.map((part) =>
        typeof part === "symbol" ? "input" : part,
      );
      return {
        path,
        message:
          issue.code === "custom"
            ? issue.message
            : `Check the value for ${path.join(".") || "the outcome plan"}.`,
      };
    }),
  );
}

export type OutcomeSourceVersion = {
  id: string;
  name: string;
  optionId: string;
  sha256: string;
};

export type OutcomeEvidence = {
  sourceId: string;
  sourceName: string;
  sha256: string;
  line: number;
  excerpt: string;
  value: string;
  method: "structured" | "manual" | "passage";
};

export type OutcomeCheck = Omit<OutcomeCriterion, "id"> & {
  criterionId: string;
  status: "met" | "unmet" | "missing" | "conflicting";
  evidence: OutcomeEvidence[];
  detail: string;
};

export type OutcomeSourceChange = {
  kind: "added" | "revised" | "removed" | "renamed" | "reassigned";
  sourceId: string;
  previous?: OutcomeSourceVersion;
  current?: OutcomeSourceVersion;
};

export type OutcomeOptionReview = {
  optionId: string;
  name: string;
  checks: OutcomeCheck[];
  requiredMet: boolean;
  preferencesMet: number;
};

export type OutcomeRecommendation = {
  status: "recommended" | "needs_evidence" | "no_match" | "tie";
  optionId: string | null;
  reason: string;
};

export type OutcomeAnalysis = {
  revision: string;
  plan: {
    goal: string;
    deliverable: string;
    actionType: OutcomeActionType;
    steps: string[];
  };
  sources: OutcomeSourceVersion[];
  options: OutcomeOptionReview[];
  recommendation: OutcomeRecommendation;
  draft: { status: "ready_for_review" | "held"; text: string };
  sourceChanges: OutcomeSourceChange[];
  decisionChange?: {
    previousOptionId: string | null;
    optionId: string | null;
    reason: string;
  };
  sourceIssues: {
    sourceId: string;
    criterionId: string;
    detail: string;
  }[];
};

type EvidenceByCriterion = Map<string, OutcomeEvidence[]>;
type SourceIssues = OutcomeAnalysis["sourceIssues"];

const actionNames: Record<
  OutcomeActionType,
  { title: string; request: string }
> = {
  booking_request: {
    title: "Booking request",
    request: "Please confirm availability and quote the applicable terms.",
  },
  purchase_request: {
    title: "Purchase request",
    request: "Please confirm the total price, supply terms and lead time.",
  },
  publishing_review: {
    title: "Publishing review",
    request: "Please review the proposed material and confirm clearance.",
  },
  maintenance_ticket: {
    title: "Maintenance ticket",
    request: "Please confirm assignment, access requirements and timing.",
  },
  custom_request: {
    title: "Request",
    request: "Please review the proposed option and confirm the next steps.",
  },
};

const actionSignals: [OutcomeActionType, RegExp][] = [
  [
    "maintenance_ticket",
    /\b(?:maintenance|repair|fix|work order|service ticket)\b/i,
  ],
  [
    "publishing_review",
    /\b(?:publish(?:ing)?|publication|editorial|usage rights)\b/i,
  ],
  [
    "booking_request",
    /\b(?:book(?:ing)?|reserv(?:e|ation)|venue|event space|meeting room)\b/i,
  ],
  ["purchase_request", /\b(?:purchase|buy|procure(?:ment)?|ordering|order)\b/i],
];

const currencyCodes = "AUD|CAD|CHF|CNY|EUR|GBP|HKD|INR|JPY|NZD|SGD|USD";
const currencies = new RegExp(`^(?:${currencyCodes})$`, "i");
const amountPattern = "([0-9][0-9,]*(?:\\.[0-9]+)?)";
const budgetPattern = new RegExp(
  `\\b(?:budget|spending limit|cost limit|no more than|up to)\\s*(?:(?:of|is)\\s+|:\\s*)?(?:\\b(${currencyCodes})\\s+${amountPattern}|${amountPattern}\\s+(${currencyCodes})\\b)(?![0-9]|[,.][0-9]|\\s+(?:per|each)\\b)`,
  "i",
);

export function planOutcomeGoal(goal: string): OutcomeInput {
  const actionType =
    actionSignals.find(([, signal]) => signal.test(goal))?.[0] ??
    "custom_request";
  const criteria: OutcomeCriterion[] = [];
  const attendance =
    /\b(?:for|seat|fit|accommodate|at least)\s+(\d[\d,]*)\s+(?:people|attendees|guests|participants|seats)\b/i.exec(
      goal,
    ) ?? /\b(\d[\d,]*)-person\b/i.exec(goal);
  if (
    actionType === "booking_request" &&
    attendance &&
    canonicalNumber(attendance[1])
  )
    criteria.push({
      id: "capacity",
      label: "Capacity",
      operator: "at_least",
      target: attendance[1],
      unit: "people",
      required: true,
    });
  const budget = budgetPattern.exec(goal);
  const quotedAmount = budget && canonicalNumber(budget[2] ?? budget[3]);
  const amount = Number(quotedAmount);
  const spendingLimit =
    budget &&
    quotedAmount &&
    Number.isFinite(amount) &&
    amount <= Number.MAX_SAFE_INTEGER &&
    canonicalNumber(String(amount)) === quotedAmount
      ? { amount, currency: (budget[1] ?? budget[4]).toUpperCase() }
      : undefined;
  return {
    goal,
    deliverable: `A ${actionNames[actionType].title.toLowerCase()} draft for review.`,
    actionType,
    spendingLimit,
    criteria,
    options: [],
    sources: [],
  };
}

function planFor(
  input: OutcomeInput,
  criteria: OutcomeCriterion[],
): OutcomeAnalysis["plan"] {
  const goal = input.goal.trim();
  const deliverable = input.deliverable.trim();
  const action = actionNames[input.actionType].title.toLowerCase();
  const requirements = criteria.filter((criterion) => criterion.required);
  const preferences = criteria.filter((criterion) => !criterion.required);
  const listLabels = (items: OutcomeCriterion[]) =>
    [...new Set(items.map(({ label }) => label))].join(", ");
  return {
    goal,
    deliverable,
    actionType: input.actionType,
    steps: [
      `Identify candidates that can meet this goal. ${goal}`,
      input.options.length
        ? `Collect named source documents for ${input.options.map((option) => option.name).join(", ")}.`
        : "Name the options to compare and add their source documents.",
      requirements.length
        ? `Check each option against ${listLabels(requirements)} and cite the exact source lines.`
        : "Add at least one required criterion and check it against source excerpts.",
      preferences.length
        ? `Compare eligible options on ${listLabels(preferences)} and flag missing or conflicting facts.`
        : "Flag missing or conflicting facts and identify a supported option.",
      `Prepare the ${action} for review. ${deliverable}`,
    ],
  };
}

function versionSource(source: OutcomeSource): OutcomeSourceVersion {
  return {
    id: source.id,
    name: source.name,
    optionId: source.optionId,
    sha256: textFingerprint(source.content),
  };
}

function compareSources(
  sources: OutcomeSourceVersion[],
  previousSources: OutcomeSourceVersion[],
): OutcomeSourceChange[] {
  const currentById = new Map(sources.map((source) => [source.id, source]));
  const previousById = new Map(
    previousSources.map((source) => [source.id, source]),
  );
  const changes: OutcomeSourceChange[] = [];
  for (const current of sources) {
    const previous = previousById.get(current.id);
    let kind: OutcomeSourceChange["kind"] | undefined;
    if (!previous) kind = "added";
    else if (current.sha256 !== previous.sha256) kind = "revised";
    else if (current.optionId !== previous.optionId) kind = "reassigned";
    else if (current.name !== previous.name) kind = "renamed";
    if (kind) changes.push({ kind, sourceId: current.id, previous, current });
  }
  for (const previous of previousSources) {
    if (!currentById.has(previous.id))
      changes.push({ kind: "removed", sourceId: previous.id, previous });
  }
  return changes;
}

function containsVerbatimValue(excerpt: string, value: string) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = /^\d/.test(value) ? "(?<![+−-])(?<!\\p{N}[.,])" : "";
  const end = /\d$/.test(value) ? "(?![.,]\\p{N})" : "";
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${start}${escaped}(?![\\p{L}\\p{N}_])${end}`,
    "u",
  ).test(excerpt);
}

function excerptLine(content: string, excerpt: string, line?: number) {
  const lines = content.split(/\r\n|\r|\n/);
  if (line !== undefined) {
    if (line > lines.length) return null;
    const nextLine = /\r\n|\r|\n/g;
    let start = 0;
    for (let index = 1; index < line; index++) {
      nextLine.exec(content);
      start = nextLine.lastIndex;
    }
    const end = start + lines[line - 1].length;
    const offset = content.indexOf(excerpt, start);
    return offset >= start && offset <= end ? line : null;
  }
  const offset = content.indexOf(excerpt);
  if (offset < 0 || content.indexOf(excerpt, offset + 1) >= 0) return null;
  return content.slice(0, offset).split(/\r\n|\r|\n/).length;
}

function collectEvidence(
  source: OutcomeSource,
  version: OutcomeSourceVersion,
  criteriaByLabel: Map<string, OutcomeCriterion[]>,
  issues: SourceIssues,
) {
  const result: EvidenceByCriterion = new Map();
  const record = (
    criterionId: string,
    excerpt: string,
    value: string,
    line: number,
    method: OutcomeEvidence["method"],
  ) => {
    const entries = result.get(criterionId) ?? [];
    if (
      method === "structured" ||
      !entries.some(
        (entry) =>
          entry.line === line &&
          entry.excerpt === excerpt &&
          entry.value === value,
      )
    ) {
      entries.push({
        sourceId: version.id,
        sourceName: version.name,
        sha256: version.sha256,
        line,
        excerpt,
        value,
        method,
      });
    }
    result.set(criterionId, entries);
  };
  source.content.split(/\r\n|\r|\n/).forEach((excerpt, index) => {
    const separator = excerpt.search(/[:=]/);
    if (separator < 1) {
      // Match an explicit factual sentence only. Qualifiers, alternatives and
      // proposals stay available for the owner's exact-excerpt review.
      const capacity =
        /^(?:the |this )?(?:(?:main |seated )?(?:hall|room|venue|space) (?:seats|holds|accommodates)|(?:maximum occupancy|seated capacity|capacity) is) (\d[\d,]*)(?: (?:people|guests|attendees|seats))?[.!]?$/i.exec(
          excerpt.trim(),
        );
      if (capacity) {
        for (const criterion of criteriaByLabel.get("capacity") ?? []) {
          if (
            criterion.unit &&
            /^(?:people|attendees|guests|seats)$/i.test(criterion.unit)
          ) {
            record(
              criterion.id,
              excerpt,
              capacity[1] + " " + criterion.unit,
              index + 1,
              "passage",
            );
          }
        }
        return;
      }
      const statement =
        /^(?:the )?([^.!?:=]{1,140}?) is ([^!?=]{1,240}?)\.?$/i.exec(
          excerpt.trim(),
        );
      if (statement) {
        for (const criterion of criteriaByLabel.get(normalized(statement[1])) ??
          []) {
          if (
            isNumeric(criterion) &&
            numericValue(statement[2], criterion.unit, false, false) !== null
          ) {
            record(criterion.id, excerpt, statement[2], index + 1, "passage");
          }
        }
      }
      return;
    }
    const label = excerpt
      .slice(0, separator)
      .trim()
      .replace(/^[-*•]\s+/, "");
    const value = excerpt.slice(separator + 1).trim();
    if (!value) return;
    for (const criterion of criteriaByLabel.get(normalized(label)) ?? [])
      record(criterion.id, excerpt, value, index + 1, "structured");
  });
  for (const fact of source.facts ?? []) {
    const line = excerptLine(source.content, fact.excerpt, fact.line);
    if (line !== null && containsVerbatimValue(fact.excerpt, fact.value)) {
      record(fact.criterionId, fact.excerpt, fact.value, line, "manual");
    } else {
      issues.push({
        sourceId: version.id,
        criterionId: fact.criterionId,
        detail:
          "Link an exact source excerpt containing the complete value. Give its line number if it appears more than once.",
      });
    }
  }
  return result;
}

function checkCriterion(
  { id, ...criterion }: OutcomeCriterion,
  evidence: OutcomeEvidence[],
): OutcomeCheck {
  const common = { criterionId: id, ...criterion, evidence };
  if (evidence.length === 0) {
    return {
      ...common,
      status: "missing",
      detail:
        "The pasted sources contain no linked evidence for this criterion.",
    };
  }
  const asNumber = (value: string, allowBare = false) =>
    numericValue(value, criterion.unit, id === LIMIT_ID, allowBare);
  const numeric = isNumeric(criterion);
  const values = new Map(
    evidence.map(({ value }) => {
      const comparisonValue = numeric ? asNumber(value) : normalized(value);
      return [
        comparisonValue ?? `unreadable:${normalized(value)}`,
        comparisonValue,
      ];
    }),
  );
  if (values.size > 1) {
    return {
      ...common,
      status: "conflicting",
      detail:
        "The cited values differ. Verify which document or excerpt applies.",
    };
  }
  const value = values.values().next().value;
  if (value === null || value === undefined) {
    return {
      ...common,
      status: "missing",
      detail: criterion.unit
        ? `The cited value needs a number with the unit ${criterion.unit}.`
        : "The cited value needs a number.",
    };
  }
  let met: boolean;
  if (numeric) {
    const target = asNumber(criterion.target, true)!;
    const comparison = compareDecimal(value, target);
    if (criterion.operator === "at_least") met = comparison >= 0;
    else if (criterion.operator === "at_most") met = comparison <= 0;
    else met = comparison === 0;
  } else {
    const target = normalized(criterion.target);
    met =
      criterion.operator === "contains"
        ? value.includes(target)
        : value === target;
  }
  return {
    ...common,
    status: met ? "met" : "unmet",
    detail: `The cited value ${met ? "meets" : "falls outside"} the criterion.`,
  };
}

function recommend(
  options: OutcomeOptionReview[],
  hasRequirements: boolean,
): OutcomeRecommendation {
  const hold = (
    status: Exclude<OutcomeRecommendation["status"], "recommended">,
    reason: string,
  ): OutcomeRecommendation => ({ status, reason, optionId: null });
  if (!options.length || !hasRequirements)
    return hold(
      "needs_evidence",
      "Add options and at least one required criterion.",
    );
  const eligible = options.filter(({ requiredMet }) => requiredMet);
  if (!eligible.length) {
    const everyOptionFails = options.every(({ checks }) =>
      checks.some(({ required, status }) => required && status === "unmet"),
    );
    return everyOptionFails
      ? hold("no_match", "Every option fails at least one required criterion.")
      : hold(
          "needs_evidence",
          "Resolve missing or conflicting evidence for the remaining options.",
        );
  }
  const bestScore = Math.max(
    ...eligible.map(({ preferencesMet }) => preferencesMet),
  );
  const leaders = eligible.filter(
    ({ preferencesMet }) => preferencesMet === bestScore,
  );
  if (leaders.length > 1)
    return hold(
      "tie",
      "More than one eligible option has the same confirmed preference count.",
    );
  const [first] = leaders;
  const unresolvedChallenger = options.some(
    (option) =>
      option.optionId !== first.optionId &&
      !option.checks.some(
        ({ required, status }) => required && status === "unmet",
      ) &&
      option.preferencesMet +
        option.checks.filter(
          ({ required, status }) =>
            !required && (status === "missing" || status === "conflicting"),
        ).length >=
        bestScore,
  );
  if (unresolvedChallenger)
    return hold(
      "needs_evidence",
      "Missing or conflicting evidence could change which option comes first.",
    );
  return {
    status: "recommended",
    optionId: first.optionId,
    reason:
      eligible.length === 1
        ? `${first.name} is the only option whose sources confirm every requirement.`
        : `${first.name} meets every requirement and has the highest confirmed preference count (${first.preferencesMet}).`,
  };
}

function draftFor(
  plan: OutcomeAnalysis["plan"],
  option: OutcomeOptionReview | undefined,
  reason: string,
): OutcomeAnalysis["draft"] {
  if (!option) return { status: "held", text: reason };
  const action = actionNames[plan.actionType];
  const supportingFacts = new Set(
    option.checks
      .filter(({ status }) => status === "met")
      .map(
        ({ label, evidence: [evidence] }) => `- ${label}: ${evidence.value}`,
      ),
  );
  return {
    status: "ready_for_review",
    text: [
      `${action.title} for ${option.name}`,
      "",
      plan.goal,
      plan.deliverable,
      "",
      "Source-backed details",
      ...supportingFacts,
      "",
      action.request,
    ].join("\n"),
  };
}

function decisionChangeFor(
  options: OutcomeOptionReview[],
  recommendation: OutcomeRecommendation,
  previous:
    Partial<Pick<OutcomeAnalysis, "options" | "recommendation">> | undefined,
) {
  const previousRecommendation = previous?.recommendation;
  if (
    !previousRecommendation ||
    previousRecommendation.optionId === recommendation.optionId
  )
    return undefined;
  const earlierOption = options.find(
    ({ optionId }) => optionId === previousRecommendation.optionId,
  );
  const priorChecks = previous?.options?.find(
    ({ optionId }) => optionId === previousRecommendation.optionId,
  )?.checks;
  const earlierUnmet = earlierOption?.checks.filter(
    ({ required, status }) => required && status === "unmet",
  );
  const changes = earlierUnmet?.map(({ criterionId, label, evidence }) => {
    const value = evidence[0].value;
    const priorValue = priorChecks?.find(
      (check) => check.criterionId === criterionId && check.status === "met",
    )?.evidence[0]?.value;
    return priorValue && priorValue !== value
      ? `${label} (${priorValue} → ${value})`
      : `${label} (${value})`;
  });
  const reason =
    earlierOption && changes?.length
      ? `${earlierOption.name} now falls outside the requirement for ${changes.join(", ")}. ${recommendation.reason}`
      : recommendation.reason;
  return {
    previousOptionId: previousRecommendation.optionId,
    optionId: recommendation.optionId,
    reason,
  };
}

export function analyzeOutcome(
  rawInput: OutcomeInput,
  previous?: Pick<OutcomeAnalysis, "sources"> &
    Partial<Pick<OutcomeAnalysis, "options" | "recommendation">>,
): OutcomeAnalysis {
  const input = parseOutcomeInput(rawInput);
  const criteria = [...input.criteria];
  if (input.spendingLimit) {
    criteria.push({
      id: LIMIT_ID,
      label: input.spendingLimit.costLabel ?? "Cost",
      operator: "at_most",
      target: String(input.spendingLimit.amount),
      required: true,
      unit: input.spendingLimit.currency.toUpperCase(),
    });
  }
  const criteriaByLabel = new Map<string, OutcomeCriterion[]>();
  for (const criterion of criteria) {
    const key = normalized(criterion.label);
    const entries = criteriaByLabel.get(key) ?? [];
    entries.push(criterion);
    criteriaByLabel.set(key, entries);
  }
  const plan = planFor(input, criteria);
  const sources = input.sources.map(versionSource);
  const sourceIssues: SourceIssues = [];
  const evidenceByOption = new Map<string, EvidenceByCriterion>();
  for (const [index, source] of input.sources.entries()) {
    const collected = collectEvidence(
      source,
      sources[index],
      criteriaByLabel,
      sourceIssues,
    );
    const existing = evidenceByOption.get(source.optionId) ?? new Map();
    for (const [criterionId, evidence] of collected)
      existing.set(criterionId, [
        ...(existing.get(criterionId) ?? []),
        ...evidence,
      ]);
    evidenceByOption.set(source.optionId, existing);
  }
  const options = input.options.map(({ id, name }) => {
    const evidence = evidenceByOption.get(id);
    const checks = criteria.map((criterion) =>
      checkCriterion(criterion, evidence?.get(criterion.id) ?? []),
    );
    const requirements = checks.filter(({ required }) => required);
    return {
      optionId: id,
      name,
      checks,
      requiredMet:
        requirements.length > 0 &&
        requirements.every(({ status }) => status === "met"),
      preferencesMet: checks.filter(
        ({ required, status }) => !required && status === "met",
      ).length,
    };
  });
  const recommendation = recommend(
    options,
    criteria.some(({ required }) => required),
  );
  const preferred = options.find(
    ({ optionId }) => optionId === recommendation.optionId,
  );
  const revision = textFingerprint(
    JSON.stringify({
      version: 1,
      ...input,
      sources: input.sources.map(({ facts }, index) => ({
        ...sources[index],
        facts,
      })),
    }),
  );
  return {
    revision,
    plan,
    sources,
    options,
    recommendation,
    draft: draftFor(plan, preferred, recommendation.reason),
    sourceChanges: compareSources(sources, previous?.sources ?? []),
    decisionChange: decisionChangeFor(options, recommendation, previous),
    sourceIssues,
  };
}
