"use client";

import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  CopyValue,
  formatDateTime,
  postWorkspace,
  useConsoleData,
} from "@/components/workspace/workspace-ui";
import {
  accessDurationLabels,
  accessDurations,
  supportedWorkspaceMcpScopes,
  workspaceMcpScopeDescription,
  type WorkspaceGrantSummary,
  type WorkspaceMcpScope,
} from "@/lib/product-mcp/grant-options";
import type { SignuDocApp } from "@/lib/signudoc-app";

const managementPath = "/api/workspace/agent-access";
const combinedFirstRequest =
  "Show which SignuDoc workspace and network I am connected to, then list the agreements waiting for a signature.";
const firstRequests: Record<SignuDocApp, string> = {
  issuance:
    "Show which SignuDoc workspace and network I am connected to, then show me how to issue and verify a file.",
  agreements: combinedFirstRequest,
  agents:
    "Show which SignuDoc workspace and network I am connected to, then use my work queue to show questions, decisions and deadlines that need my attention.",
};
const scopeLabels: Record<WorkspaceMcpScope, string> = {
  "documents:issue": "Issue files",
  "quotes:supply": "Submit supplier quote revisions",
  "jobs:dispatch": "Dispatch unpaid agent jobs",
  "jobs:review": "Review assigned agent jobs",
  "jobs:receipt": "Verify one completed review receipt",
  "jobs:flow-buyer": "Buy and verify one unpaid review",
  "jobs:flow-reviewer": "Sign and verify one assigned review",
  "documents:manage": "Replace and withdraw issued files",
  "workspace:read": "Read workspace information",
  "agreements:prepare": "Prepare agreement drafts",
  "workspace:operate": "Perform workspace operations",
};
type IssuedGrant = { grant: WorkspaceGrantSummary; token: string };

