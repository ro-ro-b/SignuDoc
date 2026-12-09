import { useState, type ReactNode } from "react";
import { Plus, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  OUTCOME_EVIDENCE_GUIDANCE,
  type OutcomeCriterion,
  type OutcomeInput,
  type OutcomeSource,
} from "@/lib/agent-outcomes/analysis";
import { outcomeActions } from "@/lib/agent-outcomes/contracts";
import { readOutcomeSourceFile } from "@/lib/agent-outcomes/source-file";

import styles from "./outcome-studio.module.css";

type SpendingLimit = NonNullable<OutcomeInput["spendingLimit"]>;
export type OutcomeEditorInput = Omit<OutcomeInput, "spendingLimit"> & {
  spendingLimit?: Omit<SpendingLimit, "amount"> & { amount: string };
};

export function editorFrom(input: OutcomeInput): OutcomeEditorInput {
  const { spendingLimit, ...rest } = input;
  return {
    ...rest,
    spendingLimit: spendingLimit
      ? { ...spendingLimit, amount: String(spendingLimit.amount) }
      : undefined,
  };
}

export function inputFrom(editor: OutcomeEditorInput): OutcomeInput {
  const { spendingLimit, ...rest } = editor;
  if (!spendingLimit) return rest;
  const { amount, currency, costLabel } = spendingLimit;
  const numeral = amount.trim();
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/.test(numeral)) {
    throw new Error("Enter a spending limit of zero or more.");
  }
  return {
    ...rest,
    spendingLimit: {
      amount: Number(numeral.replaceAll(",", "")),
      currency: currency.trim().toUpperCase(),
      costLabel: costLabel?.trim() || undefined,
    },
  };
}

const operators = {
  at_least: "At least",
  at_most: "At most",
  equals: "Equals",
  contains: "Contains",
} as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className={styles.field}>
      <span>{label}</span>
      {children}
    </label>
  );
}

function Remove({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      aria-label={label}
      onClick={onClick}
      size="icon-xs"
      type="button"
      variant="ghost"
    >
      <X aria-hidden="true" />
    </Button>
  );
}

