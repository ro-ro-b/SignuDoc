import {
  ArrowUpRight,
  ChevronDown,
  CircleAlert,
  Download,
  Files,
  FileText,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { dualLabel } from "@/components/layout/dual-wordmark";
import { PostQuantumSigningNote } from "@/components/products/post-quantum-signing-note";
import { postQuantumSigningCopy } from "@/components/products/product-content";
import { RetainedPdfArchive } from "@/components/workspace/retained-pdf-archive";
import { Button } from "@/components/ui/button";
import dashboardStyles from "@/components/workspace/workspace-dashboard.module.css";
import { formatDateTime } from "@/components/workspace/workspace-ui";
import { DOCUMENT_DASHBOARD_LIMIT } from "@/lib/demo-statement/policy";

import { createHistoryStatusQueue } from "./document-history-status";
import {
  documentLifecycle,
  documentTypeLabel,
  matchesDocumentSearch,
  matchesIssuanceFilter,
  type IssuanceFilter,
} from "./document-history-view";
import {
  documentVerificationPath,
  supportedIssuanceFiles,
  type DocumentIssue,
  type IssuedDocument,
  type PendingDocument,
} from "./document-input";
import { WorkspaceFileUses } from "@/components/document-use/file-uses";
import { DocumentStatusActions } from "./document-status-actions";
import type { DocumentStatus } from "./document-status";
import { IssuedDocumentBackup } from "./issued-document-backup";
import { VerificationLinkButton } from "./verification-link-button";

const issuedPreviewCount = 5;
const historyAction =
  "min-h-11 min-w-0 gap-1 whitespace-normal rounded-lg px-1.5 text-center text-xs leading-tight @md:px-3 @md:text-sm";
const historyDisclosureAction = `${historyAction} aria-expanded:bg-(--accent-soft) aria-expanded:text-(--accent-ink)`;

function latestTimestamp(document: DocumentIssue) {
  return document.issuedAt ?? document.createdAt;
}

function newestFirst(a: DocumentIssue, b: DocumentIssue) {
  const aTimestamp = latestTimestamp(a);
  const bTimestamp = latestTimestamp(b);
  return (
    (bTimestamp ? Date.parse(bTimestamp) : 0) -
    (aTimestamp ? Date.parse(aTimestamp) : 0)
  );
}

const statusBadge = {
  pending: ["Pending", "pill-warning"],
  untracked: ["Issued", "pill-success"],
  current: ["Current", "pill-success"],
  replaced: ["Replaced", "pill-accent"],
  withdrawn: ["Withdrawn", "pill-danger"],
  unconfirmed: ["Status unconfirmed", "pill-warning"],
  unchecked: ["Status unchecked", "pill-neutral"],
};

const issuanceFilters = [
  { id: "all", label: "All documents", icon: Files },
  { id: "issued", label: "Issued", icon: ShieldCheck },
  { id: "pending", label: "Pending issuance", icon: CircleAlert },
] as const;

function ExplorerReference({
  label,
  resource,
  id,
  mainnet,
}: {
  label: string;
  resource: "objects" | "actions" | "templates";
  id: string;
  mainnet: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-(--secondary)">{dualLabel(label)}</dt>
      <dd>
        <a
          href={`https://explorer.dual.network/${resource}/${encodeURIComponent(id)}?platform=${mainnet ? "production" : "sandbox"}`}
          className="inline-flex max-w-full items-center gap-1 font-mono text-(--accent-ink) underline decoration-current/40 underline-offset-2 hover:decoration-current"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span className="sr-only">{label} in Dual Explorer, </span>
          <span className="break-all">{id}</span>
          <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </dd>
    </div>
  );
}

function DocumentEvidence({ document, mainnet }: { document: DocumentIssue; mainnet: boolean }) {
  const references =
    document.status === "issued" ? document.dualReferences : null;

  return (
    <details className="group/evidence">
      <summary className="flex min-h-11 w-fit cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 text-sm font-semibold text-(--secondary) hover:bg-(--surface) hover:text-(--fg) focus-visible:outline-2 focus-visible:outline-(--accent) @md:absolute @md:top-3 @md:right-4 [&::-webkit-details-marker]:hidden">
        {document.reference ? "Verification details" : "Request details"}
        <span className="sr-only">
          {" "}
          for {document.reference ?? document.requestId}
        </span>
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 group-open/evidence:rotate-180"
        />
      </summary>
      <div className="well mt-1 space-y-3 rounded-lg p-3 text-xs leading-5 @md:mt-3 @md:p-4">
        <dl className="space-y-2">
          {document.privateTitle && (
            <div>
              <dt className="font-medium text-(--secondary)">Private title</dt>
              <dd className="[overflow-wrap:anywhere]">
                {document.privateTitle}
              </dd>
            </div>
          )}
          <div>
            <dt className="font-medium text-(--secondary)">
              {document.reference ? "Verification reference" : "Request ID"}
            </dt>
            <dd className="break-all font-mono">
              {document.reference ?? document.requestId}
            </dd>
          </div>
          {document.status === "issued" && document.fileSha256 && (
            <div>
              <dt className="font-medium text-(--secondary)">
                File fingerprint
              </dt>
              <dd className="break-all font-mono">{document.fileSha256}</dd>
            </div>
          )}
        </dl>
        {references && (
          <dl className="grid gap-x-4 gap-y-2 border-t border-(--border) pt-3 @md:grid-cols-2">
            <ExplorerReference
              label="Dual object ID"
              resource="objects"
              id={references.objectId}
              mainnet={mainnet}
            />
            <ExplorerReference
              label="Issuance action ID"
              resource="actions"
              id={references.actionId}
              mainnet={mainnet}
            />
            <ExplorerReference
              label="Dual template ID"
              resource="templates"
              id={references.templateId}
              mainnet={mainnet}
            />
            <div className="min-w-0">
              <dt className="text-(--secondary)">Receipt fingerprint</dt>
              <dd className="break-all font-mono">
                {references.receiptFingerprint}
              </dd>
            </div>
          </dl>
        )}
      </div>
    </details>
  );
}

function DocumentHistoryRow({
  document,
  mainnet,
  workspaceId,
  readback,
  dashboard,
  checkWhenVisible,
  isManaged,
  issuedDocuments,
  activeRequestId,
  archiveAvailable,
  actionsDisabled,
  enqueueStatusCheck,
  onStatusRead,
  onManage,
  onResume,
  onIssueReplacement,
}: {
  document: DocumentIssue;
  mainnet: boolean;
  workspaceId: string;
  readback?: DocumentStatus | null;
  dashboard: boolean;
  checkWhenVisible: boolean;
  isManaged: boolean;
  issuedDocuments: readonly IssuedDocument[];
  activeRequestId?: string;
  archiveAvailable: boolean;
  actionsDisabled: boolean;
  enqueueStatusCheck: ReturnType<typeof createHistoryStatusQueue>;
  onStatusRead: (reference: string, status: DocumentStatus | null) => void;
  onManage: (reference: string | null) => void;
  onResume: (document: PendingDocument) => void;
  onIssueReplacement: () => void;
}) {
  const summary = useRef<HTMLDivElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const statusPanelId = useId();
  const issued = document.status === "issued";
  const tracked = issued && document.statusAvailable !== false;
  const canBackUp =
    issued &&
    document.issuerHeld &&
    archiveAvailable &&
    document.requestId !== activeRequestId;
  const reference = document.reference;
  const pendingAction =
    document.status === "pending" && document.requestId !== activeRequestId;
  const timestamp = latestTimestamp(document);
  const typeLabel = documentTypeLabel(document);
  const [badge, tone] = statusBadge[documentLifecycle(document, readback)];

  useEffect(() => {
    const element = summary.current;
    if (
      !checkWhenVisible ||
      !tracked ||
      !reference ||
      readback !== undefined ||
      isManaged ||
      !element ||
      typeof IntersectionObserver === "undefined"
    )
      return;

    const controller = new AbortController();
    let removeQueuedCheck: (() => boolean) | undefined;
    const observer = new IntersectionObserver((entries) => {
      if (controller.signal.aborted) return;
      if (!entries.at(-1)?.isIntersecting) {
        if (removeQueuedCheck?.()) removeQueuedCheck = undefined;
        return;
      }
      if (removeQueuedCheck) return;
      removeQueuedCheck = enqueueStatusCheck({
        reference,
        signal: controller.signal,
        report: (status) => onStatusRead(reference, status),
      });
    });
    observer.observe(element);
    return () => {
      controller.abort();
      observer.disconnect();
    };
  }, [
    checkWhenVisible,
    enqueueStatusCheck,
    isManaged,
    onStatusRead,
    readback,
    reference,
    tracked,
  ]);

  function closeStatus() {
    onManage(null);
    manageButton.current?.focus();
  }

  function renderIssuedActions(backupAction?: ReactNode, backupOpen = false) {
    if (!issued) return null;

    const manageStatus = !mainnet && (
      <Button
        ref={manageButton}
        aria-controls={isManaged ? statusPanelId : undefined}
        aria-expanded={isManaged}
        aria-label={`Manage status for ${document.reference}`}
        className={historyDisclosureAction}
        onClick={() => {
          if (isManaged) closeStatus();
          else onManage(document.reference);
        }}
        size="sm"
        type="button"
        variant="ghost"
      >
        Manage status
        <ChevronDown
          aria-hidden="true"
          className={`hidden size-4 @md:block ${isManaged ? "rotate-180" : ""}`}
        />
      </Button>
    );

    return (
      <div
        className={`grid items-stretch gap-1.5 border-t border-(--border) bg-(--surface) p-2 @md:flex @md:flex-wrap @md:items-center @md:gap-2 @md:px-4 ${dashboard || (backupAction && document.downloadUrl) ? "grid-cols-2" : "grid-cols-3"} ${backupOpen ? "" : "rounded-b-xl"}`}
      >
        {document.downloadUrl && (
          <Button asChild size="sm" variant="outline" className={historyAction}>
            <a
              href={document.downloadUrl}
              download
              aria-label={`Download PDF for ${document.reference}`}
            >
              <Download
                aria-hidden="true"
                className="hidden size-4 @md:block"
              />
              Download PDF
            </a>
          </Button>
        )}
        {dashboard && (
          <Button asChild size="sm" variant="outline" className={historyAction}>
            <a
              href={documentVerificationPath(document.reference, mainnet ? "mainnet" : "sandbox")}
              aria-label={`Open verification for ${document.reference} (opens in a new tab)`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open verification
              <ArrowUpRight
                aria-hidden="true"
                className="hidden size-4 @md:block"
              />
            </a>
          </Button>
        )}
        <VerificationLinkButton
          reference={document.reference}
          mainnet={mainnet}
          size="sm"
          className={historyAction}
          compact
        />
        {dashboard && (
          <Button asChild size="sm" variant="ghost" className={historyAction}>
            <a
              href={`/api/verify/statement/${document.reference}${mainnet ? "?network=mainnet" : ""}`}
              download={`${document.reference}-signed-receipt.json`}
              aria-label={`Download signed receipt for ${document.reference}`}
            >
              Download receipt
            </a>
          </Button>
        )}
        {backupAction ? (
          <div className="col-span-2 grid min-w-0 grid-cols-2 gap-1.5 @md:flex @md:gap-2">
            {manageStatus}
            {backupAction}
          </div>
        ) : (
          manageStatus
        )}
      </div>
    );
  }

  return (
    <li className="rounded-xl border border-(--border) bg-(--paper)">
      <div className="relative space-y-2.5 px-3 pt-3 pb-2 @md:px-4">
        <div ref={summary} className="flex min-w-0 items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-(--surface) text-(--secondary)">
            <FileText aria-hidden="true" className="size-4" />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="space-y-1 @md:min-h-11 @md:pr-44">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <h3 className="min-w-0 text-sm leading-snug font-bold [overflow-wrap:anywhere] @md:text-base">
                  {dashboard && document.privateTitle ? (
                    document.privateTitle
                  ) : reference ? (
                    <>
                      <span className="sr-only">Verification reference </span>
                      <span className="font-mono">{reference}</span>
                    </>
                  ) : (
                    typeLabel
                  )}
                </h3>
                <span className={`pill ${tone}`}>{badge}</span>
              </div>
              <p className="text-xs leading-5 text-(--secondary)">
                {(reference || (dashboard && document.privateTitle)) && (
                  <>
                    {typeLabel}
                    <span aria-hidden="true"> · </span>
                  </>
                )}
                {dashboard && document.privateTitle && reference && (
                  <>
                    <span className="font-mono [overflow-wrap:anywhere]">
                      {reference}
                    </span>
                    <span aria-hidden="true"> · </span>
                  </>
                )}
                {timestamp ? (
                  <time dateTime={timestamp}>
                    {document.issuedAt ? "Issued" : "Requested"}{" "}
                    {formatDateTime(Date.parse(timestamp))}
                  </time>
                ) : (
                  <span>Date unavailable</span>
                )}
                {issued && document.issuerHeld && (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span>Original kept by issuer</span>
                  </>
                )}
              </p>
            </div>
            {issued && document.postQuantumReceipt && (
              <p className="text-xs leading-5">
                <span className="font-semibold">
                  Post-quantum receipt signatures
                </span>
                {" · "}ML-DSA-65 and ECDSA P-256
              </p>
            )}
          </div>
        </div>
        <DocumentEvidence document={document} mainnet={mainnet} />
        {issued &&
          (document.fileSha256 ? (
            <WorkspaceFileUses sha256={document.fileSha256} />
          ) : (
            <WorkspaceFileUses issuedReference={document.reference} />
          ))}
        {issued && isManaged && !mainnet && (
          <DocumentStatusActions
            workspaceId={workspaceId}
            source={document}
            issuedDocuments={issuedDocuments}
            canStartIssuance={!actionsDisabled}
            onStartIssuance={onIssueReplacement}
            onStatusRead={onStatusRead}
            onClose={closeStatus}
            panelId={statusPanelId}
          />
        )}
      </div>
      {issued && !mainnet && (
        <div className="px-3 @md:px-4">
          <RetainedPdfArchive
            endpoint={`/api/workspace/documents/${encodeURIComponent(document.reference)}/archive`}
            filename={
              document.issuerHeld
                ? document.reference
                : document.reference + ".pdf"
            }
            issuedFileAccept={
              document.issuerHeld ? supportedIssuanceFiles : undefined
            }
          />
        </div>
      )}
      {canBackUp ? (
        <IssuedDocumentBackup
          reference={document.reference}
          fileSha256={document.fileSha256}
          available={archiveAvailable}
          historyDisclosure={{
            actionClassName: historyDisclosureAction,
            renderActions: renderIssuedActions,
          }}
        />
      ) : issued ? (
        renderIssuedActions()
      ) : pendingAction ? (
        <div className="rounded-b-xl border-t border-(--border) bg-(--surface) p-2 @md:px-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={actionsDisabled}
            onClick={() => onResume(document)}
            aria-label={`Resume issuance for ${document.reference ?? document.requestId}`}
            className="min-h-11"
          >
            Resume issuance
          </Button>
        </div>
      ) : null}
    </li>
  );
}

export function RecentDocuments({
  workspaceId,
  mainnet = false,
  documents,
  state,
  dashboard = false,
  refreshing = false,
  activeRequestId,
  archiveAvailable,
  actionsDisabled,
  onReload,
  onResume,
  onIssueReplacement,
}: {
  workspaceId: string;
  mainnet?: boolean;
  documents: readonly DocumentIssue[];
  state: "loading" | "unavailable" | "ready";
  dashboard?: boolean;
  refreshing?: boolean;
  activeRequestId?: string;
  archiveAvailable: boolean;
  actionsDisabled: boolean;
  onReload: () => void;
  onResume: (document: PendingDocument) => void;
  onIssueReplacement: () => void;
}) {
  const resultsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(issuedPreviewCount);
  const [search, setSearch] = useState("");
  const [issuanceFilter, setIssuanceFilter] = useState<IssuanceFilter>("all");
  const [manageReference, setManageReference] = useState<string | null>(null);
  const [readbacks, setReadbacks] = useState<
    Record<string, DocumentStatus | null>
  >({});
  const [enqueueStatusCheck] = useState(() => createHistoryStatusQueue());
  const recordStatus = useCallback(
    (reference: string, status: DocumentStatus | null) => {
      setReadbacks((previous) => ({ ...previous, [reference]: status }));
    },
    [],
  );
  const query = search.trim().toLowerCase();
  const pending = documents
    .filter((document) => document.status === "pending")
    .sort(newestFirst);
  const issuedDocuments = documents
    .filter((document) => document.status === "issued")
    .sort(newestFirst);
  const matchingPending = pending.filter((document) =>
    matchesDocumentSearch(document, query),
  );
  const matchingIssued = issuedDocuments.filter((document) =>
    matchesDocumentSearch(document, query),
  );
  const matchingDocuments = [...matchingPending, ...matchingIssued].filter(
    (document) => matchesIssuanceFilter(document, issuanceFilter),
  );
  const visible = dashboard
    ? matchingDocuments.slice(0, limit)
    : [
        ...matchingPending,
        ...(expanded || query
          ? matchingIssued
          : matchingIssued.slice(0, issuedPreviewCount)),
      ];
  const moreCount = issuedDocuments.length - issuedPreviewCount;
  const counts = {
    all: documents.length,
    pending: pending.length,
    issued: issuedDocuments.length,
  };

  function resetResults() {
    setManageReference(null);
    setLimit(issuedPreviewCount);
  }

  function selectIssuance(next: IssuanceFilter) {
    setIssuanceFilter(next);
    resetResults();
  }

  return (
    <>
      {dashboard && state === "ready" && (
        <div
          role="group"
          aria-label="Filter documents by issuance"
          className={dashboardStyles.metrics}
        >
          {issuanceFilters.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={dashboardStyles.metric}
              data-status={
                id === "issued"
                  ? "sealed"
                  : id === "pending"
                    ? "attention"
                    : undefined
              }
              aria-pressed={issuanceFilter === id}
              aria-controls={resultsId}
              onClick={() => selectIssuance(id)}
            >
              <span className={dashboardStyles.metricLabel}>
                <Icon size={16} aria-hidden="true" />
                {label}
              </span>
              <span className={dashboardStyles.metricNumber}>{counts[id]}</span>
            </button>
          ))}
        </div>
      )}

      <section
        className="panel @container space-y-4 p-3 sm:p-5"
        aria-labelledby="document-history"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="document-history" className="scroll-mt-40 text-lg font-bold">
            Recent documents
          </h2>
          {dashboard && state === "ready" && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={refreshing}
              aria-busy={refreshing}
              onClick={() => {
                setReadbacks({});
                onReload();
              }}
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              {refreshing ? "Refreshing…" : "Refresh documents"}
            </Button>
          )}
          {!dashboard && (documents.length > 0 || search) && renderSearch()}
        </div>

        {dashboard && (
          <>
            <PostQuantumSigningNote
              copy={postQuantumSigningCopy("issuance", mainnet)}
            />
            <p className="text-sm text-(--secondary)">
              Search up to {DOCUMENT_DASHBOARD_LIMIT} recent workspace records
              and pending requests saved in this browser.
            </p>
            {state === "ready" &&
              (documents.length > 0 || search) &&
              renderSearch()}
          </>
        )}

        {state === "loading" && (
          <p role="status" className="text-sm text-(--secondary)">
            Loading documents…
          </p>
        )}
        {state === "unavailable" && (
          <div className="well flex flex-wrap items-center justify-between gap-3 p-4">
            <p role="status" className="text-sm text-(--secondary)">
              Document history is temporarily unavailable.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onReload}
            >
              Reload history
            </Button>
          </div>
        )}

        <div id={resultsId} className="space-y-2.5">
          {dashboard && state === "ready" && (
            <span role="status" className="sr-only">
              {matchingDocuments.length}{" "}
              {matchingDocuments.length === 1 ? "record" : "records"} in this
              view
            </span>
          )}
          {state === "ready" &&
            visible.length === 0 &&
            (documents.length > 0 ? (
              <div className="well flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
                <p role="status" className="text-(--secondary)">
                  {query
                    ? "No recent documents match your search."
                    : "No recent documents match this filter."}
                </p>
                {dashboard && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setSearch("");
                      selectIssuance("all");
                    }}
                  >
                    Show all documents
                  </Button>
                )}
              </div>
            ) : (
              <div className="well space-y-0.5 p-4 text-sm" role="status">
                <p className="font-semibold">No documents yet</p>
                <p className="text-(--secondary)">
                  Issued documents and pending requests will appear here.
                </p>
              </div>
            ))}

          {visible.length > 0 && (
            <ul className="space-y-2.5">
              {visible.map((document) => (
                <DocumentHistoryRow
                  key={document.requestId}
                  document={document}
                  workspaceId={workspaceId}
                  mainnet={mainnet}
                  readback={
                    document.reference
                      ? readbacks[document.reference]
                      : undefined
                  }
                  dashboard={dashboard}
                  checkWhenVisible={!refreshing}
                  isManaged={document.reference === manageReference}
                  issuedDocuments={issuedDocuments}
                  activeRequestId={activeRequestId}
                  archiveAvailable={archiveAvailable}
                  actionsDisabled={actionsDisabled}
                  onManage={setManageReference}
                  onResume={onResume}
                  onIssueReplacement={onIssueReplacement}
                  enqueueStatusCheck={enqueueStatusCheck}
                  onStatusRead={recordStatus}
                />
              ))}
            </ul>
          )}
        </div>

        {dashboard && matchingDocuments.length > limit && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-controls={resultsId}
            onClick={() => setLimit((current) => current + issuedPreviewCount)}
          >
            Show more documents{" "}
            <ChevronDown aria-hidden="true" className="size-4" />
          </Button>
        )}
        {!dashboard && moreCount > 0 && !query && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            aria-controls={resultsId}
            onClick={() => {
              if (expanded) setManageReference(null);
              setExpanded(!expanded);
            }}
          >
            {expanded
              ? "Show fewer documents"
              : `Show ${moreCount} more ${moreCount === 1 ? "document" : "documents"}`}
            <ChevronDown
              aria-hidden="true"
              className={expanded ? "size-4 rotate-180" : "size-4"}
            />
          </Button>
        )}
      </section>
    </>
  );

  function renderSearch() {
    return (
      <label
        className={`relative block w-full ${dashboard ? "min-w-0" : "@xl:max-w-[19rem]"}`}
      >
        <span className="sr-only">Search recent documents</span>
        <Search
          aria-hidden="true"
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-(--secondary)"
        />
        <input
          className="field-input w-full pl-9"
          onChange={(event) => {
            setSearch(event.currentTarget.value);
            resetResults();
          }}
          placeholder="Search by title, type or reference"
          type="search"
          value={search}
        />
      </label>
    );
  }
}
