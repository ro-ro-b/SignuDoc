import { useRef, type Ref } from "react";
import {
  ArrowDown,
  Check,
  CircleHelp,
  FlaskConical,
  LockKeyhole,
  Play,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  workLimits,
  type WorkCheck,
  type WorkFact,
  type WorkPlan,
} from "@/lib/agent-workbench/model";

import type { WorkResult, WorkStatus } from "./work-studio-api";
import styles from "./work-studio.module.css";

export type Snapshot = {
  plan: WorkPlan;
  facts: WorkFact[];
  result: WorkResult;
};

const checkKinds = [
  { id: "present", label: "Is present" },
  { id: "equals", label: "Exactly matches" },
  { id: "at_most", label: "Is at most" },
  { id: "at_least", label: "Is at least" },
  { id: "on_or_before", label: "Is on or before" },
] as const;

const statusInfo = {
  pass: { label: "Pass", icon: Check },
  attention: { label: "Needs attention", icon: TriangleAlert },
  missing: { label: "Missing evidence", icon: CircleHelp },
};

export function StatusPill({ status }: { status: WorkStatus }) {
  const { label, icon: Icon } = statusInfo[status];
  return (
    <span className={styles.statusPill} data-status={status}>
      <Icon aria-hidden="true" size={14} />
      {label}
    </span>
  );
}