function AgentAppSetup({
  endpoint,
  network,
  firstRequest,
}: {
  endpoint: string;
  network: "sandbox" | "mainnet";
  firstRequest: string;
}) {
  const address = useRef<HTMLInputElement>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "selected">(
    "idle",
  );

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(endpoint);
      setCopyState("copied");
    } catch {
      address.current?.focus();
      address.current?.select();
      setCopyState("selected");
    }
  }

  return (
    <section className="panel min-w-0 space-y-4 p-5 sm:p-6">
      <h2 className="text-lg font-bold">Connect an app</h2>
      <Tabs defaultValue="claude" className="flex-col gap-4">
        <TabsList
          aria-label="Choose your app"
          className="h-11 w-full bg-(--surface) group-data-horizontal/tabs:h-11 sm:w-fit [&_[data-state=active]]:bg-(--paper) [&_[data-state=active]]:font-semibold [&_[data-state=active]]:text-(--accent-ink) [&_[data-state=active]]:shadow-sm"
        >
          <TabsTrigger value="claude" className="px-2 sm:px-3">
            Claude
          </TabsTrigger>
          <TabsTrigger value="codex" className="px-2 sm:px-3">
            Codex
          </TabsTrigger>
          <TabsTrigger value="claude-code" className="px-2 sm:px-3">
            Claude Code
          </TabsTrigger>
        </TabsList>
        <ol className="list-decimal space-y-4 pl-5 text-sm marker:font-bold marker:text-(--accent)">
          <li className="space-y-2 pl-1">
            <h3 className="font-bold">Copy your SignuDoc address</h3>
            <div className="flex flex-col items-start gap-2">
              <input
                ref={address}
                aria-label="SignuDoc server address"
                className="w-full min-w-0 rounded-lg border border-(--border) bg-(--surface) px-3 py-2 font-mono text-xs text-(--fg)"
                value={endpoint}
                readOnly
                spellCheck={false}
                onFocus={(event) => event.target.select()}
              />
              <Button
                type="button"
                size="sm"
                onClick={() => void copyAddress()}
              >
                {copyState === "copied" ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Copy aria-hidden="true" />
                )}
                {copyState === "copied" ? "Copied" : "Copy address"}
              </Button>
            </div>
            <span
              role="status"
              className={
                copyState === "selected" ? "text-(--secondary)" : "sr-only"
              }
            >
              {copyState === "selected"
                ? "The address is selected. Use your device’s Copy command."
                : copyState === "copied"
                  ? "SignuDoc address copied."
                  : ""}
            </span>
          </li>
          <li className="space-y-1.5 border-t border-(--border) pt-4 pl-1">
            <h3 className="font-bold">Add SignuDoc in your app</h3>
            <TabsContent value="claude" className="space-y-2">
              <p>
                Choose <strong>Add → Add custom connector</strong>, name it
                SignuDoc, and paste the address. Choose{" "}
                <strong>Register automatically</strong> if asked.
              </p>
              <Button asChild variant="outline" size="sm">
                <a
                  href="https://claude.ai/customize/connectors"
                  target="_blank"
                  rel="noreferrer"
                >
                  Open Claude connectors
                  <ArrowUpRight aria-hidden="true" />
                </a>
              </Button>
            </TabsContent>
            <TabsContent value="codex">
              <p>
                In Codex, open{" "}
                <strong>Settings → MCP servers → Add server</strong>. Name it
                SignuDoc, choose <strong>Streamable HTTP</strong>, and paste the
                address. Save, then choose <strong>Authenticate</strong> when
                the server asks you to sign in.
              </p>
            </TabsContent>
            <TabsContent value="claude-code">
              <p>
                Add a remote HTTP server named SignuDoc using the address above.
                Open <strong>/mcp</strong> in Claude Code to sign in.
              </p>
            </TabsContent>
          </li>
          <li className="space-y-1.5 border-t border-(--border) pt-4 pl-1">
            <h3 className="font-bold">Sign in and approve access</h3>
            <p>
              Follow the sign-in in your app. In SignuDoc, check the workspace
              and choose <strong>Allow access</strong>. Read-only access is
              selected to start.
            </p>
            {network === "mainnet" && (
              <p className="text-xs text-(--secondary)">
                Mainnet fees require a separate owner approval.
              </p>
            )}
          </li>
        </ol>
      </Tabs>
      <details className="border-t border-(--border) pt-3">
        <summary className="cursor-pointer text-sm font-bold">
          Try a first request
        </summary>
        <p className="mt-2 text-sm">{firstRequest}</p>
        <CopyValue label="first question" value={firstRequest} />
      </details>
    </section>
  );
}

