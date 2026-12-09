"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  accessDurationLabels,
  accessDurations,
  isHostedJobScope,
  isHostedReviewFlowScope,
  workspaceMcpScopeDescription,
  type HostedReviewFlowScope,
  type WorkspaceMcpScope,
} from "@/lib/product-mcp/grant-options";
import type { HostedReviewConsentStatus } from "@/lib/product-mcp/oauth";
import type { SignuDocApp } from "@/lib/signudoc-app";

function StandardAgentConsent({
  app,
  clientName,
  network,
  query,
  requestedScopes,
  reviewerReceiptJobs,
  workspace,
}: {
  app: SignuDocApp | null;
  clientName: string;
  network: "mainnet" | "sandbox";
  query: string;
  requestedScopes: WorkspaceMcpScope[];
  reviewerReceiptJobs: { jobId: string; title: string }[];
  workspace: { id: string; name: string };
}) {
  const receiptOnly = requestedScopes.length === 1 && requestedScopes[0] === "jobs:receipt";
  const [minutes, setMinutes] = useState(receiptOnly ? 15 : 60);
  const [scopes, setScopes] = useState<WorkspaceMcpScope[]>(
    receiptOnly ? ["jobs:receipt"] : ["workspace:read"],
  );
  const [receiptJobId, setReceiptJobId] = useState("");
  const receiptSelected = scopes.includes("jobs:receipt");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);

  async function decide(approve: boolean) {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await postWorkspace<{ redirectUrl: string }>(
        "/api/mcp-oauth/consent",
        {
          query,
          expectedWorkspace: workspace.id,
          approve,
          minutes,
          scopes,
          ...(approve && receiptSelected && receiptJobId
            ? { reviewerReceiptJobId: receiptJobId }
            : {}),
        },
      );
      if (!result.ok || !result.data?.redirectUrl) {
        throw new Error(
          result.data?.error ??
            "The connection could not be completed. Try again from your app.",
        );
      }
      window.location.replace(result.data.redirectUrl);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The connection could not be completed. Try again from your app.",
      );
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="panel w-full max-w-xl space-y-5 p-6 sm:p-8"
      onSubmit={(event) => {
        event.preventDefault();
        void decide(true);
      }}
    >
      <div className="space-y-2">
        <h1 className="break-words text-2xl font-extrabold tracking-tight">
          Connect an app to SignuDoc
        </h1>
        <p className="text-sm text-(--secondary)">
          Choose what this app can do in <strong>{workspace.name}</strong> on{" "}
          <strong>{network === "mainnet" ? "Mainnet" : "Sandbox"}</strong>.
        </p>
        <p className="break-words text-sm text-(--secondary)">
          The app gave its name as <strong>{clientName}</strong>.
        </p>
      </div>
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="mb-2 text-sm font-bold">Permissions</legend>
        {requestedScopes.map((scope) => (
          <label
            key={scope}
            className="flex items-start gap-3 rounded-xl border border-(--border) p-3 text-sm"
          >
            <input
              type="checkbox"
              className="mt-0.5"
              checked={scopes.includes(scope)}
              disabled={scope === "workspace:read" || receiptOnly}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setScopes((current) =>
                  checked
                    ? isHostedJobScope(scope)
                      ? ["workspace:read", scope]
                      : [...current.filter((item) => !isHostedJobScope(item)), scope]
                    : current.filter((item) => item !== scope),
                );
              }}
            />
            {scope === "workspace:read" && receiptSelected
              ? "Confirm the workspace for the selected review."
              : scope === "workspace:read" && scopes.includes("jobs:review")
                ? "Confirm the workspace identity. Job access is limited to this connection’s assignments."
                : workspaceMcpScopeDescription(scope, app)}
          </label>
        ))}
      </fieldset>
      {receiptSelected && (
        <label className="grid gap-1.5 text-sm font-semibold">
          Completed review
          <select
            className="field-input"
            value={receiptJobId}
            disabled={busy || reviewerReceiptJobs.length === 0}
            onChange={(event) => setReceiptJobId(event.target.value)}
          >
            <option value="">
              {reviewerReceiptJobs.length ? "Choose the review" : "No published review receipts"}
            </option>
            {reviewerReceiptJobs.map(({ jobId, title }) => (
              <option key={jobId} value={jobId}>{title}</option>
            ))}
          </select>
        </label>
      )}
      <label className="grid gap-1.5 text-sm font-semibold">
        Allow access for up to
        <select
          className="field-input"
          value={minutes}
          disabled={busy}
          onChange={(event) => setMinutes(Number(event.target.value))}
        >
          {accessDurations.map((duration) => (
            <option key={duration} value={duration}>
              {accessDurationLabels[duration]}
            </option>
          ))}
        </select>
      </label>
      <p className="text-sm text-(--secondary)">
        You can end access at any time in Agent access. Signing out or an
        expired workspace session also ends the connection.
        {network === "mainnet" &&
          " Mainnet charges require separate approval in the workspace."}
      </p>
      {error && (
        <p className="notice notice-warning text-sm" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || (receiptSelected && !receiptJobId)}>
          Allow access
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void decide(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

const pairedConsentPath = "/api/mcp-oauth/consent/flow";
type WaitingStatus = Extract<
  HostedReviewConsentStatus,
  { status: "unprepared" | "prepared" }
>;
const initialStatus: WaitingStatus = { status: "unprepared" };

function PairedReviewConsent({
  scope,
  query,
  workspace,
  standardConsent,
  offerPairedReviewSeparately,
}: {
  scope: HostedReviewFlowScope;
  query: string;
  workspace: { id: string; name: string };
  standardConsent: ReactNode;
  offerPairedReviewSeparately: boolean;
}) {
  const [waiting, setWaiting] = useState<WaitingStatus>(initialStatus);
  const [counterpartId, setCounterpartId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const isBuyer = scope === "jobs:flow-buyer";
  const appName = isBuyer ? "ChatGPT" : "Claude";
  const otherAppName = isBuyer ? "Claude" : "ChatGPT";
  const requestId = new URLSearchParams(query).get("request_id");
  const counterparts =
    waiting.status === "prepared" ? waiting.counterparts : [];
  const counterpart =
    counterparts.length === 1 ? counterparts[0].requestId : counterpartId;

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const result = await postWorkspace<HostedReviewConsentStatus>(
        pairedConsentPath,
        {
          action: "status",
          query,
          expectedWorkspace: workspace.id,
        },
      );
      if (!active) return;
      if (!result.ok || !result.data) {
        if ([400, 401, 403, 409].includes(result.status)) {
          setError(
            result.data?.error ??
              "This request has expired. Start again in your app.",
          );
          return;
        }
      } else if ("redirectUrl" in result.data) {
        window.location.replace(result.data.redirectUrl);
        return;
      } else {
        if (!sending.current) setWaiting(result.data);
        if (result.data.status === "unprepared" && !sending.current) return;
      }
      timer = setTimeout(poll, 3_000);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query, waiting.status, workspace.id]);

  async function change(action: "stage" | "approve" | "cancel") {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await postWorkspace<HostedReviewConsentStatus>(
        pairedConsentPath,
        {
          action,
          query,
          expectedWorkspace: workspace.id,
          ...(action === "approve"
            ? { counterpartRequestId: counterpart }
            : {}),
        },
      );
      if (!result.ok || !result.data) {
        setError(
          result.data?.error ??
            "The connection could not be completed. Try again.",
        );
      } else if ("redirectUrl" in result.data) {
        window.location.replace(result.data.redirectUrl);
      } else {
        setWaiting(result.data);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const pairedConsent = (
    <section className="panel space-y-5 p-6 sm:p-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-extrabold tracking-tight">
          Connect ChatGPT and Claude for one review
        </h1>
        <p className="text-sm text-(--secondary)">
          Connect both apps to <strong>{workspace.name}</strong> for one
          unpaid review on Sandbox. Open both connection requests in this
          browser while signed in as the workspace owner.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-sm">
          <li>
            <strong>ChatGPT</strong> sends the request, accepts the signed
            delivery and records the acceptance receipt on Dual Sandbox.
          </li>
          <li>
            <strong>Claude</strong> claims the review and submits the signed
            delivery.
          </li>
          <li>
            Both apps can verify the acceptance and Dual Sandbox receipt for
            this review.
          </li>
        </ul>
      </div>

      {waiting.status === "prepared" && (
        <div className="space-y-3" aria-live="polite">
          <p className="text-sm text-(--secondary)">
            {counterparts.length
              ? "Both apps are ready. One approval gives them access for up to 15 minutes."
              : `${appName} is ready. Open the connection request in ${otherAppName} and prepare it for this review.`}
          </p>
          {requestId && (
            <p className="text-xs text-(--secondary)">
              This {appName} request ends in {requestId.slice(-8)}.
            </p>
          )}
          {counterparts.length > 1 && (
            <label className="grid gap-1.5 text-sm font-semibold">
              Choose the {otherAppName} request
              <select
                className="field-input"
                disabled={busy}
                value={counterpartId}
                onChange={(event) => setCounterpartId(event.target.value)}
              >
                <option value="">Select a connection request</option>
                {counterparts.map(({ requestId, createdAt }) => (
                  <option key={requestId} value={requestId}>
                    {new Date(createdAt).toLocaleTimeString()} (
                    {requestId.slice(-8)})
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      {error && (
        <p className="notice notice-warning text-sm" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {waiting.status === "unprepared" ? (
          <Button
            type="button"
            disabled={busy}
            onClick={() => void change("stage")}
          >
            Prepare {appName} for this review
          </Button>
        ) : (
          <Button
            type="button"
            disabled={
              busy ||
              !counterparts.some(({ requestId }) => requestId === counterpart)
            }
            onClick={() => void change("approve")}
          >
            Approve both apps
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => void change("cancel")}
        >
          Cancel
        </Button>
      </div>
    </section>
  );

  if (offerPairedReviewSeparately && waiting.status === "unprepared") {
    return (
      <div className="w-full max-w-xl space-y-4">
        <details className="space-y-2">
          <summary className="cursor-pointer text-sm font-semibold">
            Use this app for one paired review
          </summary>
          {pairedConsent}
        </details>
        {standardConsent}
      </div>
    );
  }

  return (
    <div className="w-full max-w-xl space-y-4">
      {pairedConsent}
      {waiting.status === "unprepared" && standardConsent && (
        <details className="space-y-2">
          <summary className="cursor-pointer text-sm font-semibold">
            Connect this app separately
          </summary>
          {standardConsent}
        </details>
      )}
    </div>
  );
}

export function WorkspaceAgentConsent({
  hostedReviewFlowScope,
  ...props
}: Parameters<typeof StandardAgentConsent>[0] & {
  hostedReviewFlowScope: HostedReviewFlowScope | null;
}) {
  const requestedScopes = props.requestedScopes.filter(
    (scope) => !isHostedReviewFlowScope(scope),
  );
  const standardConsent =
    requestedScopes.length > 0 ? (
      <StandardAgentConsent {...props} requestedScopes={requestedScopes} />
    ) : null;

  return hostedReviewFlowScope ? (
    <PairedReviewConsent
      scope={hostedReviewFlowScope}
      query={props.query}
      workspace={props.workspace}
      standardConsent={standardConsent}
      offerPairedReviewSeparately={
        !props.requestedScopes.includes(hostedReviewFlowScope)
      }
    />
  ) : (
    standardConsent
  );
}
