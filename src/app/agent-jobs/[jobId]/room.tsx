"use client";

import { ItemProgress } from "@/components/workspace/progress/item-progress";
import { FileUses } from "@/components/document-use/file-uses";
import { AcceptedJobReferences } from "@/components/workspace/progress/accepted-job-references";
import { useProgressRead } from "@/components/workspace/progress/use-progress-read";
import { RetainedPdfArchive } from "@/components/workspace/retained-pdf-archive";
import { AcceptedDualReceipt } from "./accepted-dual-receipt";
import { ProductBrand } from "@/components/products/product-brand";
import {
  isSampleCurrencyField,
  sampleAmountMinor,
  sampleFieldLabel,
  sampleWorkflowValue,
} from "@/lib/agent-workflows/sample-display";
import type { ProgressView } from "@/lib/workspace-progress/display";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  CircleCheck,
  Download,
  FileSignature,
  FileText,
  LockKeyhole,
} from "lucide-react";
import {
  buyerUrl,
  connectPrivateSeller,
  downloadVerifiedFile,
  fileForDelivery,
  jsonRequest,
  openVerifiedFile,
  previewWithInvite,
  privateSeller,
  readVerifiedDeliveryFile,
  RoomHttpError,
  sellerAction,
  savePrivateDownload,
} from "@/lib/private-agent-room/browser";
import {
  validateWorkflowOutput,
  workflowSha256,
} from "@/lib/agent-workflows/definition";
import { acceptedWorkflowFields } from "@/lib/private-agent-room/accepted-workflow-fields";
import { canPreviewDelivery } from "@/lib/private-agent-room/delivery-preview";
import {
  statusLabels,
  type BuyerRequest,
  type JobEvent,
  type JobFile,
  type JobPreview,
  type JobRoom,
  type SellerRequest,
} from "@/lib/private-agent-room/protocol";
import {
  acceptedDelivery,
  deliveryKey,
  jobRoomSections,
  latestDelivery,
  receiptForDelivery,
} from "@/lib/private-agent-room/review";
import { AcceptedFileExcerpt } from "./accepted-file-excerpt";
import { AcceptedJobHistory, historyProgressAnchor } from "./accepted-job-history";
import { CorrectionNotice, DeliveryReview, JobNextStep } from "./delivery-review";
import { DecisionEvidence } from "./decision-evidence";
import styles from "./room.module.css";

type Device = NonNullable<Awaited<ReturnType<typeof privateSeller>>>;
type RoomResult = { room: JobRoom };
type Access = {
  room?: JobRoom;
  preview?: JobPreview;
  key?: Device;
  invite?: string;
};
const verificationAnchor = "job-verification";
const money = (minor: number) =>
  new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(
    minor / 100,
  );
