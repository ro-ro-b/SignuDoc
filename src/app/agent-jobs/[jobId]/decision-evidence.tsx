"use client";

import { useState } from "react";
import {
  isSampleCurrencyField,
  sampleAmountMinor,
  sampleFieldLabel,
  sampleWorkflowValue,
} from "@/lib/agent-workflows/sample-display";
import type {
  WorkflowAssertion,
  WorkflowDeclaration,
} from "@/lib/agent-workflows/definition";
import type { JobRoom } from "@/lib/private-agent-room/protocol";
import {
  latestDelivery,
  workflowDeliveryOutputs,
} from "@/lib/private-agent-room/review";
import styles from "./room.module.css";

function Calculation({
  workflow,
  rule,
}: {
  workflow: WorkflowDeclaration;
  rule: Extract<WorkflowAssertion, { kind: "subtract" }>;
}) {
  const id = workflow.definition.id;
  const left = workflow.inputs[rule.minuend];
  const right = workflow.inputs[rule.subtrahend];
  const currency = isSampleCurrencyField(id, rule.minuend);
  const [input, setInput] = useState("");
  if (typeof left !== "number" || typeof right !== "number") return null;
  let preview: number | null = null;
  if (input.trim()) {
    try {
      const value = currency ? sampleAmountMinor(input) : Number(input);
      if (Number.isFinite(value) && Number.isFinite(value - right))
        preview = value - right;
    } catch {
      /* Incomplete currency input is expected while typing. */
    }
  }
  return (
    <div className={styles.scenario}>
      <p>
        <strong>{sampleFieldLabel(id, rule.output)}</strong> depends on{" "}
        {sampleFieldLabel(id, rule.minuend)} (
        {sampleWorkflowValue(id, rule.minuend, left)}) and{" "}
        {sampleFieldLabel(id, rule.subtrahend)} (
        {sampleWorkflowValue(id, rule.subtrahend, right)}).
      </p>
      <p>Check those two values against the source used for this delivery.</p>
      <label>
        Try a different {sampleFieldLabel(id, rule.minuend)}
        {currency && " (A$)"}
        <input
          type="number"
          step="any"
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
      </label>
      {input && (
        <p role="status">
          {preview === null ? (
            "Enter a valid amount."
          ) : (
            <>
              Preview for {sampleFieldLabel(id, rule.output)}{" "}
              <strong>{sampleWorkflowValue(id, rule.output, preview)}</strong>.
              Original calculation{" "}
              {sampleWorkflowValue(id, rule.output, left - right)}.
            </>
          )}
        </p>
      )}
    </div>
  );
}

export function DecisionEvidence({ room }: { room: JobRoom }) {
  const delivery = latestDelivery(room);
  const workflow = room.brief.workflow;
  const entries = delivery && workflowDeliveryOutputs(delivery);
  const outputs = new Map(entries ?? []);
  const rules = workflow?.definition.assertions ?? [];
  if (room.role !== "buyer" || !delivery) return null;
  return (
    <details className={styles.decisionEvidence}>
      <summary>What would change this?</summary>
      <p>
        Review the evidence behind <strong>{delivery.body.filename}</strong>.
        Trying a value here leaves the delivery and recorded decision intact.
      </p>
      {workflow &&
        rules.map((rule, index) => {
          if (rule.kind === "subtract")
            return <Calculation key={index} workflow={workflow} rule={rule} />;
          const id = workflow.definition.id;
          const reported = outputs.get(rule.output);
          const compared =
            rule.kind === "equals_literal"
              ? rule.value
              : workflow.inputs[rule.input];
          return (
            <p key={index}>
              <strong>{sampleFieldLabel(id, rule.output)}</strong>
              {reported !== undefined && (
                <>
                  {" "}
                  was reported as{" "}
                  {sampleWorkflowValue(id, rule.output, reported)}
                </>
              )}
              . The declared check requires it to{" "}
              {rule.kind === "different_from_input" ? "differ from" : "match"}{" "}
              {rule.kind === "equals_literal"
                ? "the expected value"
                : sampleFieldLabel(id, rule.input)}
              {compared !== undefined && (
                <>
                  {" "}
                  (
                  {sampleWorkflowValue(
                    id,
                    rule.kind === "equals_literal" ? rule.output : rule.input,
                    compared,
                  )}
                  )
                </>
              )}
              . Check the source for this value.
            </p>
          );
        })}
      {!rules.length && (
        <>
          <p>
            Compare the delivered file with the owner’s acceptance criteria.
          </p>
          <ul>
            {room.brief.criteria.map((criterion, i) => (
              <li key={i}>{criterion}</li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
