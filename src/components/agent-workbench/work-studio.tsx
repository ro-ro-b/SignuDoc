"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ClipboardCheck,
  FolderOpen,
  GitCompareArrows,
  LockKeyhole,
  PenLine,
  Plus,
  Search,
  Send,
  Truck,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { canonicalJson } from "@/lib/utils/canonical-json";
import { workExamples } from "@/lib/agent-workbench/examples";
import {
  evaluateWorkPlan,
  validateWorkFacts,
  validateWorkPlan,
  type WorkFact,
  type WorkPlan,
} from "@/lib/agent-workbench/model";

import {
  loadStudioCases,
  loadStudioRecord,
  saveStudioRecord,
  StudioRequestError,
  type SaveCommand,
  type StudioCase,
  type StudioRecord,
} from "./work-studio-api";
import { CaseEditor, StatusPill, type Snapshot } from "./work-studio-editor";
import styles from "./work-studio.module.css";

const jobTypes = [
  {
    intent: "research",
    title: "Research",
    description: "Find and cite what you learn.",
    icon: Search,
  },
  {
    intent: "create",
    title: "Create",
    description: "Draft or build a deliverable.",
    icon: PenLine,
  },
  {
    intent: "compare",
    title: "Compare",
    description: "Assess options against criteria.",
    icon: GitCompareArrows,
  },
  {
    intent: "custom",
    title: "Other work",
    description: "Define the outcome yourself.",
    icon: Plus,
  },
] as const;

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

type EditorData = {
  plan: WorkPlan;
  facts: WorkFact[];
  example?: string;
  edited?: boolean;
};

function formatUpdatedAt(isoDate: string) {
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date);
}

function snapshotKey(plan: WorkPlan, facts: WorkFact[]) {
  return canonicalJson({ plan, facts });
}

function reasonMessage(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback;
}