function CriteriaEditor({ input, onChange }: EditorProps) {
  const editCriterion = (id: string, patch: Partial<OutcomeCriterion>) => {
    onChange({
      ...input,
      criteria: input.criteria.map((criterion) =>
        criterion.id === id ? { ...criterion, ...patch } : criterion,
      ),
    });
  };

  function removeCriterion(id: string) {
    onChange({
      ...input,
      criteria: input.criteria.filter((criterion) => criterion.id !== id),
      sources: input.sources.map((source) => ({
        ...source,
        facts: source.facts?.filter((fact) => fact.criterionId !== id),
      })),
    });
  }

  return (
    <div className={styles.stack}>
      <div>
        <h3>Comparison criteria</h3>
        <p>
          Require a match or count it as a preference. A comparison needs at
          least one requirement.
        </p>
      </div>
      {input.criteria.map((criterion, index) => (
        <div className={styles.entry} key={criterion.id}>
          <div className={styles.entryHeading}>
            <strong>{criterion.label || `Criterion ${index + 1}`}</strong>
            <Remove
              label={`Remove criterion ${criterion.label || index + 1}`}
              onClick={() => removeCriterion(criterion.id)}
            />
          </div>
          <div className={styles.grid}>
            <Field label="Criterion name">
              <Input
                maxLength={140}
                onChange={(event) =>
                  editCriterion(criterion.id, { label: event.target.value })
                }
                placeholder="Capacity"
                value={criterion.label}
              />
            </Field>
            <Field label="Check">
              <select
                onChange={(event) => {
                  const operator = event.target
                    .value as OutcomeCriterion["operator"];
                  editCriterion(criterion.id, {
                    operator,
                    unit: operator === "contains" ? undefined : criterion.unit,
                  });
                }}
                value={criterion.operator}
              >
                {Object.entries(operators).map(([operator, label]) => (
                  <option key={operator} value={operator}>
                    {label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Target">
              <Input
                maxLength={240}
                onChange={(event) =>
                  editCriterion(criterion.id, { target: event.target.value })
                }
                placeholder="120"
                value={criterion.target}
              />
            </Field>
            {criterion.operator !== "contains" && (
              <Field label="Unit (optional)">
                <Input
                  maxLength={40}
                  onChange={(event) =>
                    editCriterion(criterion.id, {
                      unit: event.target.value || undefined,
                    })
                  }
                  placeholder="people"
                  value={criterion.unit ?? ""}
                />
              </Field>
            )}
          </div>
          <label className={styles.check}>
            <input
              checked={criterion.required}
              onChange={(event) =>
                editCriterion(criterion.id, { required: event.target.checked })
              }
              type="checkbox"
            />
            Required
          </label>
        </div>
      ))}
      <div className={styles.actions}>
        <Button
          disabled={input.criteria.length >= 30}
          onClick={() =>
            onChange({
              ...input,
              criteria: [
                ...input.criteria,
                {
                  id: crypto.randomUUID(),
                  label: "",
                  operator: "equals",
                  target: "",
                  required: true,
                },
              ],
            })
          }
          size="sm"
          type="button"
          variant="outline"
        >
          <Plus aria-hidden="true" /> Add criterion
        </Button>
      </div>
    </div>
  );
}

function SourceEditor({
  source,
  input,
  onEdit,
  onImport,
  onRemove,
}: {
  source: OutcomeSource;
  input: OutcomeEditorInput;
  onEdit: (patch: Partial<OutcomeSource>) => void;
  onImport: (value: { name: string; content: string }) => void;
  onRemove: () => void;
}) {
  const [reading, setReading] = useState(false);
  const [fileError, setFileError] = useState("");
  const facts = source.facts ?? [];
  async function importFile(file: File) {
    setReading(true);
    setFileError("");
    try {
      onImport(await readOutcomeSourceFile(file));
    } catch (error) {
      setFileError(
        error instanceof Error
          ? error.message
          : "This source file could not be read.",
      );
    } finally {
      setReading(false);
    }
  }
  const criteria = input.criteria.map(({ id, label }) => ({ id, label }));
  if (input.spendingLimit)
    criteria.push({
      id: "spending-limit",
      label: input.spendingLimit.costLabel || "Cost (spending limit)",
    });
  const editFact = (index: number, patch: Partial<(typeof facts)[number]>) =>
    onEdit({
      facts: facts.map((fact, i) =>
        i === index ? { ...fact, ...patch } : fact,
      ),
    });

  return (
    <div className={styles.entry}>
      <div className={styles.entryHeading}>
        <strong>{source.name || "New source"}</strong>
        <Remove
          label={`Remove source ${source.name || "entry"}`}
          onClick={onRemove}
        />
      </div>
      <div className={styles.grid}>
        <Field label="Source name">
          <Input
            maxLength={140}
            onChange={(event) => onEdit({ name: event.target.value })}
            placeholder="Venue quote"
            value={source.name}
          />
        </Field>
        <Field label="Source applies to">
          <select
            onChange={(event) => onEdit({ optionId: event.target.value })}
            value={source.optionId}
          >
            {input.options.map((option, i) => (
              <option key={option.id} value={option.id}>
                {option.name || `Option ${i + 1}`}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Attach a PDF, text or Markdown file">
        <Input
          accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
          disabled={reading}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void importFile(file);
          }}
          type="file"
        />
      </Field>
      {reading && <p role="status">Reading source file…</p>}
      {fileError && (
        <p className={styles.error} role="alert">
          {fileError}
        </p>
      )}
      <Field label="Source text">
        <Textarea
          className={styles.sourceText}
          maxLength={30000}
          onChange={(event) => onEdit({ content: event.target.value })}
          placeholder={"Capacity: 120 people\nCost: 1,200 AUD"}
          rows={3}
          value={source.content}
        />
      </Field>
      <details className={styles.details}>
        <summary>
          Link exact excerpts{facts.length > 0 && ` (${facts.length})`}
        </summary>
        <p>
          When a source uses prose, point to a verbatim passage containing the
          value. Add a line number if the passage appears more than once.
        </p>
        {facts.map((fact, index) => (
          <div className={styles.entry} key={index}>
            <div className={styles.entryHeading}>
              <strong>Excerpt {index + 1}</strong>
              <Remove
                label={`Remove excerpt ${index + 1}`}
                onClick={() =>
                  onEdit({ facts: facts.filter((_, i) => i !== index) })
                }
              />
            </div>
            <div className={styles.grid}>
              <Field label="Criterion">
                <select
                  onChange={(event) =>
                    editFact(index, { criterionId: event.target.value })
                  }
                  value={fact.criterionId}
                >
                  {criteria.map(({ id, label }, i) => (
                    <option key={id} value={id}>
                      {label || `Criterion ${i + 1}`}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Value in passage">
                <Input
                  maxLength={500}
                  onChange={(event) =>
                    editFact(index, { value: event.target.value })
                  }
                  value={fact.value}
                />
              </Field>
              <Field label="Line number (optional)">
                <Input
                  min={1}
                  onChange={(event) =>
                    editFact(index, {
                      line: event.target.value
                        ? event.target.valueAsNumber
                        : undefined,
                    })
                  }
                  type="number"
                  value={fact.line ?? ""}
                />
              </Field>
            </div>
            <Field label="Verbatim passage">
              <Textarea
                maxLength={2500}
                onChange={(event) =>
                  editFact(index, { excerpt: event.target.value })
                }
                rows={2}
                value={fact.excerpt}
              />
            </Field>
          </div>
        ))}
        <div className={styles.actions}>
          <Button
            disabled={criteria.length === 0 || facts.length >= 50}
            onClick={() =>
              onEdit({
                facts: [
                  ...facts,
                  { criterionId: criteria[0].id, value: "", excerpt: "" },
                ],
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            <Plus aria-hidden="true" /> Add excerpt
          </Button>
        </div>
      </details>
    </div>
  );
}

type EditorProps = {
  input: OutcomeEditorInput;
  onChange: (value: OutcomeEditorInput) => void;
};

export function PlanEditor({ input, onChange }: EditorProps) {
  const spendingLimit = input.spendingLimit;
  function removeLimit() {
    onChange({
      ...input,
      spendingLimit: undefined,
      sources: input.sources.map((source) => ({
        ...source,
        facts: source.facts?.filter(
          (fact) => fact.criterionId !== "spending-limit",
        ),
      })),
    });
  }

  return (
    <>
      <div className={styles.grid}>
        <Field label="Requested action">
          <select
            onChange={(event) =>
              onChange({
                ...input,
                actionType: event.target.value as OutcomeInput["actionType"],
              })
            }
            value={input.actionType}
          >
            {Object.entries(outcomeActions).map(([action, label]) => (
              <option key={action} value={action}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="What should the draft request?">
          <Textarea
            className={styles.sourceText}
            maxLength={2000}
            onChange={(event) =>
              onChange({ ...input, deliverable: event.target.value })
            }
            rows={2}
            value={input.deliverable}
          />
        </Field>
      </div>
      {spendingLimit ? (
        <div className={styles.entry}>
          <div className={styles.entryHeading}>
            <h3>Spending limit</h3>
            <Remove label="Remove spending limit" onClick={removeLimit} />
          </div>
          <div className={styles.grid}>
            <Field label="Maximum amount">
              <Input
                inputMode="decimal"
                maxLength={25}
                onChange={(event) =>
                  onChange({
                    ...input,
                    spendingLimit: {
                      ...spendingLimit,
                      amount: event.target.value,
                    },
                  })
                }
                value={spendingLimit.amount}
              />
            </Field>
            <Field label="Currency">
              <Input
                maxLength={3}
                onChange={(event) =>
                  onChange({
                    ...input,
                    spendingLimit: {
                      ...spendingLimit,
                      currency: event.target.value,
                    },
                  })
                }
                placeholder="AUD"
                value={spendingLimit.currency}
              />
            </Field>
            <Field label="Cost label in sources">
              <Input
                maxLength={140}
                onChange={(event) =>
                  onChange({
                    ...input,
                    spendingLimit: {
                      ...spendingLimit,
                      costLabel: event.target.value,
                    },
                  })
                }
                placeholder="Cost"
                value={spendingLimit.costLabel ?? ""}
              />
            </Field>
          </div>
        </div>
      ) : (
        <div className={styles.actions}>
          <Button
            onClick={() =>
              onChange({
                ...input,
                spendingLimit: { amount: "", currency: "" },
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            <Plus aria-hidden="true" /> Add spending limit
          </Button>
        </div>
      )}
      <CriteriaEditor input={input} onChange={onChange} />
    </>
  );
}

export function SourcesEditor({
  input,
  onChange,
  onImport,
}: EditorProps & {
  onImport: (id: string, value: { name: string; content: string }) => void;
}) {
  const { options, sources } = input;
  return (
    <>
      <div className={styles.stack}>
        <div className={styles.grid}>
          {options.map((option, i) => (
            <div className={styles.optionEditor} key={option.id}>
              <Field label={`Option ${i + 1}`}>
                <Input
                  maxLength={140}
                  onChange={(event) =>
                    onChange({
                      ...input,
                      options: options.map((candidate) =>
                        candidate.id === option.id
                          ? { ...candidate, name: event.target.value }
                          : candidate,
                      ),
                    })
                  }
                  placeholder="Name the option"
                  value={option.name}
                />
              </Field>
              <Remove
                label={`Remove option ${option.name || i + 1} and its sources`}
                onClick={() =>
                  onChange({
                    ...input,
                    options: options.filter(({ id }) => id !== option.id),
                    sources: sources.filter(
                      ({ optionId }) => optionId !== option.id,
                    ),
                  })
                }
              />
            </div>
          ))}
        </div>
        <div className={styles.actions}>
          <Button
            disabled={options.length >= 24}
            onClick={() =>
              onChange({
                ...input,
                options: [...options, { id: crypto.randomUUID(), name: "" }],
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            <Plus aria-hidden="true" /> Add option
          </Button>
        </div>
      </div>
      <div className={styles.stack}>
        <div>
          <h3>Source text</h3>
          <p>
            Paste text you’re authorised to use. {OUTCOME_EVIDENCE_GUIDANCE}
          </p>
        </div>
        {sources.map((source) => (
          <SourceEditor
            input={input}
            key={source.id}
            onEdit={(patch) =>
              onChange({
                ...input,
                sources: sources.map((item) =>
                  item.id === source.id ? { ...item, ...patch } : item,
                ),
              })
            }
            onImport={(file) => onImport(source.id, file)}
            onRemove={() =>
              onChange({
                ...input,
                sources: sources.filter(({ id }) => source.id !== id),
              })
            }
            source={source}
          />
        ))}
        <div className={styles.actions}>
          <Button
            disabled={options.length === 0 || sources.length >= 36}
            onClick={() =>
              onChange({
                ...input,
                sources: [
                  ...sources,
                  {
                    id: crypto.randomUUID(),
                    name: "",
                    optionId:
                      options.find(
                        (option) =>
                          !sources.some(
                            (source) => source.optionId === option.id,
                          ),
                      )?.id ?? options[0].id,
                    content: "",
                  },
                ],
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            <Plus aria-hidden="true" /> Add source
          </Button>
          {options.length === 0 && (
            <p>Add a named option before adding its source.</p>
          )}
        </div>
      </div>
    </>
  );
}
