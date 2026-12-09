"use client";


import Link from "next/link";
import { useState } from "react";
import {
  ArrowRight,
  BookOpen,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleSlash,
  Clock3,
  FileX2,
  Hourglass,
  Files,
  FilePenLine,
  FileText,
  FolderOpen,
  Layers,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  Users,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  statusOf,
  useWorkspaceAgreements,
} from "@/components/workspace/use-workspace-agreements";
import { WorkspaceSnapshot } from "@/components/workspace/workspace-snapshot";
import {
  formatDateTime,
  LoadError,
  PanelSkeleton,
  useIsWorkspaceOwner,
  useStatementIssuerAvailable,
} from "@/components/workspace/workspace-ui";
import { inboxStatusOf } from "@/lib/dual-tenant/inbox-status";
import type { TenantListItem } from "@/lib/dual-tenant/view";
import { sampleQuote } from "@/lib/quote-demo/terms";
import styles from "./workspace-dashboard.module.css";

const filters = [
  { id: "all", label: "All agreements", icon: Files },
  { id: "draft", label: "Drafts", icon: FilePenLine },
  { id: "sent", label: "Out for signature", icon: Send },
  { id: "sealed", label: "Signed and sealed", icon: ShieldCheck },
  { id: "expired", label: "Expired", icon: Clock3 },
  { id: "attention", label: "Held agreements", icon: CircleAlert },
  { id: "awaiting", label: "Awaiting confirmation", icon: Hourglass },
  { id: "declined", label: "Declined", icon: FileX2 },
  { id: "voided", label: "Voided", icon: CircleSlash },
] as const;
type Filter = (typeof filters)[number]["id"];

const emptyMessages: Record<Filter, string> = {
  all: "No agreements yet",
  draft: "No drafts",
  sent: "No agreements are out for signature",
  sealed: "No signed and sealed agreements yet",
  attention: "No agreements are held",
  expired: "No expired agreements",
  awaiting: "No agreements are awaiting confirmation",
  declined: "No declined agreements",
  voided: "No voided agreements",
};

const workflows = [
  {
    href: "/workspace/agreements?new=1",
    label: "Prepare an agreement",
    description: "Send a PDF for signature.",
    icon: FilePenLine,
  },
  {
    href: "/workspace/issue",
    label: "Issue a file",
    description: "Issue a document or image that recipients can verify without signing in.",
    icon: FileText,
  },
];

