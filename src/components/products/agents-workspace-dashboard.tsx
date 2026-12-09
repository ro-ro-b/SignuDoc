"use client";

import Link from "next/link";
import { useCallback, useContext, useRef, useState } from "react";
import {
  ArrowRight,
  BriefcaseBusiness,
  Building2,
  ChevronRight,
  CircleCheck,
  CirclePause,
  ClipboardCheck,
  FolderOpen,
  Hourglass,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Users,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import dashboard from "@/components/workspace/workspace-dashboard.module.css";
import { WorkspaceSnapshot } from "@/components/workspace/workspace-snapshot";
import {
  formatDateTime,
  PanelSkeleton,
  useConsoleData,
} from "@/components/workspace/workspace-ui";

import {
  agentScopeLabels,
  groupAgentJobs,
  readAgentGrants,
  readAgentJobs,
  type JobFilter,
} from "./agents-dashboard-data";
import { AgentWorkQueue } from "./agent-work-queue";
import { ProductAccessContext } from "./workspace-product-home";

const jobsPath = "/workspace/agent-jobs";
const accessPath = "/workspace/agent-access";
const pageSize = 5;
const connectionPreviewSize = 3;

const jobFilters = [
  { id: "all", label: "All jobs", icon: BriefcaseBusiness },
  { id: "attention", label: "Needs your review", icon: ClipboardCheck },
  { id: "waiting", label: "Awaiting others", icon: Hourglass },
  { id: "accepted", label: "Accepted", icon: CircleCheck },
  { id: "stopped", label: "Review stopped", icon: CirclePause },
] as const;

const emptyMessages: Record<JobFilter, string> = {
  all: "No private jobs yet",
  attention: "No jobs need your review",
  waiting: "No jobs are awaiting others",
  accepted: "No jobs have been accepted",
  stopped: "No reviews have stopped",
};

function RefreshRecords({
  busy,
  label,
  onRefresh,
}: {
  busy: boolean;
  label: string;
  onRefresh: () => void;
}) {
  return (
    <button
      aria-busy={busy}
      aria-label={label}
      className={dashboard.refresh}
      disabled={busy}
      onClick={onRefresh}
      title={label}
      type="button"
    >
      <RefreshCw aria-hidden="true" size={16} />
    </button>
  );
}

function PrivateJobInbox({ workspaceId }: { workspaceId: string }) {
  const pick = useCallback(
    (payload: unknown) => readAgentJobs(payload, workspaceId),
    [workspaceId],
  );
  const { state, refresh } = useConsoleData(
    "agent-jobs",
    pick,
    "/api/workspace/agent-jobs",
  );
  const [filter, setFilter] = useState<JobFilter>("all");
  const [limit, setLimit] = useState(pageSize);
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const groups = state.status === "ready" ? groupAgentJobs(state.data) : null;
  const query = search.trim().toLowerCase();
  const selected = groups?.[filter];
  const shown = query
    ? selected?.filter((job) =>
        [job.title, job.participant, job.jobId].some((value) =>
          value?.toLowerCase().includes(query),
        ),
      )
    : selected;
  const busy =
    state.status === "loading" ||
    (state.status === "ready" && state.refreshing);

  function select(next: JobFilter) {
    setFilter(next);
    setLimit(pageSize);
  }

  function changeSearch(value: string) {
    setSearch(value);
    setLimit(pageSize);
  }

  return (
    <>
      {state.status === "ready" && <AgentWorkQueue jobs={state.data} />}
      {groups && (
        <div
          aria-label="Filter private jobs by status"
          className={dashboard.metrics}
          role="group"
        >
          {jobFilters.map(({ id, label, icon: Icon }) =>
            id === "stopped" &&
            groups.stopped.length === 0 &&
            filter !== id ? null : (
              <button
                aria-controls="private-job-results"
                aria-pressed={filter === id}
                className={dashboard.metric}
                data-status={id}
                key={id}
                onClick={() => select(id)}
                type="button"
              >
                <span className={dashboard.metricLabel}>
                  <Icon aria-hidden="true" size={16} />
                  {label}
                </span>
                <span className={dashboard.metricNumber}>
                  {groups[id].length}
                </span>
              </button>
            ),
          )}
        </div>
      )}
      <section
        aria-labelledby="private-jobs-heading"
        className={dashboard.card}
      >
        <div className={dashboard.inboxHead}>
          <h2 id="private-jobs-heading">Private jobs</h2>
          <RefreshRecords
            busy={busy}
            label="Refresh private jobs"
            onRefresh={refresh}
          />
        </div>
        {groups && (groups.all.length > 0 || search) && (
          <div className="flex flex-wrap items-center gap-2 border-b border-(--border) px-4 py-2.5 sm:px-5">
            <label className="relative min-w-0 flex-1 sm:max-w-sm">
              <span className="sr-only">Search private jobs</span>
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-(--secondary)"
              />
              <input
                autoComplete="off"
                className="field-input w-full pl-9"
                onChange={(event) => changeSearch(event.currentTarget.value)}
                placeholder="Search title, participant or job ID"
                ref={searchInput}
                type="search"
                value={search}
              />
            </label>
            {search && (
              <button
                className={dashboard.textLink}
                type="button"
                onClick={() => {
                  changeSearch("");
                  searchInput.current?.focus();
                }}
              >
                Clear search
              </button>
            )}
          </div>
        )}
        <div id="private-job-results" aria-busy={busy}>
          {state.status === "loading" && (
            <div
              className="px-5 py-6"
              aria-label="Loading private jobs"
              role="status"
            >
              <PanelSkeleton rows={4} />
            </div>
          )}
          {state.status === "error" && (
            <div className={dashboard.empty} role="alert">
              <div>
                <h3>Private jobs could not be loaded</h3>
                <p>{state.message}</p>
                <button
                  className={dashboard.textLink}
                  onClick={refresh}
                  type="button"
                >
                  Try again
                </button>
              </div>
            </div>
          )}
          {shown && (
            <>
              <p className="sr-only" role="status">
                {shown.length} {shown.length === 1 ? "job" : "jobs"} in this
                view
              </p>
              {shown.length > 0 ? (
                <ul className={dashboard.rows}>
                  {shown
                    .slice(0, limit)
                    .map(({ jobId, title, updatedAt, presentation }) => (
                      <li key={jobId}>
                        <Link
                          href={`/agent-jobs/${jobId}`}
                          className={dashboard.row}
                          prefetch={false}
                        >
                          <span className={dashboard.documentIcon}>
                            <BriefcaseBusiness aria-hidden="true" size={20} />
                          </span>
                          <span className={dashboard.rowBody}>
                            <strong>{title}</strong>
                            <time
                              className={dashboard.date}
                              dateTime={new Date(updatedAt).toISOString()}
                            >
                              Updated {formatDateTime(updatedAt)}
                            </time>
                          </span>
                          <span className={dashboard.rowEnd}>
                            <span className={`pill pill-${presentation.tone}`}>
                              {presentation.label}
                            </span>
                            <span className={dashboard.rowAction}>
                              {presentation.action}{" "}
                              <ChevronRight aria-hidden="true" size={14} />
                            </span>
                          </span>
                        </Link>
                      </li>
                    ))}
                </ul>
              ) : (
                <div className={dashboard.empty}>
                  <FolderOpen aria-hidden="true" size={24} />
                  <div>
                    <h3>
                      {query
                        ? "No private jobs match your search"
                        : emptyMessages[filter]}
                    </h3>
                    {filter === "all" && !query && (
                      <p>
                        Start a job to request a quote or an invited review.
                      </p>
                    )}
                    {filter !== "all" && (
                      <button
                        className={dashboard.textLink}
                        onClick={() => select("all")}
                        type="button"
                      >
                        {query ? "Search all job statuses" : "Show all jobs"}{" "}
                        <ArrowRight aria-hidden="true" size={14} />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
        {shown && shown.length > limit && (
          <div className={dashboard.inboxFooter}>
            <button
              className={dashboard.textLink}
              onClick={() => setLimit((previous) => previous + pageSize)}
              type="button"
            >
              Show more jobs
            </button>
          </div>
        )}
      </section>
    </>
  );
}

function Connections({ workspaceId }: { workspaceId: string }) {
  const pick = useCallback(
    (payload: unknown) => readAgentGrants(payload, workspaceId),
    [workspaceId],
  );
  const { state, refresh } = useConsoleData(
    "agent-access",
    pick,
    "/api/workspace/agent-access",
  );
  const busy =
    state.status === "loading" ||
    (state.status === "ready" && state.refreshing);

  return (
    <section
      aria-labelledby="agent-connections-heading"
      className={dashboard.card}
    >
      <div className={dashboard.inboxHead}>
        <h2 id="agent-connections-heading">Agent connections</h2>
        <RefreshRecords
          busy={busy}
          label="Refresh agent connections"
          onRefresh={refresh}
        />
      </div>
      <div aria-busy={busy} className="space-y-3 px-5 py-4">
        {state.status === "loading" && (
          <div aria-label="Loading agent connections" role="status">
            <PanelSkeleton rows={2} />
          </div>
        )}
        {state.status === "error" && (
          <p className="text-sm text-(--secondary)" role="alert">
            Agent connections could not be loaded. {state.message}
          </p>
        )}
        {state.status === "ready" &&
          (state.data.length === 0 ? (
            <p className="text-sm text-(--secondary)" role="status">
              No active connections. Connect an app to set its permissions and
              expiry.
            </p>
          ) : (
            <>
              <p className="text-sm font-semibold" role="status">
                {state.data.length} active{" "}
                {state.data.length === 1 ? "connection" : "connections"}
              </p>
              <ul className="divide-y divide-(--border)">
                {state.data.slice(0, connectionPreviewSize).map((grant) => (
                  <li
                    className="min-w-0 py-2 first:pt-0 last:pb-0"
                    key={grant.id}
                  >
                    <strong className="block wrap-anywhere text-sm">
                      {grant.name}
                    </strong>
                    <p className="text-xs leading-5 text-(--secondary)">
                      {grant.scopes
                        .map((scope) => agentScopeLabels[scope])
                        .join(", ")}
                    </p>
                    <time
                      className="text-xs text-(--secondary)"
                      dateTime={new Date(grant.expiresAt).toISOString()}
                    >
                      Expires {formatDateTime(grant.expiresAt)}
                    </time>
                  </li>
                ))}
              </ul>
            </>
          ))}
      </div>
      <div className={dashboard.inboxFooter}>
        <Link href={accessPath} className={dashboard.textLink}>
          Manage agent access <ArrowRight aria-hidden="true" size={14} />
        </Link>
      </div>
    </section>
  );
}

export function AgentsWorkspaceDashboard() {
  const access = useContext(ProductAccessContext);
  const workspaceId = access?.workspaceId;
  const owner = Boolean(access?.owner && workspaceId);
  const canUseJobs = owner && access?.privateJobs;
  const canUseConnections = owner && access?.agentAccess;
  const tools = [
    {
      show: canUseJobs && !access?.mainnet,
      href: "/workspace/document-use",
      label: "Quote revisions",
      description: "Supply revised quote files to buyers",
      icon: FolderOpen,
    },
    {
      show: canUseJobs && !access?.mainnet,
      href: "/workspace/agent-reviews",
      label: "Work studio",
      description: "Brief an agent, check evidence and revisit saved work",
      icon: ClipboardCheck,
    },
    {
      show: access?.providerConsole,
      href: "/workspace/provider-console",
      label: "Provider console",
      description: "Manage client work and handoffs",
      icon: BriefcaseBusiness,
    },
    {
      show: access?.serviceProviders,
      href: "/workspace/service-providers",
      label: "Service providers",
      description: "Review providers and the work they prepared",
      icon: Building2,
    },
    {
      show: owner,
      href: "/workspace/team",
      label: "Manage team",
      description: "Members and invitations",
      icon: Users,
    },
  ].filter((tool) => tool.show);
  const showSidebar = owner || tools.length > 0;
  const connections = canUseConnections && workspaceId ? (
    <Connections key={workspaceId} workspaceId={workspaceId} />
  ) : null;

  return (
    <div className={dashboard.dashboard}>
      <header className={dashboard.pageHead}>
        <div>
          <h1>Agents</h1>
          {canUseJobs && (
            <p>
              Brief a participant, track deadlines and review what they deliver.
            </p>
          )}
        </div>
        {canUseJobs ? (
          <Button asChild>
            <Link href={jobsPath}>
              <Plus aria-hidden="true" /> New private job
            </Link>
          </Button>
        ) : canUseConnections ? (
          <Button asChild>
            <Link href={accessPath}>
              <Plug aria-hidden="true" /> Connect an agent
            </Link>
          </Button>
        ) : null}
      </header>
      <div className={showSidebar ? dashboard.workspaceGrid : undefined}>
        <div className={dashboard.mainColumn}>
          {canUseJobs && workspaceId ? (
            <PrivateJobInbox key={workspaceId} workspaceId={workspaceId} />
          ) : connections ?? (
            <section className={dashboard.card}>
              <div className={dashboard.empty}>
                <FolderOpen aria-hidden="true" size={24} />
                <div>
                  <h2>
                    {owner
                      ? "Private jobs are unavailable"
                      : "Private jobs and agent access"}
                  </h2>
                  {!owner && (
                    <p>
                      Your workspace owner manages private jobs and agent
                      connections.
                    </p>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
        {showSidebar && (
          <aside
            aria-label="Agent connections and workspace tools"
            className={dashboard.sidebar}
          >
            {canUseJobs && connections}
            {owner && (
              <WorkspaceSnapshot key={workspaceId} showSigningLinks={false} />
            )}
            {tools.length > 0 && (
              <nav aria-label="Workspace tools" className={dashboard.tools}>
                <h2>Workspace tools</h2>
                {tools.map(({ href, label, description, icon: Icon }) => (
                  <Link href={href} key={href}>
                    <Icon aria-hidden="true" />
                    <span>
                      {label}
                      <small>{description}</small>
                    </span>
                    <ChevronRight aria-hidden="true" />
                  </Link>
                ))}
              </nav>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}
