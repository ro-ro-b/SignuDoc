"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  GitCompareArrows,
  History,
  LockKeyhole,
  Play,
  Send,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  analyzeOutcome,
  planOutcomeGoal,
  type OutcomeInput,
} from "@/lib/agent-outcomes/analysis";
import {
  followOutcomeApproval,
  readOverview,
  readSavedOutcome,
  sendOutcome,
  type OutcomeOverview,
} from "@/lib/agent-outcomes/client";
import {
  outcomeActions,
  receiverPage,
  type DeskConfirmation,
  type DeskRoute,
} from "@/lib/agent-outcomes/contracts";
import {
  publishingOutcomeExample,
  venueOutcomeExample,
  venueRevisedSource,
} from "@/lib/agent-outcomes/examples";
import type { OutcomeRecord } from "@/lib/agent-outcomes/records";

import {
  editorFrom,
  inputFrom,
  PlanEditor,
  SourcesEditor,
  type OutcomeEditorInput,
} from "./outcome-editor";
import {
  OutcomeResults,
  selectedOption,
  type EvidenceSnapshot,
} from "./outcome-results";
import styles from "./outcome-studio.module.css";

type Comparison = EvidenceSnapshot & {
  editor: OutcomeEditorInput;
  previous?: EvidenceSnapshot;
};
type SaveCommand = {
  action: "save";
  caseId: string;
  expectedVersion: number;
  input: OutcomeInput;
  requestId: string;
};
type ApprovalCommand = {
  action: "approve";
  caseId: string;
  permissionId: string;
  revision: string;
  version: number;
};
type BusyAction = "save" | "open" | "approve" | "connect" | "register";
type ErrorState = {
  message: string;
  action: BusyAction | "comparison" | "history";
};
type OpenRequest = { id: string; version?: number };

function messageFor(error: unknown) {
  return error instanceof Error
    ? error.message
    : "The workspace request could not be confirmed.";
}