const eventTitles: Partial<Record<JobEvent["kind"], string>> = {
  open: "Seller connected",
  ask: "Question",
  answer: "Answer",
  quote: "Quote submitted",
  accept_quote: "Quote accepted",
  deliver: "File delivered",
  request_correction: "Correction requested",
  accept_delivery: "File accepted",
  revoke_review_authority: "Workflow review authority revoked",
};
function dateLabel(value: string | number) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value))
    return new Intl.DateTimeFormat("en-AU", {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(new Date(value));
  return new Intl.DateTimeFormat("en-AU", {
    dateStyle: "long",
    timeStyle: "short",
  }).format(new Date(value));
}
function PrivateBrief({ job }: { job: JobPreview }) {
  const b = job.brief;
  const workflow = b.workflow;
  const workflowId = workflow?.definition.id ?? "";
  return (
    <section className={styles.panel} aria-labelledby="job-brief">
      <h2 id="job-brief">The request</h2>
      <p className={styles.prose}>{b.request}</p>
      <h3>What to deliver</h3>
      <p className={styles.prose}>{b.deliverable}</p>
      <h3>Acceptance criteria</h3>
      <ul>
        {b.criteria.map((c, i) => (
          <li key={i}>{c}</li>
        ))}
      </ul>
      <dl className={styles.details}>
        <div>
          <dt>Due</dt>
          <dd>{dateLabel(b.deadline)}</dd>
        </div>
        <div>
          <dt>Pricing</dt>
          <dd>
            {b.pricing === "paid" ? "Paid quote in AUD" : "Unpaid request"}
          </dd>
        </div>
        <div>
          <dt>Requester</dt>
          <dd>{b.requesterName}</dd>
        </div>
        <div>
          <dt>Invited seller</dt>
          <dd>
            {b.sellerName}
            <small>{b.sellerEmail} · nominated contact</small>
          </dd>
        </div>
      </dl>
      {workflow && (
        <>
          <h3>Declared workflow</h3>
          <p className={styles.prose}>
            {workflow.definition.title}. The seller supplies the declared
            result; SignuDoc checks it against this pinned definition and its
            assertions before review.
          </p>
          <details>
            <summary>Review inputs</summary>
            <dl className={styles.details}>
              {Object.entries(workflow.inputs).map(([field, value]) => (
                <div key={field}>
                  <dt>{sampleFieldLabel(workflowId, field)}</dt>
                  <dd className={styles.hash}>{sampleWorkflowValue(workflowId, field, value)}</dd>
                </div>
              ))}
            </dl>
          </details>
          <ul>
            {workflow.definition.outputs.map((output) => (
              <li key={output.name}>
                {sampleFieldLabel(workflowId, output.name)}
                {isSampleCurrencyField(workflowId, output.name) &&
                output.type === "number"
                  ? " (AUD)"
                  : ""}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
function JobActivity({
  room,
  busy,
  refresh,
  download,
}: {
  room: JobRoom;
  busy: boolean;
  refresh: () => void;
  download: (event: JobEvent) => void;
}) {
  return (
    <section className={styles.panel} id={jobRoomSections.activity} tabIndex={-1}>
      <div className={styles.heading}>
        <h2>Job activity</h2>
        <button
          className={styles.quiet}
          disabled={busy}
          onClick={refresh}
        >
          Refresh
        </button>
      </div>
      {room.events.length === 0 ? (
        <p>No activity yet.</p>
      ) : (
        <ol className={styles.timeline}>
          {room.events
            .slice()
            .reverse()
            .map((e) => (
              <li key={e.requestId}>
                <strong>{eventTitles[e.kind]}</strong>
                <small>
                  {e.actor === "buyer"
                    ? "Buyer workspace"
                    : e.actor === "policy"
                      ? "Repeat approval"
                      : room.brief.sellerName}{" "}
                  · {new Date(e.createdAt).toLocaleString()}
                </small>
                {e.kind === "answer" && (
                  <p className={styles.muted}>
                    Reply to “
                    {String(
                      room.events.find(
                        (q) => q.requestId === e.body.questionId,
                      )?.body.text ?? "Question",
                    )}
                    ”
                  </p>
                )}
                {e.body.text && (
                  <p className={styles.prose}>{e.body.text}</p>
                )}
                {e.kind === "quote" && (
                  <p>
                    {money(Number(e.body.amountMinor))} ·{" "}
                    {e.body.terms}
                  </p>
                )}
                {e.kind === "deliver" && (
                  <button
                    className={styles.file}
                    disabled={busy}
                    onClick={() => download(e)}
                  >
                    <Download size={15} aria-hidden="true" />
                    {e.body.filename}
                  </button>
                )}
              </li>
            ))}
        </ol>
      )}
    </section>
  );
}
function takeForm(e: FormEvent<HTMLFormElement>) {
  e.preventDefault();
  return new FormData(e.currentTarget);
}
function textOf(form: FormData, name: string) {
  return String(form.get(name) ?? "").trim();
}

export function PrivateRoom({
  agentsProduct = false,
  usageWorkspaceId,
  jobId,
  sandboxProof,
  initialProgress,
  signInHref = "/workspace/start?mode=sign-in&next=agent-jobs",
}: {
  agentsProduct?: boolean;
  usageWorkspaceId?: string;
  jobId: string;
  sandboxProof: boolean;
  initialProgress?: ProgressView;
  signInHref?: string;
}) {
  const [access, setAccess] = useState<Access>({});
  const [error, setError] = useState("");
  const [feeReview, setFeeReview] = useState<{digest: string; fingerprint: string; organization: string} | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [verified, setVerified] = useState<Set<string>>(() => new Set());
  const [revision, setRevision] = useState(0);
  const [openedVerification, setOpenedVerification] = useState(false);
  const loadedRole = access.room?.role;
  const isAccepted = access.room?.status === "accepted";
  const acceptedRoom = isAccepted ? access.room : undefined;
  const focusAcceptedResult = useRef(false);
  useEffect(() => {
    if (!loadedRole) return;

    function focusSection(target: string) {
      const historyLink =
        isAccepted &&
        (target === historyProgressAnchor || target === jobRoomSections.activity);
      const buyerLink =
        loadedRole === "buyer" &&
        (agentsProduct || isAccepted) &&
        Object.values(jobRoomSections).some((section) => section === target);
      if (!historyLink && !buyerLink) return;

      const legacyMap =
        historyLink &&
        target === historyProgressAnchor &&
        loadedRole === "buyer" &&
        initialProgress === "map";
      const section =
        (legacyMap ? document.getElementById(verificationAnchor) : null) ??
        document.getElementById(target);
      let disclosure = section?.closest("details");
      while (disclosure) {
        disclosure.open = true;
        disclosure = disclosure.parentElement?.closest("details");
      }
      const focusTarget =
        section instanceof HTMLDetailsElement
          ? section.querySelector("summary")
          : section;
      focusTarget?.focus({ preventScroll: true });
      focusTarget?.scrollIntoView({ block: "start" });
    }

    function focusHash() {
      focusSection(window.location.hash.slice(1));
    }

    const target =
      isAccepted && focusAcceptedResult.current
        ? jobRoomSections.delivery
        : window.location.hash.slice(1);
    focusAcceptedResult.current = false;
    focusSection(target);
    if (isAccepted) {
      window.addEventListener("hashchange", focusHash);
      return () => window.removeEventListener("hashchange", focusHash);
    }
  }, [agentsProduct, initialProgress, isAccepted, loadedRole]);
  const load = useCallback(async (): Promise<Access> => {
    const invite =
      new URLSearchParams(window.location.hash.slice(1)).get("invite") ??
      undefined;
    if (!invite && window.location.hash !== "#seller") {
      try {
        const { room } = await jsonRequest<RoomResult>(buyerUrl(jobId));
        return { room };
      } catch (e) {
        if (
          !(e instanceof RoomHttpError) ||
          ![401, 403, 404].includes(e.status)
        )
          throw e;
      }
    }
    const key = await privateSeller().catch(() => null);
    if (key) {
      try {
        const { room } = await sellerAction<RoomResult>(
          jobId,
          key,
          "read",
          {},
          null,
        );
        return { room, key };
      } catch (e) {
        if (!(e instanceof RoomHttpError) || e.status !== 404) throw e;
      }
    }
    if (invite) {
      const { preview } = await previewWithInvite<{ preview: JobPreview }>(
        jobId,
        invite,
      );
      return { preview, invite };
    }
    throw Error(
      "Sign in to the buyer workspace, or open the seller invitation using the device that connected to this job.",
    );
  }, [jobId]);
  useEffect(() => {
    let current = true;
    load()
      .then((value) => {
        if (current) {
          setAccess(value);
          setError("");
        }
      })
      .catch((e) => {
        if (current) {
          setAccess({});
          setError(
            e instanceof Error
              ? e.message
              : "This private job could not be opened.",
          );
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [load, revision]);
  const room = access.room,
    job = room ?? access.preview;
  const title = job?.brief.title ?? "Private job";
  const acceptedTitle = isAccepted
    ? /^([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+)\s+\|\s+(\S[\s\S]*)$/.exec(title)
    : null;
  const workflow = job?.brief.workflow;
  const workflowId = workflow?.definition.id ?? "";
  const reviewActive = !room?.workflowReviewRevoked;
  const buyer = room?.role === "buyer";
  const latestQuote = room?.events.find(
    (event) => event.requestId === room.latestQuoteId,
  );
  const latestFile = room && latestDelivery(room);
  const acceptedFile = acceptedRoom
    ? acceptedDelivery(acceptedRoom) ?? undefined
    : undefined;
  const submittedBy = acceptedRoom?.brief.sellerName?.trim();
  const acceptedReceipt =
    acceptedRoom && acceptedFile
      ? receiptForDelivery(acceptedRoom, acceptedFile)
      : null;
  const canOpenAcceptedFile =
    !!acceptedReceipt && canPreviewDelivery(acceptedReceipt.delivery.filename);
  const workflowReceipt =
    acceptedReceipt?.protocol === "signudoc.private-job.workflow-receipt.v1"
      ? acceptedReceipt
      : null;
  const acceptedWorkflow = workflowReceipt?.workflow;
  const showDualReceipt = agentsProduct && sandboxProof && !!acceptedRoom;
  const acceptedProgress = useProgressRead({
    id: jobId,
    kind: "job",
    network: sandboxProof ? "sandbox" : "mainnet",
    source: access,
    enabled: !!acceptedRoom && buyer && (showDualReceipt || openedVerification),
  });
  const outcomeFields = workflowReceipt
    ? acceptedWorkflowFields(workflowReceipt.delivery.outputs)
    : [];
  const currentDeliveryVerified = !!latestFile && verified.has(deliveryKey(latestFile));
  const pendingQuestions =
    room?.events.filter(
      (e) =>
        e.kind === "ask" &&
        !room.events.some(
          (other) =>
            other.kind === "answer" && other.body.questionId === e.requestId,
        ),
    ) ?? [];
  async function perform(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      await work();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The room could not save that action.",
      );
    } finally {
      setBusy(false);
    }
  }
  function changeRoom(next: JobRoom) {
    setAccess((prev) => ({ ...prev, room: next }));
  }
  async function connect() {
    if (!access.invite) return;
    const key = await connectPrivateSeller();
    const { room: next } = await sellerAction<RoomResult>(
      jobId,
      key,
      "open",
      {},
      null,
      access.invite,
    );
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search + "#seller",
    );
    setAccess({ key, room: next });
    setNotice("This device is connected to the private job.");
  }
  async function sellerWrite(
    operation: SellerRequest["operation"],
    body: Record<string, unknown>,
  ) {
    if (!room || !access.key) throw Error("Connect the seller device first.");
    const { room: next } = await sellerAction<RoomResult>(
      jobId,
      access.key,
      operation,
      body,
      room.version,
    );
    changeRoom(next);
    setNotice("Saved to job activity.");
  }
  async function buyerWrite(
    operation: BuyerRequest["operation"],
    body: Record<string, unknown>,
  ) {
    if (!room) throw Error("Open the buyer workspace first.");
    const { room: next } = await jsonRequest<RoomResult>(buyerUrl(jobId), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operation,
        body,
        expectedVersion: room.version,
        requestId: crypto.randomUUID(),
      }),
    });
    if (operation === "accept_delivery" && next.status === "accepted") {
      focusAcceptedResult.current = true;
    } else {
      setNotice("Saved to job activity.");
    }
    changeRoom(next);
  }
  async function showDeliveryFile(event: JobEvent, previewFile: boolean) {
    const disposition = await openVerifiedFile(
      () => readVerifiedDeliveryFile(jobId, event, access.key),
      previewFile,
    );
    setVerified((previous) => new Set(previous).add(deliveryKey(event)));
    setNotice(
      disposition === "opened"
        ? "File opened. It matches the recorded fingerprint."
        : "File downloaded. It matches the recorded fingerprint.",
    );
  }
  async function getFile(event: JobEvent) {
    const file = buyer
      ? await jsonRequest<JobFile>(
          buyerUrl(jobId) + "?file=" + encodeURIComponent(event.requestId),
        )
      : await sellerAction<JobFile>(
          jobId,
          access.key!,
          "read_file",
          { deliveryId: event.requestId },
          null,
        );
    await downloadVerifiedFile(file, String(event.body.sha256));
    setVerified((previous) => new Set(previous).add(deliveryKey(event)));
    setNotice("Downloaded file verified against the seller's signed SHA-256.");
  }
  async function workflowDelivery(form: FormData) {
    if (!workflow) throw Error("This job has no workflow.");
    const outputs: Record<string, string | number | boolean> = {};
    for (const field of workflow.definition.outputs) {
      const value = form.get("output_" + field.name);
      if (typeof value !== "string" || value === "") continue;
      outputs[field.name] =
        field.type === "number"
          ? isSampleCurrencyField(workflow.definition.id, field.name)
            ? sampleAmountMinor(value)
            : Number(value)
          : field.type === "boolean"
            ? value === "true"
            : value;
    }
    const envelope = {
      workflowSha256: await workflowSha256(workflow),
      outputs,
    };
    await validateWorkflowOutput(workflow, envelope);
    const file = new File(
      [JSON.stringify(envelope, null, 2)],
      "workflow-output.json",
      { type: "application/json" },
    );
    await sellerWrite("deliver", await fileForDelivery(file));
  }
  async function recordWorkflowProof(digest?: string) {
    const response = await fetch(buyerUrl(jobId) + "/proof", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(digest ? {feeDigest: digest} : {}),
    }).finally(() => {
      if (showDualReceipt) acceptedProgress.refresh();
    });
    const value = await response.json().catch(() => null);
    if (response.ok && value?.feeReview) { setFeeReview(value.feeReview); return; }
    setFeeReview(null);
    if (!response.ok || !value?.proof)
      throw Error(
        value?.error ??
          "SignuDoc could not record the Dual acceptance proof. Refresh to reconcile before retrying.",
      );
    setRevision((value) => value + 1);
    savePrivateDownload(
      "signudoc-workflow-" + jobId + "-acceptance-proof.json",
      new Blob([JSON.stringify(value.proof, null, 2)], {
        type: "application/json",
      }),
    );
    setNotice(
      "Acceptance proof downloaded. Give this private proof and the original delivery JSON to an independent verifier.",
    );
  }
  function refresh() {
    setLoading(true);
    setNotice("");
    setRevision((n) => n + 1);
  }
  const deliveryDecisions = latestFile && buyer && reviewActive && room?.status === "delivered" && (
    <div className={styles.review}>
      <p>
        {agentsProduct
          ? currentDeliveryVerified
            ? "Record your decision after checking the file against the brief."
            : "Download and verify this delivery to enable a decision."
          : "Download and review this file before recording your decision."}
      </p>
      <button
        type="button"
        className={styles.primary}
        disabled={busy || !currentDeliveryVerified}
        onClick={() =>
          void perform(() =>
            buyerWrite("accept_delivery", {
              deliveryId: latestFile.requestId,
              sha256: latestFile.body.sha256,
            }),
          )
        }
      >
        Accept this file
      </button>
      {(!workflow || workflow.definition.allowCorrections) && (
        <form
          key={deliveryKey(latestFile)}
          onSubmit={(e) => {
            const f = takeForm(e);
            void perform(() =>
              buyerWrite("request_correction", {
                deliveryId: latestFile.requestId,
                sha256: latestFile.body.sha256,
                text: textOf(f, "text"),
              }),
            );
          }}
        >
          <label>
            Changes needed
            <textarea name="text" maxLength={2000} required />
          </label>
          <button disabled={busy || !currentDeliveryVerified}>
            Request a correction
          </button>
        </form>
      )}
    </div>
  );
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div className={styles.bar}>
          {agentsProduct ? (
            <ProductBrand app="agents" mainnet={!sandboxProof} />
          ) : (
            <span className={styles.brand}>
              <FileSignature size={20} />
              SignuDoc
            </span>
          )}
          <span>
            <LockKeyhole size={14} />
            Private job · {sandboxProof ? "Sandbox" : "Mainnet"}
          </span>
        </div>
      </header>
      <div className={styles.wrap}>
        {buyer && (
          <Link className={styles.back} href="/workspace/agent-jobs">
            <ArrowLeft size={15} /> Workspace jobs
          </Link>
        )}
        <div className={styles.intro}>
          <div>
            <h1>{acceptedTitle?.[2] ?? title}</h1>
            {acceptedTitle && (
              <small className={styles.jobReference}>
                Job reference {acceptedTitle[1]}
              </small>
            )}
            {job && !acceptedRoom && (
              <p>
                Requested from the <strong>{job.workspaceName}</strong>{" "}
                workspace.
              </p>
            )}
          </div>
          {room && !acceptedRoom && (
            <span className={styles.status}>{statusLabels[room.status]}</span>
          )}
        </div>
        {acceptedRoom && (
          <section
            className={[styles.panel, styles.acceptedResult, showDualReceipt ? styles.resultWithNetwork : ""].join(" ")}
            id={jobRoomSections.delivery}
            aria-labelledby="accepted-result-title"
            tabIndex={-1}
          >
            <div className={styles.resultContent}>
              <h2 id="accepted-result-title">
                <CircleCheck size={22} aria-hidden="true" /> Delivery accepted
              </h2>
              {acceptedReceipt && acceptedFile ? (
                <>
                  <p className={styles.acceptedMetadata}>
                    The owner of{" "}
                    <strong>{acceptedReceipt.acceptance.workspaceName}</strong>{" "}
                    accepted this delivery on{" "}
                    <time dateTime={new Date(acceptedReceipt.acceptance.acceptedAt).toISOString()}>
                      {dateLabel(acceptedReceipt.acceptance.acceptedAt)}
                    </time>
                    .
                  </p>
                  {outcomeFields.length > 0 && acceptedWorkflow && (
                    <>
                      <h3 className={styles.outcomeLabel}>
                        {submittedBy
                          ? `Result submitted by ${submittedBy}`
                          : "Submitted result"}
                      </h3>
                      <dl className={styles.outcomeFields}>
                        {outcomeFields.map(([field, value]) => (
                          <div key={field}>
                            <dt>
                              {sampleFieldLabel(acceptedWorkflow.definition.id, field)}
                            </dt>
                            <dd className={styles.prose}>
                              {typeof value === "boolean"
                                ? value ? "Yes" : "No"
                                : sampleWorkflowValue(
                                    acceptedWorkflow.definition.id,
                                    field,
                                    value,
                                  )}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </>
                  )}
                  {!acceptedRoom.brief.workflow && (
                    <AcceptedFileExcerpt room={acceptedRoom} sellerKey={access.key} />
                  )}
                  <p
                    className={styles.acceptedFilename}
                    id="accepted-delivery-filename"
                  >
                    <FileText size={18} aria-hidden="true" />
                    <strong>{acceptedReceipt.delivery.filename}</strong>
                  </p>
                  {buyer && usageWorkspaceId && <FileUses key={usageWorkspaceId + acceptedReceipt.delivery.sha256}
                    workspaceId={usageWorkspaceId} sha256={acceptedReceipt.delivery.sha256} receivingDesk="/workspace/receiving-desk" />}
                  <div className={styles.receiptActions}>
                    <button
                      type="button"
                      className={styles.primary}
                      disabled={busy}
                      aria-describedby="accepted-delivery-filename"
                      onClick={() =>
                        void perform(() =>
                          showDeliveryFile(acceptedFile, canOpenAcceptedFile),
                        )
                      }
                    >
                      {canOpenAcceptedFile ? (
                        <>
                          <FileText size={15} aria-hidden="true" /> Open delivery file
                        </>
                      ) : (
                        <>
                          <Download size={15} aria-hidden="true" /> Download delivery file
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      aria-describedby="private-acceptance-receipt"
                      onClick={() =>
                        void perform(async () => {
                          savePrivateDownload(
                            "signudoc-job-" + acceptedRoom.jobId + "-receipt.json",
                            new Blob([JSON.stringify(acceptedReceipt, null, 2)], {
                              type: "application/json",
                            }),
                          );
                          setNotice("Private receipt downloaded.");
                        })
                      }
                    >
                      <Download size={15} aria-hidden="true" /> Download private receipt
                    </button>
                  </div>
                  <p
                    className={styles.receiptDescription}
                    id="private-acceptance-receipt"
                  >
                    The private receipt records which file the owner accepted,
                    when they accepted it, and the file’s fingerprint.
                  </p>
                </>
              ) : (
                <p>The accepted file and receipt are currently unavailable.</p>
              )}
            </div>
            {agentsProduct && sandboxProof && buyer && acceptedReceipt && /\.pdf$/i.test(acceptedReceipt.delivery.filename) && (
              <RetainedPdfArchive
                endpoint={`/api/private-agent-jobs/${encodeURIComponent(jobId)}/archive`}
                filename={acceptedReceipt.delivery.filename}
              />
            )}
            {showDualReceipt && (
              <AcceptedDualReceipt
                receipt={acceptedReceipt}
                buyer={buyer}
                progress={acceptedProgress}
              />
            )}
          </section>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {loading && !job && <p role="status">Opening private job…</p>}
        {!loading && !job && (
          <div className={styles.links}>
            <Link href={signInHref}>
              Sign in to workspace
            </Link>
            <button type="button" onClick={refresh}>
              Try again
            </button>
          </div>
        )}
        {!acceptedRoom && agentsProduct && room && (
          <JobNextStep room={room} unanswered={pendingQuestions.length} />
        )}
        {!acceptedRoom && agentsProduct && sandboxProof && buyer && room && <DecisionEvidence key={room.jobId + ":" + room.latestDeliveryId} room={room} />}
        {!acceptedRoom && buyer && room && <div className="mb-5"><ItemProgress kind="job" id={jobId} network={sandboxProof ? "sandbox" : "mainnet"} source={room} initialView={initialProgress} /></div>}
        {acceptedRoom ? (
          <div className={styles.acceptedDetails}>
            {(acceptedFile || buyer) && (
              <details
                className={styles.disclosure}
                onToggle={(event) => {
                  if (event.currentTarget.open) setOpenedVerification(true);
                }}
              >
                <summary id={verificationAnchor}>Verify the delivery</summary>
                <div className={styles.disclosureContent}>
                  {buyer && openedVerification && (
                    <AcceptedJobReferences
                      progress={acceptedProgress}
                      network={sandboxProof ? "sandbox" : "mainnet"}
                      initialView={initialProgress}
                    />
                  )}
                  {acceptedFile && (
                    <DeliveryReview
                      key={acceptedRoom.role + ":" + deliveryKey(acceptedFile)}
                      room={acceptedRoom}
                      delivery={acceptedFile}
                      busy={busy}
                      verified={verified.has(deliveryKey(acceptedFile))}
                      network={sandboxProof ? "sandbox" : "mainnet"}
                    />
                  )}
                  {acceptedFile && agentsProduct && sandboxProof && buyer && (
                    <DecisionEvidence room={acceptedRoom} />
                  )}
                </div>
              </details>
            )}
            <AcceptedJobHistory
              room={acceptedRoom}
              showDualReceipt={showDualReceipt}
              busy={busy || loading}
              download={(event) => void perform(() => showDeliveryFile(event, false))}
            />
            <details className={styles.disclosure}>
              <summary>Original request</summary>
              <div className={styles.disclosureContent}>
                <PrivateBrief job={acceptedRoom} />
              </div>
            </details>
            {buyer && acceptedReceipt && (
              acceptedWorkflow ? (
                <details className={styles.disclosure}>
                  <summary>Record or recover the Dual proof</summary>
                  <div className={styles.disclosureContent}>
                    <section className={styles.panel} id={jobRoomSections.proof} tabIndex={-1}>
                      <h2><DualText>Record acceptance on Dual</DualText></h2>
                      <p>
                        {dualLabel(acceptedWorkflow.receiptVisibility === "fingerprint"
                          ? "Dual will publish one fingerprint. Anyone can see the issuer wallet, time and mint history. Keep the downloaded receipt and signed answer together to verify the acceptance."
                          : "Record the accepted answer in Dual Sandbox and download its proof.")}{" "}
                        If the connection drops, reopen this job to recover the same receipt.
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void perform(() => recordWorkflowProof(feeReview?.digest))}
                      >
                        {sandboxProof
                          ? dualLabel("Record acceptance on Dual")
                          : feeReview ? "Approve Mainnet fees" : "Review Mainnet fees"}
                      </button>
                      {feeReview && (
                        <div>
                          <p>
                            {dualLabel("Dual will publish one fingerprint.")}{" "}
                            {feeReview.organization} pays the Mainnet network fees for its
                            template and issuance. The fee amount is unquoted.
                          </p>
                          <code className="break-all">{feeReview.fingerprint}</code>
                          <button type="button" onClick={() => setFeeReview(null)}>
                            Cancel review
                          </button>
                        </div>
                      )}
                    </section>
                  </div>
                </details>
              ) : (
                <Link className={styles.followUp} href={"/workspace/agent-repeat/" + jobId}>
                  Work with this seller again
                </Link>
              )
            )}
          </div>
        ) : job && (
          <div className={styles.columns}>
            <div className={styles.stack}>
              <PrivateBrief job={job} />
              {room && (
                <JobActivity
                  room={room}
                  busy={busy || loading}
                  refresh={refresh}
                  download={(event) => void perform(() => getFile(event))}
                />
              )}
            </div>
            <div className={styles.stack}>
              {!room && (
                <section className={styles.panel}>
                  <h2>Join as the seller</h2>
                  <p>
                    The first connection assigns this job to your device’s
                    signing key. To have your agent do the work, give it the
                    original private invitation before connecting here.
                  </p>
                  {job.brief.sourceJobId && (
                    <p>
                      This repeat request needs the signing key used on the
                      original job.
                    </p>
                  )}
                  <button
                    className={styles.primary}
                    disabled={busy}
                    onClick={() => void perform(connect)}
                  >
                    Connect this device
                  </button>
                </section>
              )}
              {buyer && room?.invitationUrl && (
                <section className={styles.panel} id={jobRoomSections.invitation} tabIndex={-1}>
                  <h2>Invite {job.brief.sellerName}</h2>
                  <p>
                    Share this private invitation directly with your seller or
                    their agent.
                  </p>
                  <button
                    className={styles.primary}
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        await navigator.clipboard.writeText(
                          new URL(room.invitationUrl!, window.location.origin)
                            .href,
                        );
                        setNotice("Private invitation copied.");
                      })
                    }
                  >
                    Copy seller invitation
                  </button>
                  <details className={styles.invite}>
                    <summary>View private invitation</summary>
                    <label>
                      Seller invitation link
                      <input
                        type="text"
                        readOnly
                        value={
                          new URL(room.invitationUrl, window.location.origin)
                            .href
                        }
                        onFocus={(e) => e.currentTarget.select()}
                      />
                    </label>
                  </details>
                </section>
              )}
              {buyer &&
                room &&
                workflow &&
                room.status !== "accepted" &&
                !room.workflowReviewRevoked && (
                  <section className={styles.panel}>
                    <h2>Stop workflow review</h2>
                    <p>
                      Revoking access closes submissions for this review. Both
                      parties can still read the history.
                    </p>
                    <button
                      className={styles.secondary}
                      disabled={busy}
                      onClick={() =>
                        void perform(() =>
                          buyerWrite("revoke_review_authority", {}),
                        )
                      }
                    >
                      Revoke review authority
                    </button>
                  </section>
                )}
              {room?.workflowReviewRevoked && (
                <section className={styles.panel}>
                  <h2>Workflow review stopped</h2>
                  <p>
                    The owner revoked review authority before acceptance. This
                    job remains readable for reconciliation.
                  </p>
                </section>
              )}
              {latestQuote && !room?.receipt && !workflow && (
                <section className={styles.panel} id={jobRoomSections.quote} tabIndex={-1}>
                  <h2>
                    {room?.status === "quoted"
                      ? "Current quote"
                      : "Agreed quote"}
                  </h2>
                  <p className={styles.price}>
                    {money(Number(latestQuote.body.amountMinor))}
                  </p>
                  <p className={styles.prose}>{latestQuote.body.terms}</p>
                  {buyer && room?.status === "quoted" && (
                    <button
                      className={styles.primary}
                      disabled={busy}
                      onClick={() =>
                        void perform(() =>
                          buyerWrite("accept_quote", {
                            quoteId: latestQuote.requestId,
                          }),
                        )
                      }
                    >
                      Accept this quote
                    </button>
                  )}
                  {room?.status === "quoted" && !buyer && (
                    <p className={styles.muted}>
                      Waiting for the buyer to accept.
                    </p>
                  )}
                </section>
              )}
              {room?.role === "seller" &&
                ["requested", "quoted"].includes(room.status) &&
                !workflow && (
                  <section className={styles.panel} id={jobRoomSections.submit} tabIndex={-1}>
                    <h2>
                      {latestQuote ? "Revise your quote" : "Send a quote"}
                    </h2>
                    {job.recommendedQuote && (
                      <p className={styles.muted}>
                        The original job’s amount and terms are filled in.
                        Changes go to the buyer for review.
                      </p>
                    )}
                    <form
                      key={latestQuote?.requestId ?? "first"}
                      onSubmit={(e) => {
                        const f = takeForm(e);
                        void perform(async () => {
                          const value =
                            job.brief.pricing === "unpaid"
                              ? "0"
                              : textOf(f, "amount");
                          if (!/^\d+(\.\d{1,2})?$/.test(value))
                            throw Error(
                              "Enter a dollar amount with up to two decimal places.",
                            );
                          await sellerWrite("quote", {
                            amountMinor: Math.round(Number(value) * 100),
                            currency: "AUD",
                            terms: textOf(f, "terms"),
                          });
                        });
                      }}
                    >
                      {job.brief.pricing === "paid" ? (
                        <label>
                          Amount (AUD)
                          <input
                            name="amount"
                            type="number"
                            min="0.01"
                            max="1000000"
                            step="0.01"
                            inputMode="decimal"
                            defaultValue={
                              latestQuote
                                ? Number(latestQuote.body.amountMinor) / 100
                                : job.recommendedQuote
                                  ? job.recommendedQuote.amountMinor / 100
                                  : undefined
                            }
                            required
                          />
                        </label>
                      ) : (
                        <p>Unpaid offer · A$0</p>
                      )}
                      <label>
                        Quote terms
                        <textarea
                          name="terms"
                          maxLength={2000}
                          defaultValue={String(
                            latestQuote?.body.terms ??
                              job.recommendedQuote?.terms ??
                              "",
                          )}
                          required
                        />
                      </label>
                      <button className={styles.primary} disabled={busy}>
                        Sign and send quote
                      </button>
                    </form>
                  </section>
                )}
              {room?.role === "seller" &&
                reviewActive &&
                (workflow
                  ? ["requested", "correction_requested"].includes(room.status)
                  : ["working", "correction_requested"].includes(
                      room.status,
                    )) && (
                  <section className={styles.panel} id={jobRoomSections.submit} tabIndex={-1}>
                    <h2>
                      {room.status === "correction_requested"
                        ? "Send corrected file"
                        : workflow
                          ? "Deliver workflow result"
                          : "Deliver your work"}
                    </h2>
                    {agentsProduct && room.status === "correction_requested" && (
                      <CorrectionNotice room={room} delivery={latestFile} />
                    )}
                    <form
                      onSubmit={(e) => {
                        const f = takeForm(e);
                        void perform(async () => {
                          if (workflow) {
                            await workflowDelivery(f);
                            return;
                          }
                          const file = f.get("file");
                          if (!(file instanceof File))
                            throw Error("Choose a delivery file.");
                          await sellerWrite(
                            "deliver",
                            await fileForDelivery(file),
                          );
                        });
                      }}
                    >
                      {workflow ? (
                        workflow.definition.outputs.map((field) => {
                          const currency =
                            field.type === "number" &&
                            isSampleCurrencyField(workflowId, field.name);
                          return (
                            <label key={field.name}>
                              {sampleFieldLabel(workflowId, field.name)}
                              {currency ? " (AUD)" : ""}
                              {field.type === "boolean" ? (
                                <select
                                  name={"output_" + field.name}
                                  required={field.required}
                                  defaultValue=""
                                >
                                  <option value="">Choose an answer</option>
                                  <option value="true">Yes</option>
                                  <option value="false">No</option>
                                </select>
                              ) : (
                                <input
                                  type={
                                    field.type === "number" ? "number" : "text"
                                  }
                                  step={
                                    currency
                                      ? "0.01"
                                      : field.type === "number"
                                        ? "any"
                                        : undefined
                                  }
                                  name={"output_" + field.name}
                                  required={field.required}
                                />
                              )}
                            </label>
                          );
                        })
                      ) : (
                        <label>
                          Private delivery file (up to 2 MiB)
                          <input type="file" name="file" required />
                        </label>
                      )}
                      <button className={styles.primary} disabled={busy}>
                        {workflow
                          ? "Sign and submit review"
                          : "Sign and deliver file"}
                      </button>
                    </form>
                  </section>
                )}
              {agentsProduct && room && latestFile && (
                <DeliveryReview
                  key={room.role + ":" + deliveryKey(latestFile)}
                  room={room}
                  delivery={latestFile}
                  busy={busy}
                  verified={currentDeliveryVerified}
                  network={sandboxProof ? "sandbox" : "mainnet"}
                  download={() => void perform(() => getFile(latestFile))}
                  decisions={deliveryDecisions}
                />
              )}
              {!agentsProduct && latestFile && (!room?.receipt || workflow) && (
                <section className={styles.panel}>
                  <h2>Latest delivery</h2>
                  <p>
                    {latestFile.body.filename} ·{" "}
                    {Number(latestFile.body.size).toLocaleString()} bytes
                  </p>
                  <button
                    className={styles.file}
                    disabled={busy}
                    onClick={() => void perform(() => getFile(latestFile))}
                  >
                    <Download size={15} />
                    Download and verify file
                  </button>
                  <small className={styles.hash}>
                    SHA-256 {latestFile.body.sha256}
                  </small>
                  {deliveryDecisions}
                </section>
              )}
              {room?.role === "seller" &&
                reviewActive &&
                (!workflow || workflow.definition.allowClarification) &&
                room.status !== "accepted" && (
                  <section className={styles.panel}>
                    <h2>Ask the buyer</h2>
                    <form
                      key={room.events.filter((e) => e.kind === "ask").length}
                      onSubmit={(e) => {
                        const f = takeForm(e);
                        void perform(() =>
                          sellerWrite("ask", { text: textOf(f, "text") }),
                        );
                      }}
                    >
                      <label>
                        Your question
                        <textarea name="text" maxLength={2000} required />
                      </label>
                      <button disabled={busy}>Send question</button>
                    </form>
                  </section>
                )}
              {buyer &&
                room?.status !== "accepted" &&
                pendingQuestions.length > 0 && (
                  <section className={styles.panel} id={jobRoomSections.questions} tabIndex={-1}>
                    <h2>Questions from the seller</h2>
                    {pendingQuestions.map((q) => (
                      <form
                        key={q.requestId}
                        onSubmit={(e) => {
                          const f = takeForm(e);
                          void perform(() =>
                            buyerWrite("answer", {
                              questionId: q.requestId,
                              text: textOf(f, "text"),
                            }),
                          );
                        }}
                      >
                        <label>
                          {q.body.text}
                          <textarea
                            name="text"
                            aria-label="Your answer"
                            required
                            maxLength={2000}
                          />
                        </label>
                        <button disabled={busy}>Send answer</button>
                      </form>
                    ))}
                  </section>
                )}
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
