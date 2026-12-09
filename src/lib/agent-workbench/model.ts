export type WorkCheck = {
  id: string;
  label: string;
  kind: "at_most" | "at_least" | "equals" | "present" | "on_or_before";
  expected?: string;
  unit?: string;
};

export type WorkPlan = { name: string; question: string; checks: WorkCheck[] };
export type WorkFact = { checkId: string; value: string; source: string };

type WorkStatus = "pass" | "attention" | "missing";
type WorkFinding = {
  checkId: string;
  label: string;
  status: WorkStatus;
  reason: string;
  source: string;
};

export class WorkValidationError extends Error {
  name = "WorkValidationError";
}

export const workLimits = {
  checks: 24,
  name: 120,
  question: 500,
  label: 120,
  value: 600,
  source: 500,
  unit: 32,
} as const;

const workCheckKinds: readonly WorkCheck["kind"][] = [
  "at_most",
  "at_least",
  "equals",
  "present",
  "on_or_before",
];
const maxDecimalDigits = 96;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkCheckKind(value: unknown): value is WorkCheck["kind"] {
  return workCheckKinds.some((kind) => kind === value);
}

function readText(
  value: unknown,
  label: string,
  maxLength: number,
  required = true,
): string {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new WorkValidationError(
      `${label} must be text up to ${maxLength} characters.`,
    );
  }
  if (value.includes(String.fromCharCode(0)) || /\p{Surrogate}/u.test(value)) {
    throw new WorkValidationError(`${label} contains an unsupported character.`);
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw new WorkValidationError(`${label} is required.`);
  }
  return trimmed;
}

function readCheck(
  input: unknown,
  position: number,
  ids: Set<string>,
): WorkCheck {
  const field = `Check ${position}`;
  if (!isRecord(input)) throw new WorkValidationError(`${field} is invalid.`);
  const { id, kind } = input;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new WorkValidationError(`${field} has an invalid ID.`);
  }
  if (ids.has(id))
    throw new WorkValidationError(`${field} has a duplicate ID.`);
  ids.add(id);
  const label = readText(input.label, `${field} label`, workLimits.label);
  if (!isWorkCheckKind(kind)) {
    throw new WorkValidationError(`${field} has an invalid rule.`);
  }

  const expected = readText(
    input.expected === undefined ? "" : input.expected,
    `${field} expected value`,
    workLimits.value,
    kind !== "present",
  );
  if ((kind === "at_most" || kind === "at_least") && !parseDecimal(expected)) {
    throw new WorkValidationError(
      `${field} needs a plain decimal of up to ${maxDecimalDigits} digits.`,
    );
  }
  if (kind === "on_or_before" && !isDate(expected)) {
    throw new WorkValidationError(
      `${field} needs a valid date in YYYY-MM-DD format.`,
    );
  }
  const unit = readText(
    input.unit === undefined ? "" : input.unit,
    `${field} unit`,
    workLimits.unit,
    false,
  );

  return {
    id,
    label,
    kind,
    ...(kind !== "present" && { expected }),
    ...(unit && { unit }),
  };
}

export function validateWorkPlan(input: unknown): WorkPlan {
  if (!isRecord(input))
    throw new WorkValidationError("Enter a valid work plan.");
  const name = readText(input.name, "Plan name", workLimits.name);
  const question = readText(input.question, "Question", workLimits.question);
  const entries = input.checks;
  if (
    !Array.isArray(entries) ||
    entries.length < 1 ||
    entries.length > workLimits.checks
  ) {
    throw new WorkValidationError(
      `Add between 1 and ${workLimits.checks} checks.`,
    );
  }

  const ids = new Set<string>();
  const checks = Array.from(entries, (entry, index) =>
    readCheck(entry, index + 1, ids),
  );
  return { name, question, checks };
}

