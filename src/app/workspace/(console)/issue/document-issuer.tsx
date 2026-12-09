"use client";

import { ArrowUpRight, FileText, Upload } from "lucide-react";
import {
  type FormEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import { DOCUMENT_TYPES, type DocumentType } from "@/lib/demo-statement/policy";
import type { workspaceDocumentIssuer } from "@/lib/demo-statement/workspace";

import {
  automaticDocumentRecheck,
  documentLabels,
  documentVerificationPath,
  isDocumentType,
  mergeDocumentHistory,
  normalizePrivateTitle,
  prepareIssuerHeldFile,
  preparePdf,
  privateTitleMaxLength,
  snapshotIssuanceFile,
  submitDocument,
  supportedIssuanceFiles,
  type DocumentIssue,
  type PendingDocument,
} from "./document-input";
import {
  DocumentIssueActions,
  type DocumentIssueActivity,
} from "./document-issue-actions";
import {
  DocumentFeeReviewDialog,
  reviewMainnetDocumentFees,
  type DocumentFeeReview,
} from "./document-fee-review";
import { DocumentPreview } from "./document-preview";
import { getPurposeReview } from "./document-purpose";
import { IssuedDocumentBackup } from "./issued-document-backup";
import { RecentDocuments } from "./recent-documents";
import {
  clearStored,
  keepIssuanceRequestOnRefresh,
  pendingDocumentPrefix,
  saveStored,
  useDocumentHistory,
  useDocumentResume,
  usePendingDocuments,
} from "./use-document-history";

const issuancePurposes = DOCUMENT_TYPES.filter((type) =>
  getPurposeReview(type),
);
const otherDocumentTypes = DOCUMENT_TYPES.filter(
  (type) => !getPurposeReview(type),
);

export function DocumentIssuer({
  workspaceId,
  authority,
  mainnet = false,
  archiveAvailable,
  dashboardAction,
  postQuantumCopy,
}: {
  postQuantumCopy?: string;
  workspaceId: string;
  mainnet?: boolean;
  archiveAvailable: boolean;
  dashboardAction?: "new" | "resume";
  authority: NonNullable<ReturnType<typeof workspaceDocumentIssuer>>;
}) {
  const storagePrefix = pendingDocumentPrefix(workspaceId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const snapshot = usePendingDocuments(storagePrefix);
  const dashboardResumeId = useDocumentResume(
    workspaceId,
    dashboardAction === "resume",
  );
  const [selection, setSelection] = useState<{ file: File; id: number } | null>(
    null,
  );
  const [preparingFile, setPreparingFile] = useState(false);
  const [previewReady, setPreviewReady] = useState(false);
  const [reviewedSource, setReviewedSource] = useState(false);
  const [privateTitle, setPrivateTitle] = useState("");
  const [submittedSource, setSubmittedSource] = useState<{
    requestId: string;
    recovering: boolean;
  } | null>(null);
  const fileSelectionId = useRef(0);
  const file = selection?.file;
  const [documentType, setDocumentType] = useState<DocumentType>("other");
  const [lastSubmission, setLastSubmission] = useState<DocumentIssue | null>(
    null,
  );
  const [resumedRequestId, setResumedRequestId] = useState("");
  const [needsFile, setNeedsFile] = useState("");
  const [rechecks, setRechecks] = useState<Record<string, number>>({});
  const [activity, setActivity] = useState<DocumentIssueActivity>(null);
  const [feeReview, setFeeReview] = useState<{
    review: DocumentFeeReview;
    request: PendingDocument & { fileSha256: string };
    file: File;
    recovering: boolean;
  } | null>(null);
  const [error, setError] = useState("");
  const { history, reloadHistory } = useDocumentHistory(
    workspaceId,
    dashboardAction === "resume" ? "dashboard" : "recent",
  );
  const inFlight = useRef<AbortController | null>(null);
  const issuerHeading = useRef<HTMLHeadingElement>(null);
  const stored = snapshot ? (JSON.parse(snapshot) as PendingDocument[]) : [];
  const documents = mergeDocumentHistory(
    lastSubmission ? [...stored, lastSubmission] : stored,
    history.state === "ready" ? history.documents : [],
  );
  const activeId =
    selectedId ?? (dashboardAction ? dashboardResumeId : stored[0]?.requestId);
  const showing = documents.find((item) => item.requestId === activeId);
  const waitingForRequest =
    dashboardAction === "resume" && selectedId === null && !showing;
  const issued = showing?.status === "issued" ? showing : null;
  const pending = showing?.status === "pending" ? showing : null;
  const recovering = pending !== null && pending.requestId === needsFile;
  const sourceForRequest =
    submittedSource?.requestId === activeId ? submittedSource : null;
  const showSource = !showing || recovering || !!sourceForRequest;
  const originalSource = sourceForRequest?.recovering ?? recovering;
  const legacyPdfOnly = originalSource && showing?.issuerHeld !== true;
  const purposeReview = getPurposeReview(showing?.documentType ?? documentType);
  const busy = activity !== null || feeReview !== null;
  const sourceLocked = busy || (!!showing && !recovering);
  const readyToSubmit =
    snapshot !== null && !!file && previewReady && reviewedSource;
  const workspaceIssuer = authority.kind === "sandbox-workspace";
  const demo = workspaceIssuer || authority.kind === "demo";
  const retryDelay = automaticDocumentRecheck(
    pending,
    pending ? (rechecks[pending.requestId] ?? 0) : 0,
  );
  const checkAgainAutomatically =
    !busy &&
    !error &&
    !recovering &&
    (dashboardAction !== "resume" || selectedId !== null) &&
    retryDelay !== undefined;

  useEffect(() => {
    const cancel = () => inFlight.current?.abort();
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, []);

  useEffect(() => {
    if (dashboardResumeId && !waitingForRequest) issuerHeading.current?.focus();
  }, [dashboardResumeId, waitingForRequest]);

  function resetFile() {
    fileSelectionId.current++;
    setSelection(null);
    setPreparingFile(false);
    setPreviewReady(false);
    setReviewedSource(false);
  }

  async function chooseFile(chosen: File) {
    resetFile();
    setError("");
    const id = fileSelectionId.current;
    setPreparingFile(true);
    try {
      // Snapshot once so the preview renders the same bytes issuance will use.
      const file = await snapshotIssuanceFile(chosen, legacyPdfOnly);
      if (id === fileSelectionId.current) setSelection({ file, id });
    } catch (failure) {
      if (id === fileSelectionId.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "SignuDoc couldn’t read this file.",
        );
    } finally {
      if (id === fileSelectionId.current) setPreparingFile(false);
    }
  }

  async function run(
    pending: PendingDocument,
    action: File | "auto-check" | "manual-check",
    mainnetReviewSha256?: string,
  ) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    const check = typeof action === "string";
    setActivity(check ? action : "issuing");
    let attempted = false;
    try {
      let payload: string | { fileSha256: string } | undefined;
      if (!check) {
        const source: { fileSha256: string; pdfBase64?: string } =
          pending.issuerHeld
            ? await prepareIssuerHeldFile(action)
            : await preparePdf(action);
        if (pending.fileSha256 && source.fileSha256 !== pending.fileSha256) {
          setError(
            "Choose the exact original file you first selected for this request.",
          );
          return;
        }
        pending = { ...pending, fileSha256: source.fileSha256 };
        payload = source.pdfBase64 ?? { fileSha256: source.fileSha256 };
      }
      controller.signal.throwIfAborted();
      try {
        saveStored(storagePrefix, pending);
      } catch {
        // An existing server reservation can be recovered from recent documents.
        if (!pending.reference) {
          setError(
            "Allow browser storage to save and recover this issuance request.",
          );
          return;
        }
      }
      // Refreshes and session recovery reopen the same request even if
      // the result of this call never makes it back to the browser.
      keepIssuanceRequestOnRefresh(workspaceId, pending.requestId);
      setSelectedId(pending.requestId);
      attempted = true;
      const outcome = await submitDocument(pending, controller.signal, payload, fetch, mainnetReviewSha256);
      controller.signal.throwIfAborted();

      if (outcome.state === "ready") {
        const { issue } = outcome;
        const previousId =
          issue.requestId === pending.requestId ? undefined : pending.requestId;
        setError("");
        setNeedsFile("");
        setLastSubmission(issue);
        if (previousId) {
          keepIssuanceRequestOnRefresh(workspaceId, issue.requestId);
          setSelectedId(issue.requestId);
          setResumedRequestId(issue.requestId);
          setDocumentType(issue.documentType);
          setPrivateTitle(issue.privateTitle ?? "");
          setSubmittedSource((source) =>
            source?.requestId === previousId
              ? { ...source, requestId: issue.requestId }
              : source,
          );
        }
        if (issue.status === "issued") {
          clearStored(storagePrefix, pending.requestId, issue.requestId);
        } else {
          try {
            saveStored(
              storagePrefix,
              { ...issue, fileSha256: pending.fileSha256 },
              previousId,
            );
          } catch {
            // The acknowledged reservation is also available from the server.
          }
        }
      } else if (outcome.state === "missing") {
        if (!pending.reference && pending.fileSha256) {
          setError("");
          setNeedsFile(pending.requestId);
        } else {
          setError(
            "SignuDoc couldn’t find this request. Review Recent documents before trying again.",
          );
        }
      } else if (outcome.state === "input-rejected") {
        if (!pending.reference) {
          clearStored(storagePrefix, pending.requestId);
          window.history.replaceState(null, "", "/workspace/issue?new=1");
          setSelectedId("");
          setNeedsFile("");
        }
        setError(
          pending.issuerHeld
            ? "SignuDoc couldn’t accept this issuance request. Review the file and try again."
            : "Choose an unsigned, unencrypted PDF without an existing verification reference, up to 2 MiB.",
        );
      } else if (outcome.state === "duplicate-document" || outcome.state === "review-required") {
        if (outcome.state === "review-required") setNeedsFile(pending.requestId);
        setError(outcome.message);
      } else if (outcome.state === "session-required") {
        setError(
          "Sign back in to your workspace, then check this request again.",
        );
      } else {
        setError(
          "Your current workspace access does not allow this issuance. The request remains in Recent documents.",
        );
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(
          attempted
            ? "SignuDoc couldn’t confirm issuance. Check the same request again."
            : failure instanceof Error
              ? failure.message
              : "SignuDoc couldn’t read this file.",
        );
      }
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setActivity(null);
        if (attempted && !controller.signal.aborted) {
          reloadHistory();
        }
      }
    }
  }

  const recheck = useEffectEvent((requestId: string) => {
    if (
      !checkAgainAutomatically ||
      pending?.requestId !== requestId ||
      inFlight.current ||
      document.visibilityState === "hidden"
    )
      return;
    setRechecks((attempts) => ({
      ...attempts,
      [requestId]: (attempts[requestId] ?? 0) + 1,
    }));
    void run(pending, "auto-check");
  });

  useEffect(() => {
    if (!checkAgainAutomatically || !activeId || retryDelay === undefined)
      return;
    const requestId = activeId;
    let timer: number | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (document.visibilityState !== "hidden") {
        timer = window.setTimeout(() => recheck(requestId), retryDelay);
      }
    }
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [activeId, checkAgainAutomatically, retryDelay]);

  async function prepareFeeReview(request: PendingDocument, file: File) {
    const controller = new AbortController();
    inFlight.current = controller;
    setActivity("reviewing-fees");
    setError("");
    try {
      const { fileSha256 } = await prepareIssuerHeldFile(file);
      if (request.fileSha256 && request.fileSha256 !== fileSha256) {
        throw new Error("Choose the exact original file for this request.");
      }
      const exactRequest = { ...request, fileSha256 };
      const review = await reviewMainnetDocumentFees(exactRequest, controller.signal);
      controller.signal.throwIfAborted();
      setFeeReview({ review, request: exactRequest, file, recovering });
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "SignuDoc couldn’t review Mainnet fees.");
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setActivity(null);
      }
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      inFlight.current || feeReview ||
      !file ||
      !readyToSubmit ||
      issued ||
      (pending && !recovering)
    )
      return;
    const normalizedTitle = normalizePrivateTitle(privateTitle);
    const request: PendingDocument = pending ?? {
      documentType,
      requestId: crypto.randomUUID(),
      issuerHeld: true,
      ...(normalizedTitle && { privateTitle: normalizedTitle }),
      status: "pending",
    };
    if (mainnet) {
      void prepareFeeReview(request, file);
      return;
    }
    if (submittedSource?.requestId !== request.requestId) {
      setSubmittedSource({ requestId: request.requestId, recovering });
    }
    (event.nativeEvent as SubmitEvent).submitter?.focus({
      preventScroll: true,
    });
    void run(request, file);
  }

  function startAnother() {
    if (inFlight.current) return;
    setFeeReview(null);
    if (issued) clearStored(storagePrefix, issued.requestId);
    window.history.replaceState(null, "", "/workspace/issue?new=1");
    setSelectedId("");
    setSubmittedSource(null);
    resetFile();
    setDocumentType("other");
    setPrivateTitle("");
    setError("");
    issuerHeading.current?.focus();
  }

  function issueReplacement() {
    if (issued || pending) startAnother();
    else issuerHeading.current?.focus();
  }

  function resumeDocument(document: PendingDocument) {
    if (inFlight.current) return;
    resetFile();
    setSubmittedSource(null);
    setSelectedId(document.requestId);
    setError("");
    issuerHeading.current?.focus();
    if (needsFile !== document.requestId) void run(document, "manual-check");
  }

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-extrabold tracking-tight">
          Issue a file
        </h1>
        <p className="max-w-xl text-sm leading-6 text-(--secondary)">
          Review the original PDF, PNG or JPEG. After issuance, share the
          original and its verification link together.
        </p>
      </header>

      <div className="space-y-5">
        {waitingForRequest && (
          <p className="notice" role="status">
            {history.state === "loading"
              ? "Finding your issuance request…"
              : "Open the pending issuance request from Recent documents to continue."}
          </p>
        )}
        <section
          hidden={waitingForRequest}
          className={
            waitingForRequest ? "hidden" : "panel space-y-5 p-5 sm:p-7"
          }
          aria-labelledby="issuer-heading"
        >
          <form
            className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] lg:gap-7"
            onSubmit={onSubmit}
          >
            <div className="min-w-0 space-y-5">
              <div className="flex items-center gap-3">
                <span className="rounded-lg bg-(--accent-soft) p-2.5 text-(--accent-ink)">
                  <FileText aria-hidden="true" className="size-5" />
                </span>
                <h2
                  id="issuer-heading"
                  ref={issuerHeading}
                  tabIndex={-1}
                  className="scroll-mt-24 text-lg font-bold"
                >
                  {showSource ? "Prepare your file" : "Issuance details"}
                </h2>
              </div>
              {(!showSource || originalSource) && showing && (
                <p className="text-sm text-(--secondary)">
                  {documentLabels[showing.documentType]}
                </p>
              )}
              {showSource && (
                <fieldset className="min-w-0 space-y-5" disabled={sourceLocked}>
                  <legend className="sr-only">Source file</legend>
                  <div className="space-y-2">
                    <label
                      className="block text-sm font-semibold"
                      htmlFor="document-file"
                    >
                      {legacyPdfOnly
                        ? "Original PDF"
                        : originalSource
                          ? "Original file"
                          : "File to issue"}
                    </label>
                    <div className="well flex flex-wrap items-center gap-x-4 gap-y-2 p-3">
                      <label
                        className="relative inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-2 rounded-lg border border-(--border) bg-(--paper) px-3 text-sm font-semibold focus-within:outline-2 focus-within:outline-offset-2"
                        htmlFor="document-file"
                      >
                        <Upload aria-hidden="true" className="size-4" />
                        {legacyPdfOnly ? "Choose PDF" : "Choose file"}
                        <input
                          aria-describedby="file-limit selected-file file-privacy"
                          aria-label={
                            legacyPdfOnly
                              ? "Choose the original PDF"
                              : originalSource
                                ? "Choose the original file"
                                : "Choose file"
                          }
                          className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
                          type="file"
                          id="document-file"
                          accept={
                            legacyPdfOnly
                              ? ".pdf,application/pdf"
                              : supportedIssuanceFiles
                          }
                          onChange={(event) => {
                            const chosen = event.target.files?.[0];
                            if (chosen) void chooseFile(chosen);
                            event.target.value = "";
                          }}
                        />
                      </label>
                      <div className="min-w-0 flex-1 basis-32 space-y-0.5">
                        <span
                          id="selected-file"
                          role="status"
                          className="block text-sm font-medium [overflow-wrap:anywhere]"
                        >
                          {preparingFile
                            ? "Reading file…"
                            : (file?.name ?? "No file selected")}
                        </span>
                        <p
                          id="file-limit"
                          className="text-xs text-(--secondary)"
                        >
                          {legacyPdfOnly
                            ? "Unsigned PDF up to 2 MiB."
                            : "PDF, PNG or JPEG up to 20 MiB."}
                        </p>
                      </div>
                    </div>
                    <p
                      id="file-privacy"
                      className="text-sm leading-6 text-(--secondary)"
                    >
                      {legacyPdfOnly
                        ? "Retrying this older request uploads the full PDF and saves the issued copy in this workspace."
                        : "During issuance, the file stays on your device. SignuDoc uses its fingerprint to issue the verification link."}{" "}
                      Anyone with the link can see the issuer, document type,
                      and fingerprint. To let recipients check
                      specific details, include them in the file you issue.
                    </p>
                  </div>

                  {!originalSource && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label
                          htmlFor="document-type"
                          className="block text-sm font-semibold"
                        >
                          Purpose (optional)
                        </label>
                        <select
                          className="field-input max-w-sm"
                          disabled={recovering}
                          id="document-type"
                          onChange={(event) => {
                            const type = event.target.value;
                            if (isDocumentType(type)) {
                              setDocumentType(type);
                              setReviewedSource(false);
                            }
                          }}
                          value={documentType}
                        >
                          <optgroup label="Common uses">
                            {issuancePurposes.map((type) => (
                              <option key={type} value={type}>
                                {documentLabels[type]}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="Other purposes">
                            {otherDocumentTypes.map((type) => (
                              <option key={type} value={type}>
                                {documentLabels[type]}
                              </option>
                            ))}
                          </optgroup>
                        </select>
                      </div>
                      <div className="space-y-1.5">
                        <label
                          className="block text-sm font-semibold"
                          htmlFor="document-private-title"
                        >
                          Private title (optional)
                        </label>
                        <input
                          aria-describedby="document-private-title-help"
                          className="field-input"
                          disabled={recovering}
                          id="document-private-title"
                          maxLength={privateTitleMaxLength}
                          onChange={(event) =>
                            setPrivateTitle(event.currentTarget.value)
                          }
                          value={privateTitle}
                        />
                        <p
                          id="document-private-title-help"
                          className="text-sm text-(--secondary)"
                        >
                          Use a non-sensitive label visible only in your
                          workspace history.
                        </p>
                      </div>
                    </div>
                  )}
                  {selection && purposeReview && (
                    <div className="well space-y-1 p-3 text-sm">
                      <h3 className="font-semibold">What to review</h3>
                      <p className="leading-6 text-(--secondary)">
                        {purposeReview}
                      </p>
                    </div>
                  )}
                  {selection && (
                    <>
                      <DocumentPreview
                        file={selection.file}
                        key={selection.id}
                        onPageChange={() => setPreviewReady(false)}
                        onReady={() => {
                          if (selection.id === fileSelectionId.current)
                            setPreviewReady(true);
                        }}
                      />
                      <label className="flex items-start gap-2 text-sm font-medium">
                        <input
                          checked={reviewedSource}
                          className="mt-0.5 size-4 shrink-0 accent-(--accent-ink)"
                          disabled={!previewReady}
                          onChange={(event) =>
                            setReviewedSource(event.currentTarget.checked)
                          }
                          type="checkbox"
                        />
                        I’ve checked that this is the exact file I intend to
                        issue.
                      </label>
                    </>
                  )}
                </fieldset>
              )}
            </div>
            <div className="min-w-0 space-y-4 border-t border-(--border) pt-5 lg:sticky lg:top-6 lg:border-s lg:border-t-0 lg:ps-7 lg:pt-0">
              <div className="well space-y-3 p-4">
                <h3 className="text-sm font-semibold">Issuing as</h3>
                <dl className="grid gap-2.5 text-sm sm:grid-cols-2 lg:grid-cols-1">
                  <div className="min-w-0">
                    <dt className="text-(--secondary)">
                      {workspaceIssuer ? "Issuer" : demo ? "Demo issuer" : "Legal name"}
                    </dt>
                    <dd className="text-base font-semibold [overflow-wrap:anywhere]">
                      {authority.name}
                    </dd>
                  </div>
                  {authority.domain && (
                    <div className="min-w-0">
                      <dt className="text-(--secondary)">
                        {demo ? "Demonstration domain" : "Official domain"}
                      </dt>
                      <dd className="font-medium [overflow-wrap:anywhere]">
                        {authority.domain}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt className="text-(--secondary)">Verification status</dt>
                    <dd className="font-medium">
                      {workspaceIssuer
                        ? "Sandbox · Organisation unreviewed"
                        : demo
                          ? "Demonstration issuer"
                          : "Organisation reviewed"}
                    </dd>
                  </div>
                </dl>
              </div>
              <DocumentIssueActions
                activity={activity}
                issued={issued}
                legacyPdfOnly={legacyPdfOnly}
                mainnet={mainnet}
                onCheck={() => {
                  if (pending) void run(pending, "manual-check");
                }}
                onStartAnother={startAnother}
                pending={pending}
                postQuantumCopy={postQuantumCopy}
                ready={readyToSubmit}
                recovering={recovering}
                resumedExisting={
                  !!resumedRequestId && activeId === resumedRequestId
                }
                willRecheck={checkAgainAutomatically}
              />
              {error && !issued && (
                <p role="alert" className="text-sm leading-6 text-(--danger)">
                  {error}
                </p>
              )}
            </div>
          </form>
          {issued?.issuerHeld && (
            <IssuedDocumentBackup
              key={issued.reference}
              reference={issued.reference}
              fileSha256={issued.fileSha256}
              file={sourceForRequest ? file : undefined}
              available={archiveAvailable}
            />
          )}
        </section>

        <RecentDocuments
          workspaceId={workspaceId}
          mainnet={mainnet}
          documents={documents}
          state={history.state}
          activeRequestId={pending?.requestId ?? issued?.requestId}
          archiveAvailable={archiveAvailable}
          actionsDisabled={busy}
          onReload={reloadHistory}
          onResume={resumeDocument}
          onIssueReplacement={issueReplacement}
        />

        <details className="panel p-5">
          <summary className="cursor-pointer font-semibold">
            Issuance help and sample files
          </summary>
          <div className="mt-4 grid items-start gap-3 sm:grid-cols-2">
            <section className="panel space-y-2 p-5">
              <h2 className="font-bold">Public verification</h2>
              <p className="text-sm leading-6 text-(--secondary)">
                Recipients can check whether their file matches the signed receipt
                and see available issuer evidence.{" "}
                {mainnet
                  ? "Ask the issuer about newer versions or withdrawals."
                  : "Version status appears when available."}
              </p>
              <a
                href={documentVerificationPath(undefined, mainnet ? "mainnet" : "sandbox")}
                className="btn-quiet"
                target="_blank"
                rel="noopener noreferrer"
              >
                Open public verifier{" "}
                <ArrowUpRight aria-hidden="true" className="size-4" />
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </section>

            <section className="panel space-y-2 p-5">
              <h2 className="font-bold">Fictional sample files</h2>
              <ul className="space-y-1 text-sm">
                <li>
                  <a
                    className="font-medium underline"
                    href="/issuance-examples/student-transcript.pdf"
                    download
                  >
                    Download student transcript (PDF)
                  </a>
                </li>
                <li>
                  <a
                    className="font-medium underline"
                    href="/issuance-examples/artwork-approval.png"
                    download
                  >
                    Download artwork approval (PNG)
                  </a>
                </li>
              </ul>
            </section>

            <section className="panel space-y-2 p-5">
              <h2 className="font-bold">Organisation identity</h2>
              {demo ? (
                <>
                  <p className="text-sm leading-6 text-(--secondary)">
                    {workspaceIssuer
                      ? "Recipients can verify the exact file and publishing wallet on Dual Sandbox. Your organisation’s legal identity is unreviewed."
                      : `${authority.name} issues demonstration files. Recipients can check the file and see the demo status in the verifier.`}
                  </p>
                  <details className="text-sm leading-6 text-(--secondary)">
                    <summary className="cursor-pointer font-semibold text-(--fg)">
                      Verify your organisation
                    </summary>
                    <p className="mt-2">
                      Ask your SignuDoc administrator to arrange an independent
                      review. Provide your legal name, public registry entry,
                      official domain and evidence that your organisation has
                      authorised the issuing credentials.
                    </p>
                  </details>
                </>
              ) : (
                <p className="text-sm leading-6 text-(--secondary)">
                  {authority.name} has completed an independent review. SignuDoc
                  checks the issuing authorisation on your official domain before
                  issuing each file.
                </p>
              )}
            </section>
          </div>
        </details>
      </div>
      {feeReview && (
        <DocumentFeeReviewDialog
          review={feeReview.review}
          request={feeReview.request}
          filename={feeReview.file.name}
          onClose={() => setFeeReview(null)}
          onAuthorize={() => {
            setFeeReview(null);
            setSubmittedSource({ requestId: feeReview.request.requestId, recovering: feeReview.recovering });
            void run(feeReview.request, feeReview.file, feeReview.review.digest);
          }}
        />
      )}
    </div>
  );
}