function Readback({
  confirmation,
  version,
  sameOwner,
}: {
  confirmation: DeskConfirmation;
  version: number;
  sameOwner: boolean;
}) {
  const recordUrl = sameOwner
    ? receiverPage + "?" + new URLSearchParams({ request: confirmation.id })
    : confirmation.recordUrl;
  return (
    <div className={styles.receipt} role="status">
      <CheckCircle2 size={22} aria-hidden="true" />
      <div>
        <h3>{confirmation.number}</h3>
        <p>
          Dual Sandbox approval verified for version {version}. The receiving
          desk created this {outcomeActions[confirmation.action].toLowerCase()}.
        </p>
        <div className={styles.actions}>
          <Link href={recordUrl}>
            Open receiving desk record{" "}
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
          {sameOwner && (
            <Link href={confirmation.recordUrl}>
              Open separate receiving app
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

export function OutcomeStudio({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const [goal, setGoal] = useState("");
  const [editor, setEditor] = useState<OutcomeEditorInput>();
  const [example, setExample] = useState<"venue" | "publishing">();
  const [comparison, setComparison] = useState<Comparison>();
  const [record, setRecord] = useState<OutcomeRecord>();
  const [savedEditor, setSavedEditor] = useState<OutcomeEditorInput>();
  const [overview, setOverview] = useState<OutcomeOverview>();
  const [overviewError, setOverviewError] = useState("");
  const [loading, setLoading] = useState(true);
  const [workspaceAction, setBusy] = useState<BusyAction>();
  const [approvalStage, setApprovalStage] = useState<
    "submitting" | "waiting"
  >();
  const [error, setError] = useState<ErrorState>();
  const [pendingSave, setPendingSave] = useState<{
    command: SaveCommand;
    comparison: Comparison;
  }>();
  const [lastOpen, setLastOpen] = useState<OpenRequest>();
  const [review, setReview] = useState(false);
  const [permissionId, setPermissionId] = useState("");
  const [approvalAttempt, setApprovalAttempt] = useState<ApprovalCommand>();
  const [resultNotice, setResultNotice] = useState("");
  const editorGeneration = useRef(0);
  const activeWork = useRef<BusyAction | undefined>(undefined);
  const approvalRequest = useRef<AbortController | undefined>(undefined);
  const overviewRequest = useRef<AbortController | undefined>(undefined);
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const goalField = useRef<HTMLTextAreaElement>(null);

  const busy = workspaceAction ?? (approvalStage ? "approve" : undefined);
  const openingBlocked = Boolean(
    workspaceAction || approvalStage === "submitting",
  );
  const sameRun = Boolean(editor && comparison?.editor === editor);
  const savedRun = Boolean(sameRun && record && savedEditor === editor);
  const historical = Boolean(record && record.version !== record.versions[0]);
  const nativeApproval = record?.handoff;
  const comparisonOption = comparison && selectedOption(comparison.analysis);
  const pendingApproval = Boolean(
    approvalAttempt || (record?.approvalStarted && !nativeApproval),
  );
  const routes =
    overview?.routes.filter(
      (route) => route.action === record?.input.actionType,
    ) ?? [];
  const routeId =
    approvalAttempt?.permissionId ?? record?.permissionId ?? permissionId;
  const route = routes.find((item) => item.id === routeId);

  useEffect(() => {
    const request = new AbortController();
    overviewRequest.current = request;
    readOverview(workspaceId, request.signal)
      .then((value) => setOverview(value))
      .catch((reason: unknown) => {
        if (!request.signal.aborted) setOverviewError(messageFor(reason));
      })
      .finally(() => {
        if (!request.signal.aborted) setLoading(false);
      });
    return () => request.abort();
  }, [workspaceId]);

  const stopApprovalCheck = useCallback(() => {
    const request = approvalRequest.current;
    if (!request) return;
    approvalRequest.current = undefined;
    request.abort();
    setApprovalStage(undefined);
  }, []);

  useEffect(() => {
    window.addEventListener("pagehide", stopApprovalCheck);
    return () => {
      window.removeEventListener("pagehide", stopApprovalCheck);
      approvalRequest.current?.abort();
      approvalRequest.current = undefined;
    };
  }, [stopApprovalCheck, workspaceId]);

  async function refreshOverview() {
    overviewRequest.current?.abort();
    const request = new AbortController();
    overviewRequest.current = request;
    setLoading(true);
    setOverviewError("");
    try {
      setOverview(await readOverview(workspaceId, request.signal));
    } catch (reason) {
      if (!request.signal.aborted) setOverviewError(messageFor(reason));
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }

  async function perform(action: BusyAction, callback: () => Promise<void>) {
    if (activeWork.current || approvalRequest.current) return;
    activeWork.current = action;
    setBusy(action);
    setError(undefined);
    setResultNotice("");
    try {
      await callback();
    } catch (reason) {
      setError({ action, message: messageFor(reason) });
    } finally {
      activeWork.current = undefined;
      setBusy(undefined);
    }
  }

  function clearOutcome() {
    editorGeneration.current += 1;
    setError(undefined);
    setReview(false);
    setPendingSave(undefined);
    setApprovalAttempt(undefined);
    setPermissionId("");
    setResultNotice("");
    setRecord(undefined);
    setSavedEditor(undefined);
    setComparison(undefined);
    setExample(undefined);
  }

  function leaveEditor() {
    const dirty = editor ? editor !== savedEditor : Boolean(goal.trim());
    return (
      !dirty ||
      window.confirm("Leave this outcome and discard its unsaved changes?")
    );
  }

  function startOver() {
    if (!leaveEditor()) return;
    stopApprovalCheck();
    clearOutcome();
    setEditor(undefined);
    setGoal("");
    goalField.current?.focus();
  }

  function showExample(input: OutcomeInput, type: "venue" | "publishing") {
    if (!leaveEditor()) return;
    clearOutcome();
    setExample(type);
    setEditor(editorFrom(input));
    setGoal(input.goal);
  }

  function editInput(value: OutcomeEditorInput) {
    setEditor(value);
    setReview(false);
    if (error?.action === "comparison") setError(undefined);
    setResultNotice("");
  }

  function importSource(
    generation: number,
    id: string,
    file: { name: string; content: string },
  ) {
    if (generation !== editorGeneration.current) return;
    setEditor(
      (current) =>
        current && {
          ...current,
          sources: current.sources.map((source) =>
            source.id === id ? { ...source, ...file } : source,
          ),
        },
    );
    setReview(false);
    setResultNotice("");
  }

  function compare(value: OutcomeEditorInput) {
    try {
      const input = inputFrom(value);
      const previous = comparison?.analysis;
      const analysis = analyzeOutcome(input, previous);
      setComparison({
        input,
        analysis,
        editor: value,
        previous:
          previous?.revision === analysis.revision
            ? comparison?.previous
            : comparison,
      });
      setReview(false);
      setResultNotice("");
      setError(undefined);
      requestAnimationFrame(() => resultsHeading.current?.focus());
    } catch (reason) {
      setError({ action: "comparison", message: messageFor(reason) });
    }
  }

  function changeVenueCapacity() {
    if (!editor) return;
    const initial = venueOutcomeExample.sources.find(
      ({ id }) => id === venueRevisedSource.id,
    );
    const value = {
      ...editor,
      sources: editor.sources.map((source) =>
        source.id === venueRevisedSource.id &&
        source.content === initial?.content
          ? { ...source, content: venueRevisedSource.content }
          : source,
      ),
    };
    setEditor(value);
    compare(value);
  }

  async function save() {
    if (!pendingSave && (!comparison || !sameRun || savedRun || historical))
      return;
    const current = pendingSave ?? {
      comparison: comparison!,
      command: {
        action: "save" as const,
        caseId: record?.id ?? crypto.randomUUID(),
        expectedVersion: record?.version ?? 0,
        input: comparison!.input,
        requestId: crypto.randomUUID(),
      },
    };
    await perform("save", async () => {
      if (
        new TextEncoder().encode(
          JSON.stringify({
            ...current.command,
            expectedWorkspaceId: workspaceId,
          }),
        ).length > 650_000
      ) {
        throw new Error("Shorten the pasted sources to save this comparison.");
      }
      setPendingSave(current);
      const { record: saved } = await sendOutcome<{ record: OutcomeRecord }>(
        workspaceId,
        current.command,
      ).catch((reason: unknown) => {
        if (
          reason instanceof Error &&
          reason.message === "Reopen the latest version before saving."
        ) {
          setPendingSave(undefined);
          throw new Error(
            "Another session saved a newer version. Open the latest review from Private history to continue.",
          );
        }
        throw reason;
      });
      setRecord(saved);
      setSavedEditor(current.comparison.editor);
      setComparison((latest) =>
        latest === current.comparison
          ? {
              ...current.comparison,
              analysis: {
                ...saved.analysis,
                sourceChanges: latest.analysis.sourceChanges,
                decisionChange: latest.analysis.decisionChange,
              },
            }
          : latest,
      );
      setPendingSave(undefined);
      setApprovalAttempt(undefined);
      setPermissionId("");
      setResultNotice(`Private review saved as version ${saved.version}.`);
      void refreshOverview();
    });
  }

  async function openOutcome(id: string, version?: number, retry = false) {
    if (!retry && !leaveEditor()) return;
    stopApprovalCheck();
    await perform("open", async () => {
      setLastOpen({ id, version });
      const { record: opened } = await readSavedOutcome(
        workspaceId,
        id,
        version,
      );
      let previous: EvidenceSnapshot | undefined;
      let historyError: string | undefined;
      if (opened.versions.includes(opened.version - 1)) {
        try {
          previous = (
            await readSavedOutcome(workspaceId, id, opened.version - 1)
          ).record;
        } catch (reason) {
          historyError = `Earlier comparison could not be loaded. ${messageFor(reason)}`;
        }
      }
      const value = editorFrom(opened.input);
      clearOutcome();
      setExample(
        opened.input.sources.some(({ id }) => id === venueRevisedSource.id)
          ? "venue"
          : undefined,
      );
      setEditor(value);
      setSavedEditor(value);
      setGoal(value.goal);
      setRecord(opened);
      setComparison({
        editor: value,
        input: opened.input,
        analysis: opened.analysis,
        previous,
      });
      setReview(opened.approvalStarted && !opened.handoff);
      if (historyError) setError({ action: "history", message: historyError });
      requestAnimationFrame(() => resultsHeading.current?.focus());
    });
  }

  async function connectPracticeDesk() {
    if (!record) return;
    await perform("connect", async () => {
      const { route: created } = await sendOutcome<{ route: DeskRoute }>(
        workspaceId,
        {
          action: "connect-self",
          kind: record.input.actionType,
          deskName: (
            overview?.desk?.name ?? `${workspaceName} practice desk`
          ).slice(0, 100),
        },
      );
      setOverview(
        (current) =>
          current && {
            ...current,
            routes: [
              ...current.routes.filter(({ id }) => id !== created.id),
              created,
            ],
          },
      );
      setPermissionId(created.id);
      if (!overview) await refreshOverview();
    });
  }

  async function register() {
    await perform("register", async () => {
      const { issuerCode } = await sendOutcome<{ issuerCode: string }>(
        workspaceId,
        { action: "register-issuer" },
      );
      if (overview)
        setOverview((current) => current && { ...current, issuerCode });
      else await refreshOverview();
    });
  }

  async function approve() {
    if (!record || !savedRun || !review || !routeId || nativeApproval) return;
    const cmd: ApprovalCommand = approvalAttempt ?? {
      action: "approve",
      caseId: record.id,
      permissionId: routeId,
      revision: record.analysis.revision,
      version: record.version,
    };
    if (!pendingApproval && (!route || historical)) return;
    if (activeWork.current || approvalRequest.current) return;
    const request = new AbortController();
    approvalRequest.current = request;
    setApprovalStage("submitting");
    setApprovalAttempt(cmd);
    setError(undefined);
    setResultNotice("");
    try {
      const { confirmation } = await followOutcomeApproval(
        (signal) =>
          sendOutcome<{ confirmation: DeskConfirmation }>(
            workspaceId,
            cmd,
            signal,
          ),
        () => setApprovalStage("waiting"),
        request.signal,
      );
      if (request.signal.aborted) return;
      setRecord({
        ...record,
        approvalStarted: true,
        permissionId: cmd.permissionId,
        handoff: confirmation,
      });
      setApprovalAttempt(undefined);
      setReview(false);
    } catch (reason) {
      if (request.signal.aborted) return;
      // A timeout can follow an accepted delivery. Look up this exact revision before offering a retry.
      const checked = await readSavedOutcome(
        workspaceId,
        cmd.caseId,
        cmd.version,
        AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
      ).catch(() => null);
      if (request.signal.aborted) return;
      if (checked) {
        setRecord(checked.record);
        if (checked.record.handoff) {
          setApprovalAttempt(undefined);
          setReview(false);
          return;
        }
        if (checked.record.approvalStarted) setApprovalAttempt(undefined);
      }
      setError({ action: "approve", message: messageFor(reason) });
    } finally {
      if (approvalRequest.current === request) {
        approvalRequest.current = undefined;
        if (!request.signal.aborted) setApprovalStage(undefined);
      }
    }
  }

  const generation = editorGeneration.current;
  const sampleSource =
    example === "venue" &&
    editor?.sources.find(({ id }) => id === venueRevisedSource.id);
  const showRevision =
    sameRun &&
    sampleSource &&
    sampleSource.content ===
      venueOutcomeExample.sources.find(({ id }) => id === sampleSource.id)
        ?.content;
  const showApproval =
    review &&
    savedRun &&
    record &&
    comparisonOption &&
    !nativeApproval &&
    (!historical || pendingApproval);

  return (
    <div className={styles.studio}>
      <header className={styles.heading}>
        <div>
          <h1>Agent outcomes</h1>
          <p>
            Turn a goal into a source-backed recommendation and a request you
            can approve.
          </p>
        </div>
        <a href="#private-outcome-history" className={styles.historyLink}>
          <History size={16} aria-hidden="true" /> Private history
        </a>
      </header>

      <section aria-labelledby="outcome-goal-title" className={styles.panel}>
        <h2 id="outcome-goal-title">What do you want to get done?</h2>
        <form
          className={styles.stack}
          onSubmit={(event) => {
            event.preventDefault();
            if (!editor && goal.trim())
              setEditor(editorFrom(planOutcomeGoal(goal.trim())));
          }}
        >
          <label className={styles.field}>
            <span className="sr-only">Describe your goal</span>
            <Textarea
              className={styles.goal}
              disabled={Boolean(busy || pendingApproval)}
              maxLength={4000}
              onChange={(event) => {
                setGoal(event.target.value);
                if (editor) editInput({ ...editor, goal: event.target.value });
              }}
              placeholder="Book a venue for 120 people with a budget of AUD 2,200."
              ref={goalField}
              rows={2}
              value={goal}
            />
          </label>
          <div className={styles.actions}>
            {!editor ? (
              <>
                <Button disabled={!goal.trim() || Boolean(busy)} type="submit">
                  Suggest a plan <ArrowRight aria-hidden="true" />
                </Button>
                <Button
                  disabled={Boolean(busy)}
                  onClick={() => showExample(venueOutcomeExample, "venue")}
                  type="button"
                  variant="outline"
                >
                  Try venue example
                </Button>
                <Button
                  disabled={Boolean(busy)}
                  onClick={() =>
                    showExample(publishingOutcomeExample, "publishing")
                  }
                  type="button"
                  variant="ghost"
                >
                  Try publishing example
                </Button>
              </>
            ) : (
              <Button
                disabled={openingBlocked || Boolean(pendingSave)}
                onClick={startOver}
                size="sm"
                type="button"
                variant="ghost"
              >
                New outcome
              </Button>
            )}
          </div>
        </form>
      </section>

      {editor && (
        <fieldset
          className={styles.editors}
          disabled={Boolean(busy || pendingApproval)}
        >
          <details
            className={styles.panel}
            key={`plan-${example ?? "own"}`}
            open={!example && !record}
          >
            <summary className={styles.panelSummary}>
              Plan and limits <span>{outcomeActions[editor.actionType]}</span>
            </summary>
            <PlanEditor input={editor} onChange={editInput} />
          </details>
          <details
            className={styles.panel}
            key={`sources-${example ?? "own"}`}
            open={!example && !record}
          >
            <summary className={styles.panelSummary}>
              Options and sources{" "}
              <span>
                {editor.options.length} options · {editor.sources.length}{" "}
                sources
              </span>
            </summary>
            <SourcesEditor
              input={editor}
              onChange={editInput}
              onImport={(id, file) => importSource(generation, id, file)}
            />
          </details>
        </fieldset>
      )}

      {editor && (
        <section aria-label="Run comparison" className={styles.actions}>
          <Button
            disabled={Boolean(busy || pendingApproval) || sameRun}
            onClick={() => compare(editor)}
            type="button"
          >
            <Play aria-hidden="true" />{" "}
            {comparison ? "Rerun comparison" : "Start comparison"}
          </Button>
          {showRevision && (
            <Button
              disabled={Boolean(busy || pendingApproval)}
              onClick={changeVenueCapacity}
              type="button"
              variant="outline"
            >
              <GitCompareArrows aria-hidden="true" /> Change capacity to 90
            </Button>
          )}
          {comparison && !sameRun && (
            <p>Rerun to include your edits in the comparison.</p>
          )}
        </section>
      )}
      {error?.action === "comparison" && (
        <p className={styles.error} role="alert">
          {error.message}
        </p>
      )}

      {comparison && (
        <section
          aria-labelledby="outcome-results-title"
          className={styles.panel}
        >
          <h2 id="outcome-results-title" ref={resultsHeading} tabIndex={-1}>
            Comparison results
          </h2>
          <OutcomeResults
            previous={comparison.previous}
            snapshot={comparison}
          />
          {error?.action === "history" && (
            <div className={styles.actions}>
              <p className={styles.error} role="alert">
                {error.message}
              </p>
              {record && (
                <Button
                  disabled={Boolean(busy)}
                  onClick={() => void openOutcome(record.id, record.version)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Reload version
                </Button>
              )}
            </div>
          )}
          {historical && record && (
            <div className={styles.actions}>
              <p>
                Viewing saved version {record.version}. Reopen the latest
                version to save changes.
              </p>
              <Button
                disabled={openingBlocked || Boolean(pendingSave)}
                onClick={() => void openOutcome(record.id)}
                size="sm"
                type="button"
                variant="outline"
              >
                Open latest version
              </Button>
            </div>
          )}
          {pendingSave && !savedRun && (
            <p>
              Retry the same version to confirm the earlier save. Your newer
              edits stay in the editor.
            </p>
          )}
          {error?.action === "save" && (
            <p className={styles.error} role="alert">
              {error.message}
            </p>
          )}
          {resultNotice && (
            <p className={styles.success} role="status">
              {resultNotice}
            </p>
          )}
          <div className={styles.actions}>
            {(!savedRun || pendingSave) && (!historical || pendingSave) && (
              <Button
                disabled={
                  Boolean(busy) || (!sameRun && !pendingSave) || pendingApproval
                }
                onClick={() => void save()}
                type="button"
              >
                <LockKeyhole aria-hidden="true" />{" "}
                {busy === "save"
                  ? "Saving…"
                  : pendingSave
                    ? "Retry same save"
                    : "Save private review"}
              </Button>
            )}
            {savedRun && !historical && record && (
              <p>Saved version {record.version}</p>
            )}
            {savedRun &&
              !nativeApproval &&
              comparisonOption &&
              (!historical || pendingApproval) &&
              !showApproval && (
                <Button
                  disabled={Boolean(busy || pendingSave)}
                  onClick={() => {
                    setReview(true);
                    requestAnimationFrame(() =>
                      document
                        .getElementById("outcome-approval-title")
                        ?.focus(),
                    );
                  }}
                  type="button"
                >
                  {pendingApproval
                    ? "Check original approval"
                    : "Review delivery"}{" "}
                  <ArrowRight aria-hidden="true" />
                </Button>
              )}
          </div>
          {nativeApproval && record && (
            <Readback
              confirmation={nativeApproval}
              version={record.version}
              sameOwner={Boolean(
                route?.self ||
                overview?.requests.some(({ id }) => id === nativeApproval.id),
              )}
            />
          )}
        </section>
      )}

      {showApproval && (
        <section
          aria-labelledby="outcome-approval-title"
          className={styles.panel}
        >
          <h2 id="outcome-approval-title" tabIndex={-1}>
            Review delivery
          </h2>
          <p role="status">
            {approvalStage === "waiting"
              ? "Dual is confirming your approval. We’ll check the same request for up to two minutes."
              : approvalStage === "submitting"
                ? "Checking this approval and delivery."
                : pendingApproval
                  ? "Delivery confirmation is pending. You can check the originally approved delivery."
                  : "Approval records a verified approval on Dual Sandbox and sends the details below to the named receiving desk."}
          </p>
          {pendingApproval ? (
            !route && (
              <p>
                The original permission is locked to this approval. Its desk
                name is currently unavailable.
              </p>
            )
          ) : (
            <div className={styles.stack}>
              <label className={styles.field}>
                <span>Approved receiving desk</span>
                <select
                  disabled={Boolean(busy || loading)}
                  onChange={(event) => setPermissionId(event.target.value)}
                  value={route?.id ?? ""}
                >
                  <option value="">
                    {routes.length
                      ? "Select a desk"
                      : "No approved desk for this action"}
                  </option>
                  {routes.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.desk}
                      {entry.self ? " (your desk)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <div className={styles.actions}>
                {!routes.some((entry) => entry.self) && (
                  <Button
                    disabled={Boolean(busy || loading)}
                    onClick={() => void connectPracticeDesk()}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {busy === "connect"
                      ? "Enabling…"
                      : "Enable my practice desk"}
                  </Button>
                )}
                <Button
                  disabled={Boolean(busy || loading)}
                  onClick={() => void refreshOverview()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Refresh approved desks
                </Button>
              </div>
            </div>
          )}
          <dl className={styles.approvalFacts}>
            <div>
              <dt>Goal</dt>
              <dd>{record.input.goal}</dd>
            </div>
            <div>
              <dt>Selected option</dt>
              <dd>{comparisonOption.name}</dd>
            </div>
            <div>
              <dt>Target desk</dt>
              <dd>
                {route?.desk ??
                  (pendingApproval
                    ? "Original receiving desk"
                    : "Select a receiving desk")}
              </dd>
            </div>
            <div>
              <dt>Action</dt>
              <dd>{outcomeActions[record.input.actionType]}</dd>
            </div>
            <div>
              <dt>Evidence revision</dt>
              <dd>
                <code>{record.analysis.revision}</code>
              </dd>
            </div>
          </dl>
          <div className={styles.stack}>
            <h3>Draft that will be sent</h3>
            <pre className={styles.draft}>{record.analysis.draft.text}</pre>
          </div>
          {(error?.action === "connect" || error?.action === "approve") && (
            <p className={styles.error} role="alert">
              {error.message}
            </p>
          )}
          {overviewError && (
            <p className={styles.error} role="alert">
              {overviewError}
            </p>
          )}
          <div className={styles.actions}>
            <Button
              disabled={Boolean(busy) || (!route && !pendingApproval)}
              onClick={() => void approve()}
              type="button"
            >
              <Send aria-hidden="true" />{" "}
              {busy === "approve"
                ? "Checking delivery…"
                : pendingApproval
                  ? "Check same approval"
                  : "Approve and send request"}
            </Button>
            <Button
              disabled={openingBlocked}
              onClick={() => {
                stopApprovalCheck();
                setReview(false);
              }}
              type="button"
              variant="ghost"
            >
              {approvalStage === "waiting"
                ? "Stop checking and return"
                : "Back to comparison"}
            </Button>
          </div>
        </section>
      )}

      <details className={styles.panel}>
        <summary className={styles.panelSummary}>
          Connect another organization
        </summary>
        <p>
          Give your connection code to the receiving organization. They can
          allow a specific action from the{" "}
          <Link href={receiverPage}>Receiving desk</Link>.
        </p>
        {overview?.issuerCode ? (
          <div className={styles.stack}>
            <label className={styles.field}>
              <span>Your connection code</span>
              <input
                readOnly
                value={overview.issuerCode}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <p>
              Once the other organization grants permission, refresh the
              approved desks in delivery review.
            </p>
          </div>
        ) : (
          <div className={styles.actions}>
            <Button
              disabled={Boolean(busy || loading)}
              onClick={() => void register()}
              size="sm"
              type="button"
              variant="outline"
            >
              {busy === "register" ? "Getting code…" : "Get connection code"}
            </Button>
          </div>
        )}
        {error?.action === "register" && (
          <p className={styles.error} role="alert">
            {error.message}
          </p>
        )}
      </details>

      <section
        aria-labelledby="outcome-history-title"
        className={styles.panel}
        id="private-outcome-history"
      >
        <div className={styles.heading}>
          <div>
            <h2 id="outcome-history-title">
              <LockKeyhole size={17} aria-hidden="true" /> Private history
            </h2>
            <p>Reopen saved reviews, versions and their source evidence.</p>
          </div>
          <Button
            disabled={Boolean(busy || loading)}
            onClick={() => void refreshOverview()}
            size="sm"
            type="button"
            variant="outline"
          >
            {loading ? "Loading history…" : "Refresh history"}
          </Button>
        </div>
        {overviewError && (
          <p className={styles.error} role="alert">
            {overviewError}
          </p>
        )}
        {error?.action === "open" && (
          <div className={styles.actions}>
            <p className={styles.error} role="alert">
              {error.message}
            </p>
            {lastOpen && (
              <Button
                disabled={Boolean(busy)}
                onClick={() =>
                  void openOutcome(lastOpen.id, lastOpen.version, true)
                }
                size="sm"
                type="button"
                variant="outline"
              >
                Retry opening version
              </Button>
            )}
          </div>
        )}
        {overview?.cases.length ? (
          <ul className={styles.historyList}>
            {overview.cases.map((item) => (
              <li key={item.id}>
                <button
                  aria-current={item.id === record?.id ? "true" : undefined}
                  className={styles.caseLink}
                  disabled={openingBlocked || Boolean(pendingSave)}
                  onClick={() => void openOutcome(item.id)}
                  type="button"
                >
                  <strong>{item.goal}</strong>
                  <span>
                    Version {item.version}{" "}
                    <ArrowRight size={14} aria-hidden="true" />
                  </span>
                </button>
                {item.id === record?.id && record.versions.length > 1 && (
                  <div aria-label="Saved versions" className={styles.versions}>
                    {record.versions.map((version) => (
                      <Button
                        aria-current={
                          record.version === version ? "true" : undefined
                        }
                        disabled={openingBlocked || Boolean(pendingSave)}
                        key={version}
                        onClick={() => void openOutcome(record.id, version)}
                        size="xs"
                        type="button"
                        variant={
                          record.version === version ? "secondary" : "outline"
                        }
                      >
                        Version {version}
                      </Button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        ) : (
          !loading && !overviewError && <p>No private reviews saved yet.</p>
        )}
      </section>
    </div>
  );
}