function EvidenceCard({
  check,
  index,
  fact,
  firstObservation,
  allowRemoval,
  onChange,
  onFact,
  onRemove,
}: {
  check: WorkCheck;
  index: number;
  fact?: WorkFact;
  firstObservation?: Ref<HTMLInputElement>;
  allowRemoval: boolean;
  onChange: (patch: Partial<WorkCheck>) => void;
  onFact: (patch: Partial<WorkFact>) => void;
  onRemove: () => void;
}) {
  const numeric = check.kind === "at_most" || check.kind === "at_least";
  const date = check.kind === "on_or_before";
  const valuePlaceholder = date
    ? "YYYY-MM-DD"
    : numeric
      ? check.unit
        ? `Value in ${check.unit}`
        : "Enter a number"
      : "Enter the observed value";
  return (
    <fieldset className={styles.evidenceCard}>
      <legend>{check.label.trim() || `Check ${index + 1}`}</legend>
      <div className={styles.checkRule}>
        <label className={styles.field}>
          <span>What to check</span>
          <input
            className="field-input"
            maxLength={workLimits.label}
            onChange={(event) => onChange({ label: event.currentTarget.value })}
            placeholder="e.g. Lead time"
            required
            value={check.label}
          />
        </label>
        <label className={styles.field}>
          <span>Rule</span>
          <select
            className="field-input"
            onChange={(event) => {
              const kind = event.currentTarget.value as WorkCheck["kind"];
              onChange({
                kind,
                expected: kind === "present" ? undefined : check.expected,
                unit:
                  kind === "at_most" || kind === "at_least"
                    ? check.unit
                    : undefined,
              });
            }}
            value={check.kind}
          >
            {checkKinds.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {check.kind !== "present" && (
          <label className={styles.field}>
            <span>{date ? "Latest acceptable date" : "Expected value"}</span>
            <input
              className="field-input"
              inputMode={numeric ? "decimal" : undefined}
              maxLength={workLimits.value}
              onChange={(event) =>
                onChange({ expected: event.currentTarget.value })
              }
              placeholder={
                date ? "YYYY-MM-DD" : numeric ? "e.g. 10" : "Exact text"
              }
              required
              value={check.expected ?? ""}
            />
          </label>
        )}
        {numeric && (
          <label className={styles.field}>
            <span>
              Unit <small>Optional</small>
            </span>
            <input
              className="field-input"
              maxLength={workLimits.unit}
              onChange={(event) =>
                onChange({ unit: event.currentTarget.value })
              }
              placeholder="e.g. days"
              value={check.unit ?? ""}
            />
          </label>
        )}
      </div>
      <div className={styles.observations}>
        <label className={styles.field}>
          <span>Observed value</span>
          <input
            className="field-input"
            inputMode={numeric ? "decimal" : undefined}
            maxLength={workLimits.value}
            onChange={(event) => onFact({ value: event.currentTarget.value })}
            placeholder={valuePlaceholder}
            ref={firstObservation}
            value={fact?.value ?? ""}
          />
        </label>
        <label className={styles.field}>
          <span>Source</span>
          <input
            className="field-input"
            maxLength={workLimits.source}
            onChange={(event) => onFact({ source: event.currentTarget.value })}
            placeholder="Document, URL or reference"
            value={fact?.source ?? ""}
          />
        </label>
        {allowRemoval && (
          <Button
            aria-label={`Remove ${check.label.trim() || `check ${index + 1}`}`}
            onClick={onRemove}
            size="icon-sm"
            title="Remove check"
            type="button"
            variant="ghost"
          >
            <Trash2 aria-hidden="true" />
          </Button>
        )}
      </div>
    </fieldset>
  );
}

function ResultReading({
  reading,
  checkId,
}: {
  reading: Snapshot;
  checkId: string;
}) {
  const finding = reading.result.findings.find(
    (item) => item.checkId === checkId,
  );
  const fact = reading.facts.find((item) => item.checkId === checkId);
  const unit = reading.plan.checks.find((item) => item.id === checkId)?.unit;
  if (!finding) return <p className={styles.muted}>Check absent in this run</p>;
  return (
    <div className={styles.reading}>
      <StatusPill status={finding.status} />
      <p className={styles.reason}>{finding.reason}</p>
      {fact?.value && (
        <p className={styles.readingFact}>
          <strong>Observed</strong> {fact.value}
          {unit ? ` ${unit}` : ""}
        </p>
      )}
      {finding.source && (
        <p className={styles.readingFact}>
          <strong>Source</strong> {finding.source}
        </p>
      )}
    </div>
  );
}

function CheckResults({
  result,
  before,
  stale,
  headingRef,
}: {
  result: Snapshot;
  before?: Snapshot;
  stale: boolean;
  headingRef: Ref<HTMLHeadingElement>;
}) {
  const afterLabels = new Map(
    result.result.findings.map((finding) => [finding.checkId, finding.label]),
  );
  const allLabels = new Map(
    before?.result.findings.map((finding) => [finding.checkId, finding.label]),
  );
  for (const [id, label] of afterLabels) allLabels.set(id, label);
  const { counts } = result.result;
  return (
    <section className={styles.results} aria-labelledby="work-studio-results">
      <header className={styles.resultsHeading}>
        <div>
          <h3 id="work-studio-results" ref={headingRef} tabIndex={-1}>
            {before ? "Before and after" : "Check results"}
          </h3>
          <p aria-live="polite">
            {stale
              ? "Inputs changed. Run checks again to refresh the results."
              : `${counts.pass} passed · ${counts.attention} need attention · ${counts.missing} missing evidence`}
          </p>
        </div>
        <StatusPill status={result.result.status} />
      </header>
      <ul className={styles.findings}>
        {Array.from(allLabels, ([id, label]) => (
          <li key={id}>
            <h4>{label}</h4>
            {before ? (
              <div className={styles.comparison}>
                <div>
                  <p className={styles.comparisonLabel}>Before</p>
                  <ResultReading reading={before} checkId={id} />
                </div>
                <div>
                  <p className={styles.comparisonLabel}>After</p>
                  <ResultReading reading={result} checkId={id} />
                </div>
              </div>
            ) : (
              <ResultReading reading={result} checkId={id} />
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function CaseEditor({
  plan,
  facts,
  run,
  before,
  latest,
  version,
  example,
  busy,
  saving,
  retry,
  runError,
  dirty,
  changedAfterSave,
  tryingFacts,
  notice,
  saveError,
  saveConflict,
  goalRef,
  headingRef,
  resultsRef,
  onPlan,
  onFacts,
  onRun,
  onSave,
  onTry,
  onReuse,
  onOpenLatest,
}: {
  plan: WorkPlan;
  facts: WorkFact[];
  run?: Snapshot;
  before?: Snapshot;
  latest: boolean;
  version?: number;
  example?: string;
  busy: boolean;
  saving: boolean;
  retry: boolean;
  runError?: string;
  dirty: boolean;
  changedAfterSave: boolean;
  tryingFacts: boolean;
  notice?: string;
  saveError?: string;
  saveConflict: boolean;
  goalRef: Ref<HTMLInputElement>;
  headingRef: Ref<HTMLHeadingElement>;
  resultsRef: Ref<HTMLHeadingElement>;
  onPlan: (plan: WorkPlan) => void;
  onFacts: (facts: WorkFact[]) => void;
  onRun: () => void;
  onSave: () => void;
  onTry: (focus: () => void) => void;
  onReuse: () => void;
  onOpenLatest: () => void;
}) {
  const firstObservation = useRef<HTMLInputElement>(null);
  const readyToSave = run && !dirty && latest && changedAfterSave;
  const editDisabled = busy || retry || !latest;

  function changeCheck(id: string, patch: Partial<WorkCheck>) {
    onPlan({
      ...plan,
      checks: plan.checks.map((check) =>
        check.id === id ? { ...check, ...patch } : check,
      ),
    });
  }

  function changeFact(id: string, patch: Partial<WorkFact>) {
    const previous = facts.find((fact) => fact.checkId === id);
    const next = { checkId: id, value: "", source: "", ...previous, ...patch };
    onFacts(
      previous
        ? facts.map((fact) => (fact.checkId === id ? next : fact))
        : [...facts, next],
    );
  }

  return (
    <section
      aria-labelledby="work-studio-editor"
      className={styles.editor}
      id="work-studio-editor-panel"
    >
      <header className={styles.editorHeader}>
        <div>
          <h2 id="work-studio-editor" ref={headingRef} tabIndex={-1}>
            {version ? plan.name : "Build an evidence check"}
          </h2>
          {example && <p>Fictional example · {example}</p>}
          {version && (
            <p>
              Saved version {version}
              {latest ? "" : " · Earlier version"}
            </p>
          )}
        </div>
        {version && (
          <div className={styles.actions}>
            {!latest && (
              <Button
                type="button"
                variant="outline"
                onClick={onOpenLatest}
                disabled={busy}
              >
                Open latest version
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={onReuse}
              disabled={busy || retry}
            >
              <Plus aria-hidden="true" /> Reuse plan for a new case
            </Button>
          </div>
        )}
      </header>
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault();
          onRun();
        }}
      >
        <fieldset className={styles.fields} disabled={editDisabled}>
          <legend className="sr-only">Set up your evidence check</legend>
          <div className={styles.goalFields}>
            <label className={styles.field}>
              <span>Goal name</span>
              <input
                className="field-input"
                maxLength={workLimits.name}
                onChange={(event) =>
                  onPlan({ ...plan, name: event.currentTarget.value })
                }
                placeholder="e.g. Choose a printing supplier"
                ref={goalRef}
                required
                value={plan.name}
              />
            </label>
            <label className={styles.field}>
              <span>Question to answer</span>
              <textarea
                className="field-input"
                maxLength={workLimits.question}
                onChange={(event) =>
                  onPlan({ ...plan, question: event.currentTarget.value })
                }
                placeholder="e.g. Does this quote meet our project requirements?"
                required
                rows={2}
                value={plan.question}
              />
            </label>
          </div>
          <div className={styles.ruleHeading}>
            <div>
              <h3>Rules and observations</h3>
              <p>
                Give each rule an observed value and a source. A missing value
                or source is flagged in the results.
              </p>
            </div>
            {latest && (
              <Button
                disabled={plan.checks.length >= workLimits.checks}
                onClick={() =>
                  onPlan({
                    ...plan,
                    checks: [
                      ...plan.checks,
                      { id: crypto.randomUUID(), label: "", kind: "present" },
                    ],
                  })
                }
                size="sm"
                type="button"
                variant="outline"
              >
                <Plus aria-hidden="true" /> Add rule
              </Button>
            )}
          </div>
          <div className={styles.checkList}>
            {plan.checks.map((check, index) => (
              <EvidenceCard
                key={check.id}
                check={check}
                index={index}
                fact={facts.find((fact) => fact.checkId === check.id)}
                firstObservation={index === 0 ? firstObservation : undefined}
                allowRemoval={latest && plan.checks.length > 1}
                onChange={(patch) => changeCheck(check.id, patch)}
                onFact={(patch) => changeFact(check.id, patch)}
                onRemove={() => {
                  onPlan({
                    ...plan,
                    checks: plan.checks.filter((item) => item.id !== check.id),
                  });
                  onFacts(facts.filter((fact) => fact.checkId !== check.id));
                }}
              />
            ))}
          </div>
        </fieldset>
        {latest && (
          <div className={styles.runBar}>
            <div className={styles.actions}>
              <Button type="submit" disabled={editDisabled}>
                <Play aria-hidden="true" /> Run checks
              </Button>
              {run && (
                <Button
                  disabled={editDisabled}
                  type="button"
                  variant="outline"
                  onClick={() => onTry(() => firstObservation.current?.focus())}
                >
                  <FlaskConical aria-hidden="true" /> Try changed facts
                </Button>
              )}
            </div>
            {runError && (
              <p className={styles.error} role="alert">
                {runError}
              </p>
            )}
            {tryingFacts && !runError && (
              <p className={styles.hint}>
                <ArrowDown aria-hidden="true" size={14} /> Change an
                observation, then run checks to compare.
              </p>
            )}
          </div>
        )}
      </form>
      {run && (
        <CheckResults
          before={before}
          headingRef={resultsRef}
          result={run}
          stale={dirty}
        />
      )}
      {run && latest && (
        <footer className={styles.saveBar}>
          <p>
            {version
              ? changedAfterSave
                ? "Saving adds a version to the case history."
                : "Change a rule or observation and run checks to save a new version."
              : "Save the goal, observations and results to your private workspace."}
          </p>
          <Button
            type="button"
            disabled={busy || saveConflict || (!retry && !readyToSave)}
            onClick={onSave}
            variant="secondary"
          >
            <LockKeyhole aria-hidden="true" />
            {saving
              ? "Saving…"
              : retry
                ? "Retry same save"
                : version
                  ? "Save new version"
                  : "Save private case"}
          </Button>
        </footer>
      )}
      {saveError && (
        <div className={styles.saveFeedback}>
          <p className={styles.error} role="alert">
            {saveError}
          </p>
          {saveConflict && (
            <Button
              disabled={busy}
              onClick={onOpenLatest}
              size="sm"
              type="button"
              variant="outline"
            >
              Open latest version
            </Button>
          )}
        </div>
      )}
      {notice && (
        <p className={styles.saveMessage} role="status">
          {notice}
        </p>
      )}
    </section>
  );
}
