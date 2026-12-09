"use client";

import Link from "next/link";
import {
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Download,
  FileText,
} from "lucide-react";
import {
  type FormEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "@/components/ui/button";
import { SandboxChip } from "@/components/workspace/workspace-ui";
import { DEMO_STATEMENT_ISSUER } from "@/lib/demo-statement/policy";

import { reconcileStatementIssue } from "./reconcile-issuance";
import {
  formatClosingBalance,
  parseClosingBalance,
  publicChecker,
  readIssue,
  statementApi,
  type StatementIssue,
} from "./statement-input";

const changed = "signudoc-statement-issue-changed";
const readServerSnapshot = () => null;
const uncertain =
  "SignuDoc couldn’t confirm issuance. Check again to resume the same request.";

function subscribeToIssue(notify: () => void) {
  window.addEventListener(changed, notify);
  return () => window.removeEventListener(changed, notify);
}

function readStoredIssue(key: string) {
  try {
    return window.sessionStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function saveIssue(key: string, issue: StatementIssue | null) {
  if (issue) window.sessionStorage.setItem(key, JSON.stringify(issue));
  else window.sessionStorage.removeItem(key);
  window.dispatchEvent(new Event(changed));
}

function parseStoredIssue(raw: string | null) {
  try {
    return raw ? readIssue(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

type History =
  | { state: "loading" | "unavailable" }
  | { state: "ready"; issues: StatementIssue[] };

export function StatementIssuer({ workspaceId }: { workspaceId: string }) {
  const storageKey = `signudoc-statement-issue:${workspaceId}`;
  const snapshot = useSyncExternalStore(
    subscribeToIssue,
    () => readStoredIssue(storageKey),
    readServerSnapshot,
  );
  const [balance, setBalance] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [history, setHistory] = useState<History>({ state: "loading" });
  const inFlight = useRef<AbortController | null>(null);
  const storedIssue = parseStoredIssue(snapshot);
  const issues = history.state === "ready" ? history.issues : [];
  const issue =
    issues.find(
      (item) =>
        item.requestId === storedIssue?.requestId && item.status === "issued",
    ) ?? storedIssue;

  useEffect(() => {
    const cancel = () => inFlight.current?.abort();
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
      inFlight.current = null;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function loadHistory() {
      try {
        const response = await fetch(statementApi, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Statement history unavailable");
        const result = await response.json();
        if (!Array.isArray(result?.statements))
          throw new Error("Invalid history");
        if (!controller.signal.aborted) {
          setHistory({
            state: "ready",
            issues: result.statements
              .map((candidate: unknown) => readIssue(candidate))
              .filter((candidate: StatementIssue | null) => candidate !== null),
          });
        }
      } catch {
        if (!controller.signal.aborted) setHistory({ state: "unavailable" });
      }
    }
    void loadHistory();
    return () => controller.abort();
  }, [refresh, workspaceId]);

  async function submit(issue: StatementIssue) {
    if (inFlight.current) return;
    setError("");
    // Commit the request ID and amount before starting a request the server
    // might complete even if this tab closes or the response is lost.
    try {
      saveIssue(storageKey, issue);
    } catch {
      setError(
        "Allow session storage in this browser to issue a sample statement.",
      );
      return;
    }
    const controller = new AbortController();
    inFlight.current = controller;
    setBusy(true);
    try {
      const outcome = await reconcileStatementIssue(
        issue,
        controller.signal,
        (updated) => saveIssue(storageKey, updated),
      );
      if (outcome === "session-required" && !controller.signal.aborted) {
        setError(
          "Reopen your First Quote Studio Sandbox session, then check again.",
        );
      }
    } catch {
      if (!controller.signal.aborted) setError(uncertain);
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusy(false);
        if (!controller.signal.aborted) setRefresh((current) => current + 1);
      }
    }
  }

  function issueStatement(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const closingBalanceCents = parseClosingBalance(balance);
    if (closingBalanceCents === null) {
      setError(
        "Enter a closing balance from A$0.00 to A$1,000,000.00 with up to two decimal places.",
      );
      return;
    }
    void submit({
      status: "pending",
      requestId: crypto.randomUUID(),
      closingBalanceCents,
    });
  }

  function startAnother() {
    try {
      saveIssue(storageKey, null);
      setBalance("");
      setError("");
    } catch {
      setError(
        "Allow session storage in this browser to start another statement.",
      );
    }
  }

  const otherIssues = issues
    .filter((item) => item.requestId !== issue?.requestId)
    .slice(0, 5);
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <Link href="/workspace/issue" className="btn-quiet">
        <ArrowLeft aria-hidden="true" className="size-4" /> Issue a file
      </Link>
      <header className="space-y-2">
        <SandboxChip />
        <h1 className="text-3xl font-extrabold tracking-tight">
          Issue a sample bank statement
        </h1>
        <p className="max-w-xl text-sm leading-6 text-(--secondary)">
          Create a fictional Wattle Creek Demo Bank statement for public
          verification.
        </p>
      </header>

      <div className="grid items-start gap-5 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section
          className="panel space-y-5 p-5 sm:p-7"
          aria-labelledby="issuer-heading"
        >
          <div className="flex items-start gap-3">
            <span className="rounded-lg bg-(--accent-soft) p-2.5 text-(--accent-ink)">
              <FileText aria-hidden="true" className="size-5" />
            </span>
            <div>
              <h2 id="issuer-heading" className="text-lg font-bold">
                Bank statement
              </h2>
              <p className="text-sm leading-6 text-(--secondary)">
                {DEMO_STATEMENT_ISSUER}
              </p>
              <p className="text-sm leading-6 text-(--secondary)">
                Fictional account · Casey Sample · Ending in 0246
              </p>
            </div>
          </div>

          {issue?.status === "issued" ? (
            <>
              <div
                role="status"
                className="space-y-3 rounded-lg border border-(--border) bg-(--paper) p-4"
              >
                <p className="flex items-center gap-2 font-bold text-(--fg)">
                  <CheckCircle2
                    aria-hidden="true"
                    className="size-5 text-(--accent-ink)"
                  />
                  Statement issued
                </p>
                <dl className="space-y-3 text-sm">
                  <div>
                    <dt className="text-(--secondary)">Statement reference</dt>
                    <dd className="break-all font-semibold">
                      {issue.reference}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-(--secondary)">Closing balance</dt>
                    <dd className="font-semibold">
                      {formatClosingBalance(issue.closingBalanceCents)}
                    </dd>
                  </div>
                </dl>
              </div>
              <p className="text-sm leading-6 text-(--secondary)">
                Download the issued PDF to share it or check it in the public
                verifier.
              </p>
              <div className="flex flex-wrap items-center gap-2.5">
                <Button asChild>
                  <a href={issue.downloadUrl} download>
                    <Download aria-hidden="true" className="size-4" /> Download
                    PDF
                  </a>
                </Button>
                <Button asChild variant="outline">
                  <a
                    href={publicChecker}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open public verifier
                    <ArrowUpRight aria-hidden="true" className="size-4" />
                    <span className="sr-only"> (opens in a new tab)</span>
                  </a>
                </Button>
              </div>
              <Button
                type="button"
                variant="ghost"
                onClick={startAnother}
                disabled={busy}
              >
                Issue another sample
              </Button>
            </>
          ) : issue?.status === "pending" ? (
            <div className="space-y-3">
              <p className="font-bold" role="status">
                {busy ? "Checking issuance…" : "Issuance awaiting confirmation"}
              </p>
              {issue.reference && (
                <p className="break-all text-sm">Reference {issue.reference}</p>
              )}
              <p className="text-sm text-(--secondary)">
                Closing balance{" "}
                {formatClosingBalance(issue.closingBalanceCents)}.{" "}
                {busy
                  ? "SignuDoc is checking the same request on Dual Sandbox."
                  : "Check again to resume the same request."}
              </p>
              <Button
                type="button"
                onClick={() => void submit(issue)}
                disabled={busy}
              >
                {busy ? "Checking…" : "Check again"}
              </Button>
            </div>
          ) : (
            <form className="space-y-4" onSubmit={issueStatement}>
              <div className="space-y-1.5">
                <label
                  htmlFor="closing-balance"
                  className="block text-sm font-semibold"
                >
                  Closing balance (AUD)
                </label>
                <input
                  autoComplete="off"
                  className="field-input max-w-sm"
                  disabled={snapshot === null || busy}
                  id="closing-balance"
                  inputMode="decimal"
                  maxLength={14}
                  onChange={(event) => setBalance(event.target.value)}
                  placeholder="8,200.00"
                  required
                  value={balance}
                />
              </div>
              <Button type="submit" disabled={snapshot === null || busy}>
                Issue statement
              </Button>
            </form>
          )}
          {error && (
            <p role="alert" className="text-sm leading-6 text-(--danger)">
              {error}
            </p>
          )}
        </section>

        <aside className="space-y-4">
          <section className="panel space-y-2 p-5">
            <h2 className="font-bold">Public verification</h2>
            <p className="text-sm leading-6 text-(--secondary)">
              Anyone with the PDF can check whether it matches the issued copy.
              The verifier shows organisation identity separately. Wattle Creek
              Demo Bank is fictional.
            </p>
            <a
              href={publicChecker}
              className="btn-quiet"
              target="_blank"
              rel="noopener noreferrer"
            >
              Try the public verifier{" "}
              <ArrowUpRight aria-hidden="true" className="size-4" />
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </section>
          {(otherIssues.length > 0 || history.state === "unavailable") && (
            <section
              className="panel space-y-2 p-5"
              aria-labelledby="statement-history"
            >
              <h2 id="statement-history" className="font-bold">
                Recent sample statements
              </h2>
              {history.state === "unavailable" ? (
                <div className="space-y-1 text-sm text-(--secondary)">
                  <p>Statement history is temporarily unavailable.</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setRefresh((current) => current + 1)}
                  >
                    Reload history
                  </Button>
                </div>
              ) : (
                <ul className="divide-y divide-(--border)">
                  {otherIssues.map((item) => (
                    <li
                      key={item.requestId}
                      className="space-y-1 py-2.5 text-sm"
                    >
                      <p className="break-all font-semibold">
                        {item.reference}
                      </p>
                      <p className="text-(--secondary)">
                        {formatClosingBalance(item.closingBalanceCents)}
                      </p>
                      {item.status === "issued" ? (
                        <a
                          href={item.downloadUrl}
                          download
                          className="btn-quiet"
                          aria-label={`Download PDF for ${item.reference}`}
                        >
                          <Download aria-hidden="true" className="size-4" />{" "}
                          Download PDF
                        </a>
                      ) : (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={busy || issue?.status === "pending"}
                          onClick={() => void submit(item)}
                          aria-label={`Resume issuance for ${item.reference}`}
                        >
                          Resume issuance
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