function StudioHistory({
  cases,
  record,
  loading,
  opening,
  disabled,
  error,
  onRefresh,
  onOpen,
}: {
  cases: StudioCase[];
  record?: StudioRecord;
  loading: boolean;
  opening?: { id: string; version?: number };
  disabled: boolean;
  error?: string;
  onRefresh: () => void;
  onOpen: (id: string, version?: number) => void;
}) {
  return (
    <section aria-labelledby="work-studio-history" className={styles.history}>
      <header className={styles.historyHeading}>
        <div>
          <h2 id="work-studio-history">
            <LockKeyhole size={17} aria-hidden="true" /> Private case history
          </h2>
          <p>
            Reopen a saved case to review its evidence or run checks with new
            facts.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          type="button"
          onClick={onRefresh}
          disabled={loading || disabled}
        >
          {loading ? "Loading cases…" : "Refresh cases"}
        </Button>
      </header>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div aria-busy={loading || Boolean(opening)}>
        {cases.length ? (
          <ul className={styles.caseList}>
            {cases.map((item) => {
              const selected = item.id === record?.id;
              return (
                <li key={item.id}>
                  <button
                    aria-current={selected ? "true" : undefined}
                    className={styles.caseButton}
                    disabled={disabled || Boolean(opening)}
                    onClick={() => onOpen(item.id)}
                    type="button"
                  >
                    <FolderOpen size={18} aria-hidden="true" />
                    <span className={styles.caseLabel}>
                      <strong>{item.name}</strong>
                      <span>{item.question}</span>
                    </span>
                    <span className={styles.caseMeta}>
                      <span>
                        Version {item.version} ·{" "}
                        <time dateTime={item.updatedAt}>
                          {formatUpdatedAt(item.updatedAt)}
                        </time>
                      </span>
                      <StatusPill status={item.status} />
                    </span>
                  </button>
                  {selected && record && record.versions.length > 0 && (
                    <div className={styles.versions}>
                      <h3>Versions of {record.plan.name}</h3>
                      <ol>
                        {[...record.versions]
                          .sort((a, b) => a.version - b.version)
                          .map((item) => (
                            <li key={item.version}>
                              <button
                                aria-current={
                                  item.version === record.version
                                    ? "true"
                                    : undefined
                                }
                                className={styles.versionButton}
                                disabled={disabled || Boolean(opening)}
                                onClick={() => onOpen(record.id, item.version)}
                                type="button"
                              >
                                <strong>Version {item.version}</strong>
                                <time dateTime={item.updatedAt}>
                                  {formatUpdatedAt(item.updatedAt)}
                                </time>
                                <StatusPill status={item.status} />
                              </button>
                            </li>
                          ))}
                      </ol>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        ) : (
          !loading &&
          !error && (
            <p className={styles.empty}>
              Saved evidence checks will appear here.
            </p>
          )
        )}
      </div>
      {opening && (
        <p role="status" className={styles.empty}>
          Opening {opening.version ? `version ${opening.version}` : "case"}…
        </p>
      )}
    </section>
  );
}

function WorkspaceStudio({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const [showJobs, setShowJobs] = useState(false);
  const [showExamples, setShowExamples] = useState(false);
  const [editor, setEditor] = useState<EditorData>();
  const [run, setRun] = useState<Snapshot>();
  const [before, setBefore] = useState<Snapshot>();
  const [record, setRecord] = useState<StudioRecord>();
  const [cases, setCases] = useState<StudioCase[]>([]);
  const [loading, setLoading] = useState(true);
  const [opening, setOpening] = useState<{ id: string; version?: number }>();
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(false);
  const [scopeChanged, setScopeChanged] = useState(false);
  const [historyError, setHistoryError] = useState<string>();
  const [runError, setRunError] = useState<string>();
  const [saveError, setSaveError] = useState<string>();
  const [saveConflict, setSaveConflict] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [tryFacts, setTryFacts] = useState(false);
  const listRequest = useRef<AbortController | null>(null);
  const recordRequest = useRef<AbortController | null>(null);
  const saveRequest = useRef<AbortController | null>(null);
  const pendingSave = useRef<SaveCommand | null>(null);
  const focusTarget = useRef<"goal" | "editor" | "results" | undefined>(
    undefined,
  );
  const comparisonBase = useRef<Snapshot | undefined>(undefined);
  const goalRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<HTMLHeadingElement>(null);
  const resultsRef = useRef<HTMLHeadingElement>(null);
  const version = record?.version;
  const latest =
    !record || record.versions.every((item) => item.version <= record.version);
  const stale = Boolean(
    run && editor && (run.plan !== editor.plan || run.facts !== editor.facts),
  );
  const changedAfterSave =
    !record ||
    (run &&
      snapshotKey(run.plan, run.facts) !==
        snapshotKey(record.plan, record.facts));
  const unsaved = Boolean(
    stale || (run && changedAfterSave) || (!run && editor?.edited),
  );
  const busy = Boolean(saving || opening);

  const invalidateWorkspace = useCallback(() => {
    listRequest.current?.abort();
    recordRequest.current?.abort();
    saveRequest.current?.abort();
    pendingSave.current = null;
    comparisonBase.current = undefined;
    setCases([]);
    setEditor(undefined);
    setRecord(undefined);
    setRun(undefined);
    setBefore(undefined);
    setScopeChanged(true);
  }, []);

  const refresh = useCallback(async () => {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    setLoading(true);
    setHistoryError(undefined);
    try {
      const summaries = await loadStudioCases(workspaceId, controller.signal);
      if (!controller.signal.aborted) setCases(summaries);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof StudioRequestError && reason.scopeChanged) {
        invalidateWorkspace();
      } else {
        setHistoryError(reasonMessage(reason, "Unable to load private cases."));
      }
    } finally {
      if (listRequest.current === controller && !controller.signal.aborted) {
        listRequest.current = null;
        setLoading(false);
      }
    }
  }, [invalidateWorkspace, workspaceId]);

  useEffect(() => {
    const launch = new AbortController();
    queueMicrotask(() => {
      if (!launch.signal.aborted) void refresh();
    });
    return () => {
      launch.abort();
      listRequest.current?.abort();
      recordRequest.current?.abort();
      saveRequest.current?.abort();
    };
  }, [refresh]);

  useEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = undefined;
    const node = { goal: goalRef, editor: editorRef, results: resultsRef }[
      target
    ];
    node.current?.focus();
  }, [editor, run]);

  function resetMessages() {
    setRunError(undefined);
    setSaveError(undefined);
    setSaveConflict(false);
    setNotice(undefined);
  }

  function allowSwitch() {
    return (
      !busy &&
      !pendingSave.current &&
      (!unsaved ||
        window.confirm("Discard the unsaved changes to this evidence check?"))
    );
  }

  function begin(next: EditorData) {
    if (!allowSwitch()) return;
    resetMessages();
    focusTarget.current = "goal";
    comparisonBase.current = undefined;
    setRecord(undefined);
    setRun(undefined);
    setBefore(undefined);
    setTryFacts(false);
    setShowExamples(false);
    setEditor(next);
  }

  function beginBlank() {
    begin({
      plan: {
        name: "",
        question: "",
        checks: [{ id: crypto.randomUUID(), label: "", kind: "present" }],
      },
      facts: [],
    });
  }

  function installRecord(next: StudioRecord, openingCase: boolean) {
    resetMessages();
    if (openingCase) {
      focusTarget.current = "editor";
      setBefore(undefined);
    }
    comparisonBase.current = undefined;
    setTryFacts(false);
    setRecord(next);
    setEditor({ plan: next.plan, facts: next.facts });
    setRun({ plan: next.plan, facts: next.facts, result: next.result });
  }

  async function openRecord(id: string, requestedVersion?: number) {
    if (!allowSwitch() || recordRequest.current) return;
    const controller = new AbortController();
    recordRequest.current = controller;
    setOpening({ id, version: requestedVersion });
    setHistoryError(undefined);
    try {
      const next = await loadStudioRecord(
        workspaceId,
        id,
        requestedVersion,
        controller.signal,
      );
      if (!controller.signal.aborted) installRecord(next, true);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof StudioRequestError && reason.scopeChanged) {
        invalidateWorkspace();
      } else {
        setHistoryError(
          reasonMessage(reason, "Unable to open this private case."),
        );
      }
    } finally {
      if (recordRequest.current === controller && !controller.signal.aborted) {
        recordRequest.current = null;
        setOpening(undefined);
      }
    }
  }

  function runChecks() {
    if (!editor || !latest || busy || retry) return;
    try {
      const plan = validateWorkPlan(editor.plan);
      const facts = validateWorkFacts(editor.facts, plan);
      const result = evaluateWorkPlan(plan, facts);
      if (stale || tryFacts) setBefore(comparisonBase.current ?? run);
      setTryFacts(false);
      setNotice(undefined);
      setRunError(undefined);
      focusTarget.current = "results";
      setEditor({ ...editor, plan, facts });
      setRun({ plan, facts, result });
    } catch (reason) {
      setRunError(
        reasonMessage(reason, "Check the goal and rules before running again."),
      );
    }
  }

  function tryChanges(focus: () => void) {
    if (!run) return;
    comparisonBase.current = run;
    setTryFacts(true);
    setRunError(undefined);
    focus();
  }

  function reusePlan() {
    if (!record) return;
    begin({ plan: { ...record.plan, name: "" }, facts: [] });
  }

  async function save() {
    if (
      !editor ||
      !run ||
      !latest ||
      saveRequest.current ||
      busy ||
      saveConflict
    )
      return;
    if (!pendingSave.current && (stale || !changedAfterSave)) return;
    const command = pendingSave.current ?? {
      expectedWorkspaceId: workspaceId,
      caseId: record?.id ?? crypto.randomUUID(),
      requestId: crypto.randomUUID(),
      expectedVersion: record?.version ?? 0,
      plan: run.plan,
      facts: run.facts,
    };
    pendingSave.current = command;
    const controller = new AbortController();
    saveRequest.current = controller;
    setSaving(true);
    setSaveError(undefined);
    setNotice(undefined);
    try {
      const next = await saveStudioRecord(command, controller.signal);
      if (controller.signal.aborted) return;
      pendingSave.current = null;
      setRetry(false);
      installRecord(next, false);
      setNotice(`Version ${next.version} saved privately in ${workspaceName}.`);
      setCases((previous) => [
        {
          id: next.id,
          name: next.plan.name,
          question: next.plan.question,
          version: next.version,
          updatedAt: next.updatedAt,
          status: next.result.status,
        },
        ...previous.filter((item) => item.id !== next.id),
      ]);
      void refresh();
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof StudioRequestError && reason.scopeChanged) {
        invalidateWorkspace();
        return;
      }
      if (reason instanceof StudioRequestError && reason.uncertain) {
        setRetry(true);
        setSaveError(
          "The save could not be confirmed. Use Retry same save to confirm the original request.",
        );
      } else {
        pendingSave.current = null;
        setRetry(false);
        if (
          reason instanceof StudioRequestError &&
          reason.code === "conflict"
        ) {
          setSaveConflict(Boolean(record));
          setSaveError(
            record
              ? "A newer version was saved. Open the latest version before continuing."
              : reasonMessage(
                  reason,
                  "The case conflicted with another saved case.",
                ),
          );
          void refresh();
        } else {
          setSaveError(reasonMessage(reason, "The case could not be saved."));
        }
      }
    } finally {
      if (saveRequest.current === controller && !controller.signal.aborted) {
        saveRequest.current = null;
        setSaving(false);
      }
    }
  }

  if (scopeChanged) {
    return (
      <section className={styles.studio} aria-labelledby="work-studio-heading">
        <h1 id="work-studio-heading">Work studio</h1>
        <p className={styles.error} role="alert">
          Your workspace access changed. Reload Agents to continue in your
          active workspace.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => window.location.reload()}
        >
          Reload Agents
        </Button>
      </section>
    );
  }

  return (
    <section className={styles.studio} aria-labelledby="work-studio-heading">
      <header className={styles.studioHeading}>
        <h1 id="work-studio-heading">Work studio</h1>
        <p>
          Describe the work you need, or check a decision against your evidence.
        </p>
      </header>
      <div className={styles.actions}>
        <Button asChild><Link href="/workspace/agent-outcomes">Run an outcome <ArrowRight aria-hidden="true" /></Link></Button>
        <span>Compare sources and hand an approved draft to a receiving desk.</span>
      </div>
      <div className={styles.paths}>
        <article className={styles.delegate}>
          <header>
            <span className={styles.pathIcon}>
              <Send aria-hidden="true" size={21} />
            </span>
            <div>
              <h2>Give work to an agent</h2>
              <p>Describe the outcome you want and review what comes back.</p>
            </div>
          </header>
          <div className={styles.actions}>
            <Button asChild size="sm">
              <Link href="/workspace/agent-jobs?intent=custom">
                Describe a task <ArrowRight aria-hidden="true" />
              </Link>
            </Button>
            <Button
              aria-controls="work-studio-job-types"
              aria-expanded={showJobs}
              onClick={() => setShowJobs(!showJobs)}
              size="sm"
              type="button"
              variant="outline"
            >
              Choose a job type
            </Button>
          </div>
        </article>
        <article className={styles.ownChecks}>
          <header>
            <span className={styles.pathIcon}>
              <ClipboardCheck aria-hidden="true" size={22} />
            </span>
            <div>
              <h2>Run evidence checks</h2>
              <p>Set the rules, compare the facts and save a private record.</p>
            </div>
          </header>
          <div className={styles.actions}>
            <Button
              disabled={busy || retry}
              onClick={beginBlank}
              size="sm"
              type="button"
            >
              <Plus aria-hidden="true" /> Start from a blank goal
            </Button>
            <Button
              aria-controls="work-studio-examples"
              aria-expanded={showExamples}
              onClick={() => setShowExamples(!showExamples)}
              size="sm"
              type="button"
              variant="outline"
            >
              Try an example
            </Button>
          </div>
        </article>
      </div>
      <nav
        aria-label="Private job types"
        className={styles.optionGrid}
        hidden={!showJobs}
        id="work-studio-job-types"
      >
        {jobTypes.map(({ description, icon: Icon, intent, title }) => (
          <Link
            className={styles.option}
            href={`/workspace/agent-jobs?intent=${intent}`}
            key={intent}
          >
            <Icon aria-hidden="true" size={18} />
            <strong>{title}</strong>
            <span>{description}</span>
          </Link>
        ))}
      </nav>
      <section
        aria-labelledby="work-studio-examples-heading"
        className={styles.samples}
        hidden={!showExamples}
        id="work-studio-examples"
      >
        <h2 id="work-studio-examples-heading">Fictional examples</h2>
        <div className={styles.optionGrid}>
          {workExamples.map((example) => (
            <button
              className={styles.option}
              disabled={busy || retry}
              key={example.id}
              onClick={() =>
                begin({
                  plan: example.plan,
                  facts: example.facts,
                  example: example.title,
                })
              }
              type="button"
            >
              <strong>
                {example.title} <ArrowRight aria-hidden="true" size={14} />
              </strong>
              <span>{example.description}</span>
            </button>
          ))}
        </div>
      </section>
      {editor && (
        <CaseEditor
          before={before}
          busy={busy}
          changedAfterSave={Boolean(changedAfterSave)}
          dirty={stale}
          example={editor.example}
          facts={editor.facts}
          goalRef={goalRef}
          headingRef={editorRef}
          latest={latest}
          notice={notice}
          onFacts={(facts) =>
            setEditor(
              (current) => current && { ...current, facts, edited: true },
            )
          }
          onOpenLatest={() => record && void openRecord(record.id)}
          onPlan={(plan) =>
            setEditor(
              (current) => current && { ...current, plan, edited: true },
            )
          }
          onReuse={reusePlan}
          onRun={runChecks}
          onSave={() => void save()}
          onTry={tryChanges}
          plan={editor.plan}
          resultsRef={resultsRef}
          retry={retry}
          run={run}
          runError={runError}
          saveConflict={saveConflict}
          saveError={saveError}
          saving={saving}
          tryingFacts={tryFacts}
          version={version}
        />
      )}
      {record &&
        run &&
        !stale &&
        !changedAfterSave &&
        record.result.status !== "pass" && (
          <div className={styles.actions}>
            <Button asChild variant="outline">
              <Link
                href={`/workspace/agent-jobs?intent=research&followUp=${record.id}.${record.version}`}
              >
                Draft a job for the open checks{" "}
                <ArrowRight aria-hidden="true" />
              </Link>
            </Button>
          </div>
        )}
      <StudioHistory
        cases={cases}
        disabled={saving || retry}
        error={historyError}
        loading={loading}
        onOpen={(id, version) => void openRecord(id, version)}
        onRefresh={() => void refresh()}
        opening={opening}
        record={record}
      />
      <Link
        className={styles.specialist}
        href="/workspace/agent-reviews/freight"
      >
        <Truck aria-hidden="true" size={15} /> Specialist tool for freight
        reviews <ArrowRight aria-hidden="true" size={13} />
      </Link>
    </section>
  );
}

export function WorkStudio(props: {
  workspaceId: string;
  workspaceName: string;
}) {
  return <WorkspaceStudio key={props.workspaceId} {...props} />;
}
