import { ShieldCheck } from "lucide-react";
import { DualText } from "@/components/layout/dual-wordmark";
import {
  sampleFieldLabel,
  sampleWorkflowValue,
} from "@/lib/agent-workflows/sample-display";
import type { RequestDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";
import styles from "./request.module.css";

export function JobInvitationPreview({
  draft,
  networkLabel,
  workspaceName,
  emailAvailable,
}: {
  draft: RequestDraft;
  networkLabel: string;
  workspaceName?: string;
  emailAvailable: boolean;
}) {
  const workflow = draft.workflow;
  const workflowId = workflow?.definition.id ?? "";
  const acceptanceCriteria = draft.criteria
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean);
  return (
    <>
      <div className={styles.preview}>
        <small>Private {networkLabel} invitation</small>
        <h2>{draft.title}</h2>
        <dl>
          <dt>From</dt>
          <dd>{workspaceName ?? "Your signed-in workspace"}</dd>
          <dt>To</dt>
          <dd>
            {draft.sellerName} · {draft.sellerEmail}
          </dd>
          <dt>Due</dt>
          <dd>{draft.deadline}</dd>
          <dt>Work</dt>
          <dd>
            {draft.pricing === "paid"
              ? "Request for a quote"
              : "Unpaid collaboration"}
          </dd>
        </dl>
        <h3>Brief</h3>
        <p>{draft.request}</p>
        <h3>Deliverable</h3>
        <p>{draft.deliverable}</p>
        <h3>Acceptance criteria ({acceptanceCriteria.length})</h3>
        <ul>
          {acceptanceCriteria.map((criterion, index) => (
            <li key={index}>{criterion}</li>
          ))}
        </ul>
      </div>
      <section aria-labelledby="request-preflight" className={styles.preflight}>
        <div className={styles.sectionTitle}>
          <ShieldCheck size={18} aria-hidden="true" />
          <h2 id="request-preflight">Before you share</h2>
        </div>
        <dl>
          <div>
            <dt>What the recipient can do</dt>
            <dd>
              {workflow
                ? "Claim the private link and submit structured findings for your review."
                : draft.pricing === "paid"
                  ? "Claim the private link and propose a quote for you to review."
                  : "Claim the private link and propose an A$0 offer. They can submit work once you accept the offer."}
            </dd>
          </div>
          <div>
            <dt>Invitation options</dt>
            <dd>
              {workspaceName === undefined
                ? "The workspace owner can confirm the available invitation options after signing in."
                : workflow
                  ? "Create a private link and share it directly with your reviewer."
                  : emailAvailable
                    ? `Create a private link to share directly or send it to ${draft.sellerEmail}.`
                    : "Create a private link to share directly. Email invitations are unavailable on this installation."}
            </dd>
          </div>
          {workflow && (
            <div>
              <dt>Structured workflow</dt>
              <dd>
                {workflow.definition.title}, revision{" "}
                {workflow.definition.revision ?? 1}.{" "}
                {workflow.definition.outputs.length} response fields and{" "}
                {workflow.definition.assertions.length} automatic checks.
                {workflow.receiptVisibility === "fingerprint" && (
                  <DualText>
                    {
                      " After accepting the review, you can separately record a public proof fingerprint on Dual."
                    }
                  </DualText>
                )}
                {workflow.receiptVisibility === "fingerprint" &&
                  networkLabel === "Mainnet" &&
                  " Mainnet proof recording may require a network fee review."}
              </dd>
            </div>
          )}
        </dl>
        {workflow && (
          <details className={styles.chat}>
            <summary>Preview workflow inputs and response fields</summary>
            <dl>
              {workflow.definition.inputs.map(({ name }) => (
                <div key={name}>
                  <dt>{sampleFieldLabel(workflowId, name)}</dt>
                  <dd>
                    {sampleWorkflowValue(
                      workflowId,
                      name,
                      workflow.inputs[name] ?? "Not supplied",
                    ) || "Blank"}
                  </dd>
                </div>
              ))}
            </dl>
            <h3>Requested response fields</h3>
            <ul>
              {workflow.definition.outputs.map(({ name, required }) => (
                <li key={name}>
                  {sampleFieldLabel(workflowId, name)}
                  {required === false ? " (optional)" : ""}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
    </>
  );
}