export function validateWorkFacts(input: unknown, plan: WorkPlan): WorkFact[] {
  if (!Array.isArray(input) || input.length > workLimits.checks) {
    throw new WorkValidationError(
      `Supply up to ${workLimits.checks} evidence entries.`,
    );
  }

  const validIds = new Set(plan.checks.map(({ id }) => id));
  const suppliedIds = new Set<string>();
  return Array.from(input, (entry) => {
    if (!isRecord(entry) || typeof entry.checkId !== "string") {
      throw new WorkValidationError("Each evidence entry needs a check ID.");
    }
    const { checkId } = entry;
    if (!validIds.has(checkId)) {
      throw new WorkValidationError(
        "An evidence entry refers to a check outside this plan.",
      );
    }
    if (suppliedIds.has(checkId)) {
      throw new WorkValidationError("Each check can have one evidence entry.");
    }
    suppliedIds.add(checkId);
    return {
      checkId,
      value: readText(entry.value, "Evidence value", workLimits.value, false),
      source: readText(
        entry.source,
        "Evidence source",
        workLimits.source,
        false,
      ),
    };
  });
}

function parseDecimal(value: string) {
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return null;
  const digits = value.replace(".", "");
  const signLength = value[0] === "-" || value[0] === "+" ? 1 : 0;
  if (digits.length - signLength > maxDecimalDigits) return null;
  const decimalPoint = value.indexOf(".");
  return {
    coefficient: BigInt(digits),
    scale: decimalPoint === -1 ? 0 : value.length - decimalPoint - 1,
  };
}

function isDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    return false;
  }
  const instant = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(instant.getTime()) &&
    instant.toISOString().slice(0, 10) === value
  );
}

function compareCheck(
  check: WorkCheck,
  value: string,
): Pick<WorkFinding, "status" | "reason"> {
  const expected = check.expected ?? "";
  switch (check.kind) {
    case "present":
      return { status: "pass", reason: "A value and source were supplied." };
    case "equals": {
      const matches = value === expected;
      return {
        status: matches ? "pass" : "attention",
        reason: matches
          ? `The supplied value matches “${expected}”.`
          : `Expected “${expected}”. The supplied value is “${value}”.`,
      };
    }
    case "on_or_before": {
      if (!isDate(value)) {
        return {
          status: "attention",
          reason: "Enter the supplied date as a valid YYYY-MM-DD date.",
        };
      }
      return {
        status: value <= expected ? "pass" : "attention",
        reason: `Required on or before ${expected}. The supplied date is ${value}.`,
      };
    }
    case "at_most":
    case "at_least": {
      const actual = parseDecimal(value);
      const threshold = parseDecimal(expected);
      if (!actual || !threshold) {
        return {
          status: "attention",
          reason: `Enter the supplied value as a plain decimal of up to ${maxDecimalDigits} digits.`,
        };
      }
      // Align decimal places before comparing. Binary floats can collapse distinct values.
      const scale = Math.max(actual.scale, threshold.scale);
      const observed =
        actual.coefficient * BigInt(10) ** BigInt(scale - actual.scale);
      const target =
        threshold.coefficient * BigInt(10) ** BigInt(scale - threshold.scale);
      const atMost = check.kind === "at_most";
      const matches = atMost ? observed <= target : observed >= target;
      const limit = atMost ? "Maximum" : "Minimum";
      const unit = check.unit ? ` ${check.unit}` : "";
      return {
        status: matches ? "pass" : "attention",
        reason: `${limit} is ${expected}${unit}. The supplied value is ${value}${unit}.`,
      };
    }
  }
}

function evaluateCheck(check: WorkCheck, fact?: WorkFact): WorkFinding {
  const source = fact?.source ?? "";
  const finding = { checkId: check.id, label: check.label, source };
  const value = fact?.value ?? "";
  if (!value || !source) {
    const reason =
      !value && !source
        ? "Supply a value and its source reference."
        : value
          ? "Supply a source reference for this value."
          : "Supply the value from the cited source.";
    return { ...finding, status: "missing", reason };
  }
  return { ...finding, ...compareCheck(check, value) };
}

// Evaluation compares supplied values and preserves citations. It does not open or attest a source.
export function evaluateWorkPlan(plan: WorkPlan, facts: WorkFact[]) {
  const checkedPlan = validateWorkPlan(plan);
  const factsByCheck = new Map(
    validateWorkFacts(facts, checkedPlan).map((fact) => [fact.checkId, fact]),
  );
  const counts = { pass: 0, attention: 0, missing: 0 };
  const findings = checkedPlan.checks.map((check) => {
    const finding = evaluateCheck(check, factsByCheck.get(check.id));
    counts[finding.status]++;
    return finding;
  });
  const status: WorkStatus = counts.missing
    ? "missing"
    : counts.attention
      ? "attention"
      : "pass";
  return { status, counts, findings };
}
