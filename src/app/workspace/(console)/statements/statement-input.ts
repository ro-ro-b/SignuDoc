import {
  DEMO_STATEMENT_MAX_BALANCE_CENTS,
  DEMO_STATEMENT_REFERENCE,
  DEMO_STATEMENT_VERIFIER_ORIGIN,
} from "../../../../lib/demo-statement/policy.ts";

export const statementApi = "/api/workspace/statements";
export const publicChecker = `${DEMO_STATEMENT_VERIFIER_ORIGIN}/`;

const aud = new Intl.NumberFormat("en-AU", {
  currency: "AUD",
  currencyDisplay: "code",
  style: "currency",
});
const requestIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export type StatementRequest = {
  requestId: string;
  closingBalanceCents: number;
};
export type StatementIssue = StatementRequest &
  (
    | { status: "pending"; reference?: string }
    | { status: "issued"; reference: string; downloadUrl: string }
  );

export function parseClosingBalance(input: string) {
  const amount = input.trim();
  if (
    !/^(?:[0-9]{1,7}|[0-9]{1,3}(?:,[0-9]{3}){1,2})(?:\.[0-9]{1,2})?$/.test(
      amount,
    )
  ) {
    return null;
  }
  const [dollars, cents = ""] = amount.replaceAll(",", "").split(".");
  const total = Number(dollars) * 100 + Number(cents.padEnd(2, "0"));
  return total <= DEMO_STATEMENT_MAX_BALANCE_CENTS ? total : null;
}

export function formatClosingBalance(cents: number) {
  return aud.format(cents / 100).replace(/^AUD\s+/, "A$");
}

export function readIssue(value: unknown): StatementIssue | null {
  if (!value || typeof value !== "object") return null;
  const { closingBalanceCents, requestId, reference, status, downloadUrl } =
    value as Partial<StatementRequest> & {
      status?: unknown;
      reference?: unknown;
      downloadUrl?: unknown;
    };
  if (
    typeof requestId !== "string" ||
    !requestIdPattern.test(requestId) ||
    typeof closingBalanceCents !== "number" ||
    !Number.isInteger(closingBalanceCents) ||
    closingBalanceCents < 0 ||
    closingBalanceCents > DEMO_STATEMENT_MAX_BALANCE_CENTS
  ) {
    return null;
  }
  const fields = { requestId, closingBalanceCents };
  if (status === "pending" && reference === undefined)
    return { ...fields, status };
  if (
    typeof reference !== "string" ||
    !DEMO_STATEMENT_REFERENCE.test(reference)
  )
    return null;
  if (status === "pending") return { ...fields, status, reference };
  if (status === "issued" && downloadUrl === `${statementApi}/${reference}`) {
    return { ...fields, status, reference, downloadUrl };
  }
  return null;
}