export function WorkspaceAgentAccess({
  app,
  endpoint,
  network,
  workspace,
}: {
  app: SignuDocApp | null;
  endpoint: string;
  network: "sandbox" | "mainnet";
  workspace: { id: string; name: string };
}) {
  const pick = useCallback(
    (value: unknown) => {
      const data = value as {
        workspaceId?: unknown;
        grants?: WorkspaceGrantSummary[];
      } | null;
      return data?.workspaceId === workspace.id && Array.isArray(data.grants)
        ? data.grants
        : null;
    },
    [workspace.id],
  );
  const { state, refresh } = useConsoleData(
    "agent-access",
    pick,
    managementPath,
  );
  const [name, setName] = useState("");
  const [minutes, setMinutes] = useState<number>(60);
  const [scopes, setScopes] = useState<WorkspaceMcpScope[]>(["workspace:read"]);
  const [issued, setIssued] = useState<IssuedGrant | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const expiryHintId = useId();
  const showExpiryHint = minutes >= 1_440;
  const posting = useRef(false);
  const issueAttempt = useRef<string | null>(null);

  // Discard the one-time response when this document leaves the screen,
  // including navigation into the browser's back/forward cache.
  useEffect(() => {
    const clear = () => {
      setIssued(null);
      setRevealed(false);
      setCopied(false);
    };
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);

  async function save(action: "create" | "revoke", id?: string) {
    if (posting.current) return;
    posting.current = true;
    setBusy(true);
    setNotice("");
    try {
      if (action === "create") {
        const attemptId = issueAttempt.current ?? crypto.randomUUID();
        issueAttempt.current = attemptId;
        const response = await postWorkspace<IssuedGrant>(managementPath, {
          action,
          id: attemptId,
          name,
          minutes,
          scopes,
          expectedWorkspace: workspace.id,
        });
        if (
          response.ok &&
          response.data?.token &&
          response.data.grant.id === attemptId
        ) {
          setIssued({ token: response.data.token, grant: response.data.grant });
          setRevealed(false);
          setCopied(false);
          setName("");
          issueAttempt.current = null;
        } else if (
          response.status === 0 ||
          response.status >= 500 ||
          response.status === 409
        ) {
          // Reconcile a lost one-time response against the owner's active list.
          setNotice(
            "Check Active connections below. If this request created a connection and its token was lost, revoke it before creating a replacement.",
          );
        } else {
          setNotice(
            response.data?.error ?? "The connection could not be created.",
          );
          issueAttempt.current = null;
        }
      } else if (id) {
        const response = await postWorkspace<{ revoked: string }>(
          managementPath,
          { action, id, expectedWorkspace: workspace.id },
        );
        if (response.ok && response.data?.revoked === id) {
          if (issued?.grant.id === id) setIssued(null);
          if (issueAttempt.current === id) issueAttempt.current = null;
          setNotice("Connection revoked.");
        } else {
          setNotice(
            response.data?.error ??
              "Refresh the list to check this connection.",
          );
        }
      }
      refresh();
    } finally {
      posting.current = false;
      setBusy(false);
    }
  }

  async function copyToken() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.token);
      setCopied(true);
    } catch {
      setRevealed(true);
      setNotice(
        "Select the token and copy it into your client’s private credential setting.",
      );
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      <header className="space-y-2">
        <h1 className="text-3xl font-extrabold tracking-tight">Agent access</h1>
        <p className="text-sm text-(--secondary)">
          Connect an app to <strong>{workspace.name}</strong> on{" "}
          <strong>{network === "mainnet" ? "Mainnet" : "Sandbox"}</strong>. You
          choose what it can do and when access ends.
        </p>
      </header>
      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(0,1fr)]">
        <AgentAppSetup
          endpoint={endpoint}
          network={network}
          firstRequest={app ? firstRequests[app] : combinedFirstRequest}
        />
        <section className="panel min-w-0 space-y-3 p-5 sm:p-6">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-lg font-bold">Active connections</h2>
            <button className="btn-quiet" type="button" onClick={refresh}>
              Refresh
            </button>
          </div>
          {state.status === "loading" ? (
            <p role="status">Loading connections…</p>
          ) : state.status === "error" ? (
            <p role="alert">{state.message}</p>
          ) : state.data.length === 0 ? (
            <div className="space-y-2 text-sm text-(--secondary)">
              <p className="font-semibold text-(--fg)">No active workspace connections.</p>
              <p>Expired or revoked connections drop off this list.</p>
              {(!app || app === "agents") && (
                <p>
                  Reviewers invited to a single job appear in that job’s history.{" "}
                  <a href="/workspace/agent-jobs" className="font-semibold underline">
                    View private jobs
                  </a>
                </p>
              )}
            </div>
          ) : (
            <ul className="divide-y divide-(--border)">
              {state.data.map((grant) => (
                <li
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="min-w-0">
                    <strong className="block break-words">{grant.name}</strong>
                    <p className="text-sm text-(--secondary)">
                      {grant.scopes.map((s) => scopeLabels[s]).join(", ")} •
                      expires {formatDateTime(grant.expiresAt)}
                    </p>
                  </div>
                  <Button
                    variant="outline"
                    type="button"
                    disabled={busy}
                    aria-label={`Revoke access for ${grant.name}`}
                    onClick={() => void save("revoke", grant.id)}
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {(!app || app === "agents") && (
        <details className="panel p-6">
          <summary className="cursor-pointer text-sm font-bold">
            Connect an invited reviewer with A2A
          </summary>
          <div className="mt-4 space-y-3">
            <p className="text-sm text-(--secondary)">
              Give the reviewer this Agent Card to discover the service. Create
              a private invitation in{" "}
              <a
                className="font-semibold underline"
                href="/workspace/agent-jobs"
              >
                Agent jobs
              </a>{" "}
              to grant access to a specific job.
            </p>
            <CopyValue
              full
              label="A2A Agent Card address"
              value={new URL("/.well-known/agent-card.json", endpoint).href}
            />
            <a
              className="inline-block text-sm font-semibold underline"
              href="/api/a2a/extensions/private-jobs/v1"
            >
              View the signed-job extension
            </a>
          </div>
        </details>
      )}
      <details className="panel p-6">
        <summary className="cursor-pointer text-sm font-bold">
          Manual token setup
        </summary>
        <form
          className="mt-4 space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            void save("create");
          }}
        >
          <p className="text-sm text-(--secondary)">
            Use this option if your app requires a bearer token. Signing out of
            the workspace session that created the token ends its access.
          </p>
          {network === "mainnet" && (
            <p className="notice notice-warning text-sm">
              This connection can prepare and read workspace work. It cannot
              approve a Mainnet fee: the workspace owner must review the exact
              action, fee and effect in the authenticated workspace.
            </p>
          )}
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-semibold">
              Connection name
              <input
                className="field-input"
                required
                maxLength={64}
                autoComplete="off"
                placeholder="e.g. My reporting app"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <div className="grid gap-1.5">
              <label className="grid gap-1.5 text-sm font-semibold">
                Access expires after
                <select
                  className="field-input"
                  aria-describedby={showExpiryHint ? expiryHintId : undefined}
                  value={minutes}
                  onChange={(event) => setMinutes(Number(event.target.value))}
                >
                  {accessDurations.map((n) => (
                    <option key={n} value={n}>
                      {accessDurationLabels[n]}
                    </option>
                  ))}
                </select>
              </label>
              {showExpiryHint && (
                <p id={expiryHintId} className="text-xs text-(--secondary)">
                  Access can end sooner if the issuing workspace session ends,
                  including after 12 hours without browser activity.
                </p>
              )}
            </div>
          </div>
          <fieldset className="space-y-2">
            <legend className="mb-1 text-sm font-bold">
              Permissions for this connection
            </legend>
            {supportedWorkspaceMcpScopes(network, app, "manual").map((scope) => (
              <label
                key={scope}
                className="flex items-start gap-3 rounded-xl border border-(--border) p-3"
              >
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setScopes((current) =>
                      checked
                        ? [...current, scope]
                        : current.filter((item) => item !== scope),
                    );
                  }}
                />
                <span>
                  <strong className="block text-sm">
                    {scopeLabels[scope]}
                  </strong>
                  <span className="text-sm text-(--secondary)">
                    {workspaceMcpScopeDescription(scope, app)}
                  </span>
                </span>
              </label>
            ))}
          </fieldset>
          <Button
            type="submit"
            disabled={busy || !name.trim() || !scopes.length || Boolean(issued)}
          >
            Create access token
          </Button>
        </form>
        <p className="mt-4 text-sm text-(--secondary)">
          Manual tokens use a separate server address.
        </p>
        <CopyValue
          label="manual server address"
          value={new URL("/api/mcp", endpoint).href}
          full
        />
      </details>
      {issued && (
        <section
          className="panel space-y-3 p-6"
          aria-labelledby="issued-grant-title"
        >
          <h2 id="issued-grant-title" className="text-lg font-bold">
            Token for {issued.grant.name}
          </h2>
          <p className="text-sm text-(--secondary)">
            Copy this token now. It expires{" "}
            {formatDateTime(issued.grant.expiresAt)} and can be viewed only on
            this screen.
          </p>
          <input
            className="field-input w-full font-mono"
            aria-label="One-time access token"
            autoComplete="off"
            spellCheck={false}
            type={revealed ? "text" : "password"}
            readOnly
            value={issued.token}
            onFocus={(e) => e.target.select()}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={() => void copyToken()}>
              {copied ? "Token copied" : "Copy token"}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setRevealed((value) => !value)}
            >
              {revealed ? "Hide token" : "Show token"}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => setIssued(null)}
            >
              Done
            </Button>
          </div>
        </section>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
