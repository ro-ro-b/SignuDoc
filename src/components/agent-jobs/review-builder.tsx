import { useEffect, useRef, useState } from "react";
import { Download, FlaskConical, Plus } from "lucide-react";
import {
  assembleReview,
  emptyReviewField,
  maxReviewFields,
  reviewTemplateJson,
  testReviewResponse,
  type ReviewBuilder as ReviewBuilderData,
  type ReviewField,
} from "@/lib/agent-workflows/review-builder";
import type { WorkflowDeclaration } from "@/lib/agent-workflows/definition";
import { sampleFieldLabel } from "@/lib/agent-workflows/sample-display";
import styles from "./request.module.css";

type TestResult =
  { kind: "busy" } | { kind: "pass" } | { kind: "fail"; message: string };

function downloadTemplate(workflow: WorkflowDeclaration) {
  const file = new Blob([reviewTemplateJson(workflow)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  const slug = workflow.definition.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 72);
  link.href = url;
  link.download = (slug || "signudoc-review") + ".json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ValueField({
  type,
  label,
  value,
  onChange,
}: {
  type: ReviewField["type"];
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className={styles.label}>
      {label}
      {type === "boolean" ? (
        <select
          value={value}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">Choose an answer</option>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      ) : (
        <input
          type={type === "number" ? "number" : "text"}
          step={type === "number" ? "any" : undefined}
          maxLength={type === "string" ? 4000 : undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </label>
  );
}

export function StructuredReviewBuilder({
  initial,
  replacing,
  onApply,
  onCancel,
}: {
  initial: ReviewBuilderData;
  replacing: boolean;
  onApply: (workflow: WorkflowDeclaration) => void;
  onCancel: () => void;
}) {
  const [builder, setBuilder] = useState(initial);
  const [workflow, setWorkflow] = useState<WorkflowDeclaration | null>(null);
  const [error, setError] = useState("");
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [result, setResult] = useState<TestResult | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const attempt = useRef(0);

  useEffect(() => {
    heading.current?.focus();
  }, [workflow]);

  function changeField(index: number, change: Partial<ReviewField>) {
    setBuilder((current) => ({
      ...current,
      fields: current.fields.map((field, position) =>
        position === index ? { ...field, ...change } : field,
      ),
    }));
  }

  function prepare() {
    try {
      setWorkflow(assembleReview(builder));
      setAnswers({});
      setResult(null);
      setError("");
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  async function runTest() {
    if (!workflow) return;
    const current = ++attempt.current;
    setResult({ kind: "busy" });
    try {
      await testReviewResponse(workflow, answers);
      if (current === attempt.current) setResult({ kind: "pass" });
    } catch (failure) {
      if (current === attempt.current)
        setResult({ kind: "fail", message: (failure as Error).message });
    }
  }

  function edit() {
    attempt.current++;
    setWorkflow(null);
    setResult(null);
  }

  return (
    <section
      className={styles.builder}
      aria-labelledby="structured-review-builder"
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement)
          event.preventDefault();
      }}
    >
      <div className={styles.sectionTitle}>
        <FlaskConical size={18} aria-hidden="true" />
        <h3 id="structured-review-builder" tabIndex={-1} ref={heading}>
          {workflow
            ? "Preview and test the review"
            : "Build a structured review"}
        </h3>
      </div>
      {workflow ? (
        <>
          <p className={styles.note}>
            Try the same response fields the recipient will see. The test runs
            in this browser using the job’s validation rules.
          </p>
          <dl className={styles.builderSummary}>
            <div>
              <dt>Review</dt>
              <dd>{workflow.definition.title}</dd>
            </div>
            <div>
              <dt>Evidence reference shared with the recipient</dt>
              <dd>{builder.source.trim()}</dd>
            </div>
            <div>
              <dt>Automatic checks</dt>
              <dd>{workflow.definition.assertions.length}</dd>
            </div>
          </dl>
          {workflow.definition.assertions.length > 0 && (
            <details className={styles.chat}>
              <summary>See the automatic checks</summary>
              <ul className={styles.builderChecks}>
                {workflow.definition.assertions.map((assertion) => {
                  const label = sampleFieldLabel(
                    workflow.definition.id,
                    assertion.output,
                  );
                  if (assertion.kind === "equals_literal") {
                    const expected =
                      typeof assertion.value === "boolean"
                        ? assertion.value
                          ? "Yes"
                          : "No"
                        : JSON.stringify(assertion.value);
                    return (
                      <li key={assertion.output}>
                        {label} must match {expected}.
                      </li>
                    );
                  }
                  if (assertion.kind === "subtract") {
                    return (
                      <li key={assertion.output}>
                        {label} must equal {workflow.inputs[assertion.minuend]}{" "}
                        minus {workflow.inputs[assertion.subtrahend]}.
                      </li>
                    );
                  }
                  return null;
                })}
              </ul>
            </details>
          )}
          {workflow.definition.outputs.map((field) => (
            <ValueField
              key={field.name}
              type={field.type}
              label={sampleFieldLabel(workflow.definition.id, field.name)}
              value={answers[field.name] ?? ""}
              onChange={(value) => {
                attempt.current++;
                setAnswers((previous) => ({
                  ...previous,
                  [field.name]: value,
                }));
                setResult(null);
              }}
            />
          ))}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.secondary}
              disabled={result?.kind === "busy"}
              onClick={() => void runTest()}
            >
              {result?.kind === "busy" ? "Testing response…" : "Test response"}
            </button>
            <button type="button" className={styles.textButton} onClick={edit}>
              Edit fields and checks
            </button>
          </div>
          {result?.kind === "pass" && (
            <>
              <p className={styles.testPass} role="status">
                Passed. The response meets the required field types and all
                automatic checks.
              </p>
              <button
                type="button"
                className={styles.secondary}
                onClick={() => downloadTemplate(workflow)}
              >
                <Download size={16} aria-hidden="true" /> Download review
                template JSON
              </button>
              <p className={styles.note}>
                The file includes the evidence reference, check inputs and
                expected values. Test answers stay in this browser session.
              </p>
            </>
          )}
          {result?.kind === "fail" && (
            <p className={styles.error} role="alert">
              Failed. {result.message}
            </p>
          )}
          {replacing && (
            <p className={styles.note}>
              Applying this review replaces the workflow currently attached to
              the draft.
            </p>
          )}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => onApply(workflow)}
            >
              {replacing ? "Replace attached workflow" : "Use this workflow"}
            </button>
            <button
              type="button"
              className={styles.secondary}
              onClick={onCancel}
            >
              Cancel builder
            </button>
          </div>
        </>
      ) : (
        <>
          <p className={styles.note}>
            Give the recipient a reference and tell them what to return. Add
            automatic checks for answers you can verify from known values.
          </p>
          <label className={styles.label}>
            Review title
            <input
              maxLength={120}
              value={builder.title}
              onChange={(event) =>
                setBuilder({ ...builder, title: event.target.value })
              }
            />
          </label>
          <label className={styles.label}>
            Document or evidence reference
            <input
              maxLength={1000}
              value={builder.source}
              onChange={(event) =>
                setBuilder({ ...builder, source: event.target.value })
              }
              placeholder="e.g. Quote QS-1048, original and revised PDFs"
            />
          </label>
          {builder.fields.map((field, index) => (
            <fieldset key={index} className={styles.builderField}>
              <legend>Response field {index + 1}</legend>
              <div className={styles.two}>
                <label className={styles.label}>
                  Field name
                  <input
                    value={field.name}
                    maxLength={48}
                    onChange={(event) =>
                      changeField(index, { name: event.target.value })
                    }
                    placeholder="e.g. Change in total cents"
                  />
                </label>
                <label className={styles.label}>
                  Answer type
                  <select
                    value={field.type}
                    onChange={(event) => {
                      const type = event.target.value as ReviewField["type"];
                      changeField(index, {
                        type,
                        expected: "",
                        check:
                          field.check === "difference" && type !== "number"
                            ? "manual"
                            : field.check,
                      });
                    }}
                  >
                    <option value="string">Text</option>
                    <option value="number">Number</option>
                    <option value="boolean">Yes or No</option>
                  </select>
                </label>
              </div>
              <label className={styles.label}>
                Check this answer
                <select
                  value={field.check}
                  onChange={(event) =>
                    changeField(index, {
                      check: event.target.value as ReviewField["check"],
                    })
                  }
                >
                  <option value="manual">Review manually</option>
                  <option value="exact">Matches an expected value</option>
                  {field.type === "number" && (
                    <option value="difference">
                      Matches the difference between two numbers
                    </option>
                  )}
                </select>
              </label>
              {field.check === "exact" && (
                <ValueField
                  type={field.type}
                  label="Expected value"
                  value={field.expected}
                  onChange={(expected) => changeField(index, { expected })}
                />
              )}
              {field.check === "difference" && (
                <div className={styles.two}>
                  <ValueField
                    type="number"
                    label="Starting number"
                    value={field.first}
                    onChange={(first) => changeField(index, { first })}
                  />
                  <ValueField
                    type="number"
                    label="Number to subtract"
                    value={field.second}
                    onChange={(second) => changeField(index, { second })}
                  />
                </div>
              )}
              {builder.fields.length > 1 && (
                <button
                  type="button"
                  className={styles.textButton}
                  aria-label={`Remove response field ${index + 1}`}
                  onClick={() =>
                    setBuilder((current) => ({
                      ...current,
                      fields: current.fields.filter(
                        (_, position) => position !== index,
                      ),
                    }))
                  }
                >
                  Remove field
                </button>
              )}
            </fieldset>
          ))}
          {builder.fields.length < maxReviewFields && (
            <button
              type="button"
              className={styles.secondary}
              onClick={() =>
                setBuilder((current) => ({
                  ...current,
                  fields: [...current.fields, emptyReviewField()],
                }))
              }
            >
              <Plus size={16} aria-hidden="true" /> Add response field
            </button>
          )}
          {error && (
            <p className={styles.error} role="alert">
              {error}
            </p>
          )}
          <div className={styles.actions}>
            <button type="button" className={styles.primary} onClick={prepare}>
              Preview and test
            </button>
            <button
              type="button"
              className={styles.secondary}
              onClick={onCancel}
            >
              Cancel builder
            </button>
          </div>
        </>
      )}
    </section>
  );
}