function AgreementInbox({
  heading,
  items,
  owner,
  refresh,
  refreshing,
}: {
  heading: string;
  items: TenantListItem[];
  owner: boolean;
  refresh: () => void;
  refreshing: boolean;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [limit, setLimit] = useState(5);
  const groups: Record<Filter, TenantListItem[]> = {
    all: items, draft: [], sent: [], sealed: [], expired: [],
    attention: [], awaiting: [], declined: [], voided: [],
  };
  for (const item of items) {
    groups[inboxStatusOf(item)].push(item);
  }
  const shown = groups[filter];
  const visibleFilters = filters.filter(({ id }) =>
    id === "all" || id === "draft" || id === "sent" || id === "sealed" ||
    groups[id].length > 0 || id === filter
  );
  function select(next: Filter) {
    setFilter(next);
    setLimit(5);
  }
  return (
    <>
      <div
        role="group"
        aria-label="Filter agreements by status"
        className={styles.metrics}
      >
        {visibleFilters.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            className={styles.metric}
            type="button"
            data-status={id}
            aria-pressed={filter === id}
            aria-controls="inbox-results"
            onClick={() => select(id)}
          >
            <span className={styles.metricLabel}>
              <Icon size={16} aria-hidden="true" />
              {label}
            </span>
            <span className={styles.metricNumber}>{groups[id].length}</span>
          </button>
        ))}
      </div>
      <section aria-labelledby="inbox-heading" className={styles.card}>
        <div className={styles.inboxHead}>
          <h2 id="inbox-heading">{heading}</h2>
          <button
            type="button"
            className={styles.refresh}
            disabled={refreshing}
            aria-busy={refreshing}
            aria-label="Refresh agreements"
            title="Refresh agreements"
            onClick={refresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
        <div
          id="inbox-results"
          aria-label={filters.find((tab) => tab.id === filter)?.label}
        >
          <span role="status" className="sr-only">
            {shown.length} {shown.length === 1 ? "agreement" : "agreements"} in
            this view
          </span>
          {shown.length > 0 ? (
            <ul className={styles.rows}>
              {shown.slice(0, limit).map((item) => {
                const status = statusOf(item, owner);
                const draft = inboxStatusOf(item) === "draft";
                const action = draft && owner ? "Open draft" : "View agreement";
                return (
                  <li key={item.id}>
                    <Link
                      href={`/workspace/agreements/${item.id}`}
                      className={styles.row}
                    >
                      <span className={styles.documentIcon} aria-hidden="true">
                        {draft ? (
                          <FilePenLine size={22} />
                        ) : (
                          <FileText size={22} />
                        )}
                      </span>
                      <span className={styles.rowBody}>
                        <strong>{item.title}</strong>
                        <span className={styles.date}>
                          {item.businessRef && `${item.businessRef} · `}Created{" "}
                          {formatDateTime(item.createdAt)}
                        </span>
                      </span>
                      <span className={styles.rowEnd}>
                        <span className={`pill pill-${status.tone}`}>
                          {status.label}
                        </span>
                        <span className={styles.rowAction}>
                          {action} <ChevronRight size={14} aria-hidden="true" />
                        </span>
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className={styles.empty}>
              <FolderOpen size={24} aria-hidden="true" />
              <div>
                <h3>{emptyMessages[filter]}</h3>
                {items.length === 0 && (
                  <p>
                    {owner
                      ? "Prepare your first agreement, or try the sample below to see what your guest receives."
                      : "Agreements appear here when the workspace owner saves a draft."}
                  </p>
                )}
                {filter !== "all" && (
                  <button
                    type="button"
                    onClick={() => select("all")}
                    className={styles.textLink}
                  >
                    Show all agreements{" "}
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
        {items.length === 100 && (
          <p className={styles.footnote}>
            Showing the 100 most recent workspace records.
          </p>
        )}
        <div className={styles.inboxFooter}>
          <Link href="/workspace/agreements" className={styles.textLink}>
            Prepare &amp; send <ArrowRight size={15} aria-hidden="true" />
          </Link>
          {shown.length > limit && (
            <button
              className={styles.textLink}
              type="button"
              onClick={() => setLimit(limit + 5)}
            >
              Show more
            </button>
          )}
        </div>
      </section>
    </>
  );
}

function SigningGuide({ expanded }: { expanded: boolean }) {
  return (
    <section aria-label="Signing guide and sample" className={styles.guide}>
      <details open={expanded || undefined}>
        <summary>
          <span className={styles.guideTitle}>
            <BookOpen size={19} aria-hidden="true" /> How signing works
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <ol className={styles.steps}>
          <li>
            <strong>Prepare the PDF</strong>
            <p>
              Upload a PDF or choose a template. Place the fields and set the
              signing order.
            </p>
          </li>
          <li>
            <strong>Invite the signers</strong>
            <p>
              Each guest gets an email when it’s their turn and confirms a code
              before signing.
            </p>
          </li>
          <li>
            <strong>Check the signed copy</strong>
            <p>
              Download the sealed PDF and holder receipt. Share both with
              the intended recipient so they can verify the agreement.
            </p>
          </li>
        </ol>
        <Link href="/quote/sample" className={styles.sampleLink}>
          <span>
            <strong>Try the sample quote</strong>
            <small>
              {sampleQuote.reference} <span aria-hidden="true">·</span>{" "}
              {sampleQuote.total} <span aria-hidden="true">·</span> Sign and
              compare copies
            </small>
          </span>
          <ArrowRight size={18} aria-hidden="true" />
        </Link>
      </details>
      <Link href="/workspace/proof-and-recovery" className={styles.guideLink}>
        <span className={styles.guideTitle}>
          <ShieldCheck size={19} aria-hidden="true" /> Proof and recovery
        </span>
        <ArrowRight size={16} aria-hidden="true" />
      </Link>
    </section>
  );
}

export function WorkspaceDashboard() {
  const owner = useIsWorkspaceOwner();
  const statementIssuer = useStatementIssuerAvailable();
  const { state, refresh } = useWorkspaceAgreements();
  const empty = state.status === "ready" && state.items.length === 0;
  return (
    <div className={styles.dashboard}>
      <header className={styles.pageHead}>
        <div>
          <h1>
            {statementIssuer ? "Workspace dashboard" : "Agreement inbox"}
          </h1>
          {empty && !statementIssuer && (
            <p>
              {owner
                ? "Start with your own PDF or try signing the sample quote."
                : "See what your workspace owner has prepared and try the sample quote."}
            </p>
          )}
        </div>
        {owner && !statementIssuer && (
          <Button asChild>
            <Link href="/workspace/agreements?new=1">
              <Plus aria-hidden="true" /> Prepare an agreement
            </Link>
          </Button>
        )}
      </header>
      {statementIssuer && (
        <nav
          aria-label="Workspace workflows"
          className="mb-5 grid gap-3 sm:grid-cols-2"
        >
          {workflows.map(({ href, label, description, icon: Icon }) => (
            <Link
              className="panel flex min-w-0 items-center gap-3 p-4 transition-colors hover:border-(--accent)"
              href={href}
              key={href}
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-(--accent-soft) text-(--accent-ink)">
                <Icon aria-hidden="true" className="size-5" />
              </span>
              <span>
                <span className="block font-bold">{label}</span>
                <span className="block text-sm text-(--secondary)">
                  {description}
                </span>
              </span>
              <ArrowRight
                aria-hidden="true"
                className="ml-auto size-4 shrink-0 text-(--accent-ink)"
              />
            </Link>
          ))}
        </nav>
      )}
      <div className={styles.workspaceGrid}>
        <div className={styles.mainColumn}>
          {state.status === "loading" ? (
            <div
              aria-busy="true"
              aria-label="Loading agreement activity"
              className={styles.loading}
            >
              <PanelSkeleton rows={4} />
            </div>
          ) : state.status === "error" ? (
            <LoadError message={state.message} onRetry={refresh} />
          ) : (
            <AgreementInbox
              heading={
                statementIssuer ? "Agreement inbox" : "Recent agreements"
              }
              items={state.items}
              owner={owner}
              refresh={refresh}
              refreshing={state.refreshing}
            />
          )}
          <SigningGuide key={empty ? "first" : "returning"} expanded={empty} />
        </div>
        <aside
          className={styles.sidebar}
          aria-label="Workspace information and tools"
        >
          {owner && <WorkspaceSnapshot />}
          <nav aria-label="Workspace tools" className={styles.tools}>
            <h2>Workspace tools</h2>
            <Link href="/workspace/agreements/library">
              <Layers aria-hidden="true" />
              <span>
                Agreement library<small>Pre-built agreements and saved templates</small>
              </span>
              <ChevronRight aria-hidden="true" />
            </Link>
            <Link href="/workspace/contracts">
              <Files aria-hidden="true" />
              <span>
                Signed agreements<small>Verify PDFs and track obligations and renewals</small>
              </span>
              <ChevronRight aria-hidden="true" />
            </Link>
            {owner && (
              <Link href="/workspace/team">
                <Users aria-hidden="true" />
                <span>
                  Manage team<small>Members and invitations</small>
                </span>
                <ChevronRight aria-hidden="true" />
              </Link>
            )}
          </nav>
        </aside>
      </div>
    </div>
  );
}
