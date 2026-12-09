import { useState, type ChangeEvent, type ReactNode } from "react";
import { Check, Download } from "lucide-react";

import {
  sampleFieldLabel,
  sampleWorkflowValue,
} from "@/lib/agent-workflows/sample-display";
import {
  compareLocalDeliveryFile,
  buyerUrl,
  jsonRequest,
  savePrivateDownload,
} from "@/lib/private-agent-room/browser";
import type { JobEvent, JobRoom } from "@/lib/private-agent-room/protocol";
import {
  deliveryCorrection,
  deliveryHandoff,
  deliveryKey,
  jobRoomSections,
  receiptForDelivery,
  roomNextStep,
  workflowDeliveryOutputs,
} from "@/lib/private-agent-room/review";

import styles from "./room.module.css";

function focusSection(id: string) {
  const section = document.getElementById(id);
  section?.focus({ preventScroll: true });
  section?.scrollIntoView({ block: "start" });
}

export function JobNextStep({
  room,
  unanswered,
}: {
  room: JobRoom;
  unanswered: number;
}) {
  const next = roomNextStep(room);
  const target = next.target;
  const showQuestions =
    room.role === "buyer" && room.status !== "accepted" && unanswered > 0;
  return (
    <section className={styles.nextStep} aria-labelledby="job-next-step">
      <div>
        <p className={styles.role}>
          {room.role === "buyer" ? "Workspace owner" : "Seller"}
        </p>
        <h2 id="job-next-step">{next.title}</h2>
        <p>{next.description}</p>
      </div>
      {((target && next.action) || showQuestions) && (
        <div className={styles.nextLinks}>
          {target && next.action && (
            <button
              type="button"
              className={styles.primary}
              onClick={() => focusSection(target)}
            >
              {next.action}
            </button>
          )}
          {showQuestions && (
            <button
              type="button"
              onClick={() => focusSection(jobRoomSections.questions)}
            >
              {unanswered} unanswered{" "}
              {unanswered === 1 ? "question" : "questions"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}

export function CorrectionNotice({
  room,
  delivery,
}: {
  room: JobRoom;
  delivery: JobEvent | undefined;
}) {
  if (!delivery) return null;
  const correction = deliveryCorrection(room, delivery);
  if (!correction) return null;
  return (
    <div className={styles.correction}>
      <h3>Requested changes</h3>
      <p className={styles.prose}>{correction.body.text}</p>
      <time dateTime={new Date(correction.createdAt).toISOString()}>
        {new Date(correction.createdAt).toLocaleString()}
      </time>
    </div>
  );
}

function SignatureCheck({
  jobId,
  delivery,
}: {
  jobId: string;
  delivery: JobEvent;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState("");
  async function check() {
    setChecking(true);
    setResult("");
    try {
      const report = await jsonRequest<{
        jobId: string;
        deliveryId: string;
        sha256: string;
        sellerSignature: string;
        workflowChecks: number | null;
      }>(
        buyerUrl(jobId) +
          "?verifyDelivery=" +
          encodeURIComponent(delivery.requestId),
      );
      if (
        report.jobId !== jobId ||
        report.deliveryId !== delivery.requestId ||
        report.sha256 !== delivery.body.sha256 ||
        report.sellerSignature !== "verified"
      )
        throw Error("The returned evidence did not match this delivery.");
      setResult(
        "Stored file and seller signature verified." +
          (report.workflowChecks === null
            ? ""
            : " Workflow response fields validated. " +
              report.workflowChecks +
              " automatic checks passed."),
      );
    } catch (error) {
      setResult(
        error instanceof Error
          ? error.message
          : "The signature could not be checked.",
      );
    } finally {
      setChecking(false);
    }
  }
  return (
    <div>
      <button
        className={styles.file}
        type="button"
        disabled={checking}
        onClick={check}
      >
        {checking ? "Checking signature…" : "Verify seller signature"}
      </button>
      {result && <p role="status">{result}</p>}
    </div>
  );
}

export function DeliveryReview({
  room,
  delivery,
  verified,
  busy,
  network,
  download,
  decisions,
}: {
  room: JobRoom;
  delivery: JobEvent;
  verified: boolean;
  busy: boolean;
  network: "sandbox" | "mainnet";
  download?: () => void;
  decisions?: ReactNode;
}) {
  const [checked, setChecked] = useState<number[]>([]);
  const [checkingLocalFile, setCheckingLocalFile] = useState(false);
  const [comparison, setComparison] = useState<Awaited<
    ReturnType<typeof compareLocalDeliveryFile>
  > | null>(null);
  const [comparisonError, setComparisonError] = useState(false);
  const workflow = room.brief.workflow;
  const outputs = workflow ? workflowDeliveryOutputs(delivery) : null;
  const receipt = receiptForDelivery(room, delivery);
  const buyer = room.role === "buyer";
  const accepted = room.status === "accepted";
  const canDecide =
    buyer && room.status === "delivered" && !room.workflowReviewRevoked;
  const numberOfDeliveries = room.events.filter(
    (event) => event.kind === "deliver",
  ).length;
  function toggleCriterion(index: number, marked: boolean) {
    setChecked((previous) =>
      marked ? [...previous, index] : previous.filter((item) => item !== index),
    );
  }
  async function compareFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    event.currentTarget.value = "";
    setCheckingLocalFile(true);
    setComparison(null);
    setComparisonError(false);
    try {
      setComparison(
        await compareLocalDeliveryFile(file, {
          size: Number(delivery.body.size),
          sha256: String(delivery.body.sha256),
        }),
      );
    } catch {
      setComparisonError(true);
    } finally {
      setCheckingLocalFile(false);
    }
  }
  function downloadSummary() {
    savePrivateDownload(
      "signudoc-job-" + room.jobId + "-review-summary.json",
      new Blob(
        [
          JSON.stringify(
            deliveryHandoff({
              room,
              network,
              reviewedDelivery: deliveryKey(delivery),
              checkedCriteria: checked,
              fileVerified: verified,
              selectedFileMatched: comparison?.matched ?? null,
              exportedAt: new Date().toISOString(),
            }),
            null,
            2,
          ),
        ],
        { type: "application/json" },
      ),
    );
  }
  return (
    <section
      className={styles.panel}
      id={accepted ? undefined : jobRoomSections.delivery}
      aria-labelledby="job-delivery-title"
      tabIndex={-1}
    >
      <h2 id="job-delivery-title">
        {accepted
          ? "Delivery evidence"
          : canDecide
            ? "Delivery review"
            : "Latest delivery"}
      </h2>
      <div className={styles.deliveryFile}>
        <strong>{delivery.body.filename}</strong>
        <small>
          {Number(delivery.body.size).toLocaleString()} bytes
          {numberOfDeliveries > 1 && " · Revision " + numberOfDeliveries}
        </small>
        <details>
          <summary>Delivery fingerprint</summary>
          <code className={styles.hash}>{delivery.body.sha256}</code>
        </details>
        {download && (
          <button type="button" disabled={busy} onClick={download}>
            <Download size={15} aria-hidden="true" /> Download and verify file
          </button>
        )}
        {verified && (
          <p className={styles.verified} role="status">
            <Check size={15} aria-hidden="true" /> File bytes matched the
            recorded SHA-256
          </p>
        )}
        {buyer && <SignatureCheck jobId={room.jobId} delivery={delivery} />}
        <details className={styles.compareFile}>
          <summary>Compare a local file</summary>
          <label>
            Choose a file to check in this browser
            <input
              type="file"
              disabled={checkingLocalFile}
              onChange={(event) => void compareFile(event)}
            />
          </label>
          {checkingLocalFile && <p role="status">Checking file fingerprint…</p>}
          {comparisonError && (
            <p role="alert" className={styles.error}>
              The selected file could not be read.
            </p>
          )}
          {comparison && (
            <div
              className={comparison.matched ? styles.match : styles.mismatch}
              role="status"
            >
              <strong>
                {comparison.matched
                  ? "Matches the signed delivery"
                  : "Does not match the signed delivery"}
              </strong>
              <small>
                {comparison.filename} · {comparison.size.toLocaleString()} bytes
              </small>
              {comparison.sha256 === null && (
                <small>
                  The file exceeds the delivery size limit of 2 MiB.
                </small>
              )}
            </div>
          )}
        </details>
      </div>
      {workflow && outputs && (
        <div className={styles.submittedOutputs}>
          <h3>Submitted workflow result</h3>
          <p className={styles.muted}>
            SignuDoc checked these values against revision{" "}
            {workflow.definition.revision} of the declared workflow at
            submission.
          </p>
          {outputs.length > 0 && (
            <dl className={styles.details}>
              {workflow.definition.outputs.map(({ name }) => {
                const entry = outputs.find(([field]) => field === name);
                if (!entry) return null;
                return (
                  <div key={name}>
                    <dt>{sampleFieldLabel(workflow.definition.id, name)}</dt>
                    <dd>
                      {sampleWorkflowValue(
                        workflow.definition.id,
                        name,
                        entry[1],
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          )}
        </div>
      )}
      {buyer && room.status === "correction_requested" && (
        <CorrectionNotice room={room} delivery={delivery} />
      )}
      {canDecide && (
        <>
          <h3>Expected deliverable</h3>
          <p className={styles.prose}>{room.brief.deliverable}</p>
          <fieldset
            className={styles.checklist}
            aria-describedby="job-criteria-hint"
          >
            <legend>Acceptance criteria</legend>
            <p id="job-criteria-hint" className={styles.muted}>
              Mark each criterion as you check it. These marks are optional and
              stay in this browser session.
            </p>
            {room.brief.criteria.map((criterion, index) => (
              <label className={styles.criterion} key={index}>
                <input
                  type="checkbox"
                  checked={checked.includes(index)}
                  onChange={(event) =>
                    toggleCriterion(index, event.currentTarget.checked)
                  }
                />
                <span>{criterion}</span>
              </label>
            ))}
          </fieldset>
          {decisions}
        </>
      )}
      {receipt?.protocol === "signudoc.private-job.receipt.v1" && (
        <dl className={styles.receipt}>
          <div>
            <dt>Reviewer fee</dt>
            <dd>
              {receipt.quote.amountMinor === 0
                ? "No reviewer fee"
                : new Intl.NumberFormat("en-AU", {
                    style: "currency",
                    currency: receipt.quote.currency,
                    currencyDisplay: "code",
                  }).format(receipt.quote.amountMinor / 100)}
            </dd>
          </div>
          <div>
            <dt>Quote terms</dt>
            <dd className={styles.prose}>{receipt.quote.terms}</dd>
          </div>
        </dl>
      )}
      {buyer && (
        <div className={styles.review}>
          <button type="button" disabled={busy} onClick={downloadSummary}>
            Download review summary
          </button>
          <small className={styles.handoffHint}>
            The private summary includes recorded job evidence and this
            session’s checks. Share it with the original delivery file when an
            authorized reviewer needs it.
          </small>
        </div>
      )}
    </section>
  );
}
