import { useState } from "react";
import { ArrowRight, FileText, GitCompareArrows } from "lucide-react";

import type {
  OutcomeAnalysis,
  OutcomeCheck,
  OutcomeEvidence,
  OutcomeInput,
  OutcomeOptionReview,
} from "@/lib/agent-outcomes/analysis";

import styles from "./outcome-studio.module.css";

export type EvidenceSnapshot = {
  input: OutcomeInput;
  analysis: OutcomeAnalysis;
};

const checkLabels: Record<OutcomeCheck["status"], string> = {
  met: "Met",
  unmet: "Unmet",
  missing: "Missing evidence",
  conflicting: "Conflict",
};

const recommendationLabels = {
  recommended: "Recommended",
  needs_evidence: "Needs evidence",
  no_match: "No eligible option",
  tie: "Tied options",
};

export function selectedOption(analysis: OutcomeAnalysis) {
  return analysis.options.find(
    ({ optionId }) => optionId === analysis.recommendation.optionId,
  );
}

function EvidenceQuote({
  evidence,
  text,
}: {
  evidence: OutcomeEvidence;
  text?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className={styles.evidence}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <FileText size={14} aria-hidden="true" /> {evidence.value}{" "}
        <span>· line {evidence.line}</span>
      </summary>
      {open && (
        <div className={styles.evidenceContent}>
          <strong>
            {evidence.sourceName} · line {evidence.line}
          </strong>
          <blockquote>{evidence.excerpt}</blockquote>
          <p>Source version (SHA-256)</p>
          <code>{evidence.sha256}</code>
          {text && (
            <>
              <p>Full source text</p>
              <ol
                className={styles.sourceLines}
                aria-label={`Source lines for ${evidence.sourceName}`}
              >
                {text.split(/\r\n?|\n/).map((line, index) => (
                  <li data-cited={index + 1 === evidence.line} key={index}>
                    {line || " "}
                  </li>
                ))}
              </ol>
            </>
          )}
        </div>
      )}
    </details>
  );
}

function OptionReview({
  option,
  input,
  recommended,
}: {
  option: OutcomeOptionReview;
  input: OutcomeInput;
  recommended: boolean;
}) {
  return (
    <article className={styles.optionReview} data-recommended={recommended}>
      <header>
        <h3>{option.name}</h3>
        <p>
          {recommended ? "Recommended · " : ""}
          {option.requiredMet
            ? "Requirements met"
            : "Requirements unresolved"}{" "}
          · {option.preferencesMet}{" "}
          {option.preferencesMet === 1 ? "preference met" : "preferences met"}
        </p>
      </header>
      <ul className={styles.checkList}>
        {option.checks.map((check) => (
          <li key={check.criterionId}>
            <div className={styles.checkHeading}>
              <strong>{check.label}</strong>
              <span className={styles.status} data-status={check.status}>
                {checkLabels[check.status]}
              </span>
            </div>
            <p>
              {check.required ? "Required" : "Preferred"} ·{" "}
              {check.operator.replaceAll("_", " ")} {check.target} {check.unit}
            </p>
            {check.status !== "met" && <p>{check.detail}</p>}
            {check.evidence.map((evidence) => (
              <EvidenceQuote
                evidence={evidence}
                key={`${evidence.sourceId}-${evidence.sha256}-${evidence.line}-${evidence.excerpt}`}
                text={
                  input.sources.find(({ id }) => id === evidence.sourceId)
                    ?.content
                }
              />
            ))}
          </li>
        ))}
      </ul>
    </article>
  );
}

export function OutcomeResults({
  snapshot,
  previous,
}: {
  snapshot: EvidenceSnapshot;
  previous?: EvidenceSnapshot;
}) {
  const { analysis, input } = snapshot;
  const choice = selectedOption(analysis);
  const before = previous && selectedOption(previous.analysis);
  const sourceIssues = analysis.sourceIssues;
  const changes = previous && analysis.sourceChanges;
  const previousStatus =
    previous && recommendationLabels[previous.analysis.recommendation.status];

  return (
    <>
      <div className={styles.decision}>
        <div>
          <p className={styles.caption}>
            {recommendationLabels[analysis.recommendation.status]}
          </p>
          {choice && <h3>{choice.name}</h3>}
          <p>{analysis.recommendation.reason}</p>
        </div>
        <details className={styles.planSteps}>
          <summary>Steps used for this comparison</summary>
          <ol>
            {analysis.plan.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </details>
      </div>
      {previous && (
        <div className={styles.change}>
          <h3>
            <GitCompareArrows size={17} aria-hidden="true" /> Comparison update
          </h3>
          <div className={styles.beforeAfter}>
            <div>
              <span>Before</span>
              <strong>{before?.name ?? previousStatus}</strong>
            </div>
            <ArrowRight size={19} aria-hidden="true" />
            <div>
              <span>After</span>
              <strong>
                {choice?.name ??
                  recommendationLabels[analysis.recommendation.status]}
              </strong>
            </div>
          </div>
          {analysis.decisionChange && <p>{analysis.decisionChange.reason}</p>}
          {changes && changes.length > 0 && (
            <ul className={styles.sourceChanges}>
              {changes.map((change) => (
                <li key={change.sourceId}>
                  <strong>
                    {change.current?.name ?? change.previous?.name}
                  </strong>{" "}
                  · {change.kind}
                </li>
              ))}
            </ul>
          )}
          <details className={styles.details}>
            <summary>Earlier comparison evidence</summary>
            <div className={styles.resultColumns}>
              {previous.analysis.options.map((option) => (
                <OptionReview
                  input={previous.input}
                  key={option.optionId}
                  option={option}
                  recommended={option.optionId === before?.optionId}
                />
              ))}
            </div>
          </details>
        </div>
      )}
      <div
        className={styles.resultColumns}
        aria-label="Current evidence by option"
      >
        {analysis.options.map((option) => (
          <OptionReview
            input={input}
            key={option.optionId}
            option={option}
            recommended={option.optionId === choice?.optionId}
          />
        ))}
      </div>
      {sourceIssues.length > 0 && (
        <div className={styles.notice}>
          <h3>Check these linked excerpts</h3>
          <ul>
            {sourceIssues.map((issue, index) => (
              <li key={index}>
                {input.sources.find(({ id }) => id === issue.sourceId)?.name ??
                  "Source"}{" "}
                · {issue.detail}
              </li>
            ))}
          </ul>
        </div>
      )}
      {choice && (
        <div className={styles.stack}>
          <h3>
            {previous?.analysis.draft.text !== analysis.draft.text && previous
              ? "Updated request draft"
              : "Request draft"}
          </h3>
          <pre className={styles.draft}>{analysis.draft.text}</pre>
        </div>
      )}
    </>
  );
}
