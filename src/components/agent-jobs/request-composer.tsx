"use client";

import { DualText } from "@/components/layout/dual-wordmark";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import type { WorkspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  editableReview,
  newReview,
  type ReviewBuilder,
} from "@/lib/agent-workflows/review-builder";
import {
  isQuoteReviewSample,
  isSampleCurrencyField,
  sampleFieldLabel,
  sampleWorkflowValue,
} from "@/lib/agent-workflows/sample-display";
import {
  ArrowRight,
  ChevronLeft,
  Check,
  Copy,
  Mail,
  Link2,
  MessageSquare,
  FileText,
} from "lucide-react";
import {
  blankRequest,
  deliveryDatePassed,
  suggestDetails,
} from "@/lib/agent-job-requests/compose";
import {
  guidedJobIntents,
  jobDraftStorageKey,
  type JobIntent,
} from "@/lib/agent-job-requests/intents";
import {
  missingBriefDetails,
  playbookStorageKey,
  startFromPlaybook,
  type Playbook,
} from "@/lib/agent-job-requests/playbooks";
import {
  checkedDraft,
  checkedWorkflow,
  decodeRequestDraft,
  type RequestDraft,
} from "../../../scripts/agent-private-jobs/request-draft.mjs";
import qs1048Sample from "../../../examples/agent-workflows/qs-1048-evidence-review.json";
import {
  JobPlaybooks,
  SaveJobPlaybook,
  useJobPlaybooks,
} from "./job-playbooks";
import { JobInvitationPreview } from "./job-invitation-preview";
import { StructuredReviewBuilder } from "./review-builder";
import styles from "./request.module.css";
type Mode = "compose" | "details" | "review" | "created";
type Props = {
  installationOrigin: string;
  network: WorkspaceNetwork;
  emailAvailable: boolean;
  workspace: { id: string; name: string } | null;
  memberWorkspaceId?: string;
  intent?: JobIntent;
  followUp?: {
    reference: string;
    title: string;
    request: string;
    deliverable: string;
  };
};
type Success = {
  jobId: string;
  invitationUrl: string;
  emailStatus: null | "accepted" | "pending";
};
type Job = { jobId: string; title: string; status: string; review?: true };
type SavedDraft = {
  draft: RequestDraft;
  id: string;
  mode: Exclude<Mode, "created">;
  playbookName: string | null;
};

const labels: Record<string, string> = {
  requested: "Awaiting seller",
  quoted: "Quote to review",
  working: "In progress",
  delivered: "Delivery to review",
  correction_requested: "Correction requested",
  accepted: "Completed",
};
function loadDraft(
  stash: string,
  handoff: string | null,
  intent?: JobIntent,
): SavedDraft | null {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.has("draft")) {
    const encoded = params.get("draft")!;
    history.replaceState(
      history.state,
      "",
      location.pathname + location.search,
    );
    return {
      draft: decodeRequestDraft(encoded),
      id: crypto.randomUUID(),
      mode: "details",
      playbookName: null,
    };
  }
  try {
    const incoming = handoff ? sessionStorage.getItem(handoff) : null;
    if (handoff && incoming) sessionStorage.removeItem(handoff);
    const saved = JSON.parse(
      incoming ?? sessionStorage.getItem(stash) ?? "null",
    );
    const request = saved?.draft?.request;
    if (
      typeof request === "string" &&
      typeof saved.id === "string" &&
      ["compose", "details", "review"].includes(saved.mode)
    ) {
      const partial = intent && saved.mode !== "review" && !request.trim();
      // Session drafts can be incomplete. Keep the invitation validator strict.
      const draft = partial
        ? { ...checkedDraft({ ...saved.draft, request: "Draft" }), request: "" }
        : checkedDraft(saved.draft);
      return {
        draft,
        id: saved.id,
        mode: saved.mode,
        playbookName:
          typeof saved.playbookName === "string" ? saved.playbookName : null,
      };
    }
  } catch {}
  return null;
}
export function RequestComposer({
  installationOrigin,
  network,
  emailAvailable,
  workspace,
  memberWorkspaceId,
  intent,
  followUp,
}: Props) {
  const networkLabel = network === "mainnet" ? "Mainnet" : "Sandbox";
  const guided =
    intent && intent !== "custom" ? guidedJobIntents[intent] : null;
  const stash = jobDraftStorageKey(
    network,
    workspace
      ? followUp
        ? `workspace:${workspace.id}:follow-up:${followUp.reference}`
        : `workspace:${workspace.id}`
      : memberWorkspaceId
        ? `member:${memberWorkspaceId}`
        : "visitor",
    intent,
  );
  const handoff = jobDraftStorageKey(network, "owner-handoff");
  const canIssue = workspace !== null;
  const playbooks = useJobPlaybooks(
    workspace ? playbookStorageKey(network, workspace.id) : null,
  );
  const [draft, setDraft] = useState<RequestDraft>(() =>
    followUp
      ? {
          ...blankRequest,
          title: followUp.title,
          request: followUp.request,
          deliverable: followUp.deliverable,
          pricing: "unpaid",
        }
      : { ...blankRequest },
  );
  const [playbookName, setPlaybookName] = useState<string | null>(null);
  const [reviewBuilder, setReviewBuilder] = useState<ReviewBuilder | null>(
    null,
  );
  const [mode, setMode] = useState<Mode>("compose"),
    [ready, setReady] = useState(false),
    [error, setError] = useState(""),
    [deadlineError, setDeadlineError] = useState(""),
    [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Success | null>(null),
    [copied, setCopied] = useState(false),
    [jobs, setJobs] = useState<Job[] | null>(null),
    [listError, setListError] = useState(false);
  const opening = useRef<Promise<SavedDraft | null> | null>(null),
    id = useRef(""),
    dispatching = useRef(false);
  const deadlineField = useRef<HTMLDivElement>(null);
  const workflowHeading = useRef<HTMLHeadingElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const lastMode = useRef<Mode>("compose");
  useEffect(() => {
    if (lastMode.current === mode) return;
    lastMode.current = mode;
    heading.current?.focus();
  }, [mode]);
  const keepDeadlineVisible = () => {
    const field = deadlineField.current;
    if (!field) return;
    const { top, bottom } = field.getBoundingClientRect();
    const inset = Number.parseFloat(getComputedStyle(field).scrollMarginTop);
    if (top < inset || bottom > window.innerHeight)
      field.scrollIntoView({ block: "center" });
  };
  useEffect(() => {
    let active = true;
    // Read and remove the private fragment only once, including during Strict Mode remounts.
    const pending = (opening.current ??= Promise.resolve().then(() =>
      loadDraft(stash, canIssue && !intent ? handoff : null, intent),
    ));
    pending
      .then((saved) => {
        if (!active) return;
        id.current = saved?.id ?? crypto.randomUUID();
        if (saved) {
          setDraft(saved.draft);
          setMode(saved.mode);
          setPlaybookName(saved.playbookName);
        }
      })
      .catch(() => {
        if (active) {
          id.current = crypto.randomUUID();
          setError(
            "This draft link could not be read. You can start a request here.",
          );
        }
      })
      .finally(() => {
        if (active) setReady(true);
      });
    return () => {
      active = false;
    };
  }, [stash, handoff, canIssue, intent]);
  useEffect(() => {
    if (ready && mode !== "created") {
      try {
        sessionStorage.setItem(
          stash,
          JSON.stringify({ draft, mode, id: id.current, playbookName }),
        );
      } catch {}
    }
  }, [draft, mode, playbookName, ready, stash]);
  useEffect(() => {
    if (!workspace) return;
    let active = true;
    fetch("/api/workspace/agent-jobs", { cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then((v) => {
        if (v.workspaceId !== workspace.id || !Array.isArray(v.jobs))
          throw Error();
        if (active) {
          setJobs(v.jobs);
          setListError(false);
        }
      })
      .catch(() => {
        if (active) setListError(true);
      });
    return () => {
      active = false;
    };
  }, [workspace, created]);
  const update = (key: keyof RequestDraft, value: string) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const start = (e: FormEvent) => {
    e.preventDefault();
    setError("");
    try {
      setDraft(suggestDetails(checkedDraft(draft)));
      setMode("details");
    } catch (e) {
      setError(String((e as Error).message));
    }
  };
  const review = (e: FormEvent) => {
    e.preventDefault();
    if (reviewBuilder) return;
    setError("");
    try {
      const checked = checkedDraft(draft, true);
      if (deliveryDatePassed(checked.deadline)) {
        const input = deadlineField.current?.querySelector("input");
        setDeadlineError("Choose today or a future delivery date.");
        input?.focus();
        return;
      }
      const missing = playbookName ? missingBriefDetails(checked) : [];
      if (missing.length) {
        setError(
          "Replace the playbook fields before sharing: " +
            missing.join(", ") +
            ".",
        );
        return;
      }
      setDraft(checked);
      setMode("review");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setWorkflow = (value: unknown) => {
    try {
      const workflow = checkedWorkflow(value);
      setDraft((d) => ({
        ...d,
        workflow,
        pricing: workflow ? "unpaid" : d.pricing,
      }));
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const closeReviewBuilder = () => {
    setReviewBuilder(null);
    workflowHeading.current?.focus();
  };
  const chooseSample = () => {
    const workflow = checkedWorkflow(qs1048Sample);
    setDraft((d) => ({
      ...d,
      workflow,
      pricing: "unpaid",
      title: "Review the QS-1048 revision",
      request:
        "Compare the two signed versions of QS-1048. Does the revision include a return visit?",
      deliverable:
        "Return both agreement references, the change in the quote total in Australian dollars and your answer about the return visit.",
      criteria:
        "Check both sealed PDFs and the amendment link.\nCalculate the change in total.\nAnswer the scope question using the signed documents.",
    }));
    setMode("details");
    setPlaybookName(null);
    setError("");
  };
  const startPlaybook = (playbook: Playbook) => {
    setDraft(startFromPlaybook(playbook));
    setPlaybookName(playbook.name);
    setError("");
    setDeadlineError("");
    id.current = crypto.randomUUID();
    setMode("details");
  };
  const uploadWorkflow = async (file: File | undefined) => {
    if (!file) return;
    try {
      if (file.size > 24_000)
        throw Error("Keep the workflow JSON under 24 KB.");
      const json = JSON.parse(await file.text());
      const definition = json.definition ?? json;
      const inputs =
        (json.definition ? json.inputs : undefined) ??
        Object.fromEntries(
          (definition.inputs ?? []).map(
            (field: { name: string; type: string }) => [
              field.name,
              field.type === "number"
                ? 0
                : field.type === "boolean"
                  ? false
                  : "",
            ],
          ),
        );
      const workflow = checkedWorkflow(
        json.definition ? { ...json, inputs } : { definition, inputs },
      );
      setWorkflow(workflow);
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Choose a valid declarative workflow JSON file.",
      );
    }
  };
  const setWorkflowInput = (name: string, value: string | number | boolean) =>
    setDraft((d) =>
      d.workflow
        ? {
            ...d,
            workflow: {
              ...d.workflow,
              inputs: { ...d.workflow.inputs, [name]: value },
            },
          }
        : d,
    );
  const issue = async (delivery: "link" | "email") => {
    if (dispatching.current || !workspace || mode !== "review") return;
    if (deliveryDatePassed(draft.deadline)) {
      setMode("details");
      setDeadlineError("Choose today or a future delivery date.");
      return;
    }
    dispatching.current = true;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/workspace/agent-jobs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jobId: id.current,
          draft,
          delivery,
          expectedWorkspace: workspace.id,
        }),
      });
      const v = await res.json();
      if (!res.ok)
        throw Error(v.error ?? "The request was not confirmed. Try again.");
      if (!v.jobId || !v.invitationUrl)
        throw Error("SignuDoc could not confirm the invitation.");
      setCreated(v);
      setMode("created");
      try {
        sessionStorage.removeItem(stash);
      } catch {}
    } catch (e) {
      setError((e as Error).message);
    } finally {
      dispatching.current = false;
      setBusy(false);
    }
  };
  const reset = () => {
    setCreated(null);
    setCopied(false);
    setError("");
    setDeadlineError("");
    setDraft({ ...blankRequest });
    setPlaybookName(null);
    id.current = crypto.randomUUID();
    setMode("compose");
  };
  const edit = (
    key: Exclude<keyof RequestDraft, "workflow">,
    label: string,
    props: {
      type?: string;
      long?: boolean;
      placeholder?: string;
      max?: number;
      disabled?: boolean;
      required?: boolean;
    } = {},
  ) => (
    <label className={styles.label}>
      {label}
      {props.long ? (
        <textarea
          value={draft[key]}
          placeholder={props.placeholder}
          maxLength={props.max}
          rows={3}
          required={props.required ?? true}
          disabled={props.disabled}
          onChange={(e) => update(key, e.target.value)}
        />
      ) : (
        <input
          type={props.type ?? "text"}
          value={draft[key]}
          placeholder={props.placeholder}
          maxLength={props.max}
          required
          onChange={(e) => update(key, e.target.value)}
        />
      )}
    </label>
  );
  const workflow = draft.workflow;
  const editableWorkflow = useMemo(() => editableReview(workflow), [workflow]);
  const workflowId = workflow?.definition.id ?? "";
  const sample = isQuoteReviewSample(workflowId);
  const workflowFields = workflow?.definition.inputs.map((field) => (
    <label className={styles.label} key={field.name}>
      {sample ? sampleFieldLabel(workflowId, field.name) : field.name}
      {sample &&
      field.type === "number" &&
      isSampleCurrencyField(workflowId, field.name)
        ? " (Australian cents)"
        : ""}
      {field.required ? " (required)" : ""}
      {field.type === "boolean" ? (
        <select
          value={String(workflow.inputs[field.name] ?? false)}
          onChange={(e) =>
            setWorkflowInput(field.name, e.target.value === "true")
          }
        >
          <option value="false">false</option>
          <option value="true">true</option>
        </select>
      ) : (
        <input
          type={field.type === "number" ? "number" : "text"}
          required={field.required}
          value={String(workflow.inputs[field.name] ?? "")}
          onChange={(e) =>
            setWorkflowInput(
              field.name,
              field.type === "number" ? Number(e.target.value) : e.target.value,
            )
          }
        />
      )}
    </label>
  ));
  return (
    <div className={styles.frame}>
      <section className={styles.panel} aria-labelledby="request-heading">
        <div className={styles.icon}>
          {mode === "created" ? <Check /> : <MessageSquare />}
        </div>
        <h1 id="request-heading" ref={heading} tabIndex={-1}>
          {mode === "review"
            ? "Review invitation"
            : mode === "details"
              ? "Request details"
              : mode === "created"
                ? "Your private request"
                : (guided?.heading ??
                  (intent === "custom"
                    ? "Start a custom job"
                    : "Design a private job"))}
        </h1>
        {mode !== "review" && (
          <span className={styles.network}>{networkLabel}</span>
        )}
        {mode === "compose" && (
          <form onSubmit={start}>
            <p>
              Describe the job in your own words. You’ll review the invitation
              before sharing it.
            </p>
            {edit(
              "request",
              guided?.briefLabel ?? "What would you like someone to do?",
              {
                long: true,
                max: 2400,
                disabled: !ready,
                placeholder: intent
                  ? guided?.briefPrompt
                  : "Ask Wattle Studio to quote on checking 100 catalogue records by Friday.",
              },
            )}
            {guided &&
              edit("deliverable", "What should the seller deliver?", {
                long: true,
                max: 1800,
                disabled: !ready,
                required: false,
                placeholder: guided.outcomePrompt,
              })}
            <div className={styles.actions}>
              <button className={styles.primary} disabled={!ready}>
                Continue <ArrowRight size={17} />
              </button>
              {!intent && (
                <button
                  type="button"
                  className={styles.secondary}
                  disabled={!ready}
                  onClick={chooseSample}
                >
                  Try the QS-1048 review
                </button>
              )}
            </div>
            <details className={styles.chat}>
              <summary>Start in an agent chat</summary>
              <p>
                A connected buyer assistant can prepare a draft using{" "}
                <code>prepare_quote_request</code>. Open its review link to
                finish here.
              </p>
              <label>
                Buyer connector address
                <input
                  readOnly
                  value={installationOrigin + "/api/agent-jobs/mcp"}
                  onFocus={(e) => e.target.select()}
                />
              </label>
            </details>
          </form>
        )}
        {mode === "details" && (
          <form onSubmit={review}>
            <p>
              {playbookName
                ? `Based on ${playbookName}. Replace any {{playbook fields}} with the details for this job.`
                : "Check the details the seller will see."}
            </p>
            <div className={styles.two}>
              {edit("sellerName", "Seller name", {
                max: 120,
                placeholder: "Wattle Studio",
              })}
              {edit("sellerEmail", "Seller email", {
                type: "email",
                max: 254,
                placeholder: "seller@example.com",
              })}
            </div>
            {edit("title", "Job title", { max: 160 })}
            {edit("request", "Brief", {
              long: true,
              max: 2400,
              placeholder: guided?.briefPrompt,
            })}
            {edit("deliverable", "What should the seller deliver?", {
              long: true,
              max: 1800,
              placeholder:
                guided?.outcomePrompt ??
                (intent
                  ? undefined
                  : "A reviewed CSV and a list of exceptions."),
            })}
            {edit("criteria", "How will you check the work?", {
              long: true,
              max: 1600,
              placeholder: "One criterion per line.",
            })}
            <p className={styles.fieldHint}>
              Write one observable check per line. The seller will see each as a
              separate item.
            </p>
            {workspace && (
              <SaveJobPlaybook
                draft={draft}
                saved={workspace ? playbooks.saved : []}
                onChange={playbooks.change}
              />
            )}
            <div className={styles.two}>
              <div ref={deadlineField} className={styles.deadlineField}>
                <label htmlFor="job-deadline">
                  Requested delivery date (required)
                </label>
                <input
                  id="job-deadline"
                  type="date"
                  required
                  max="9999-12-31"
                  value={draft.deadline}
                  aria-invalid={deadlineError ? true : undefined}
                  aria-describedby={
                    deadlineError ? "job-deadline-error" : undefined
                  }
                  onFocus={keepDeadlineVisible}
                  onChange={(e) => {
                    update("deadline", e.target.value);
                    if (e.target.validity.valid) setDeadlineError("");
                  }}
                  onInvalid={(e) => {
                    const input = e.currentTarget;
                    setDeadlineError(
                      input.validity.badInput || input.value
                        ? "Choose a valid delivery date."
                        : "Choose a requested delivery date.",
                    );
                    if (input.form?.querySelector(":invalid") !== input) return;
                    e.preventDefault();
                    requestAnimationFrame(() => {
                      input.focus({ preventScroll: true });
                      keepDeadlineVisible();
                    });
                  }}
                />
                {deadlineError && (
                  <span
                    id="job-deadline-error"
                    role="alert"
                    className={styles.inlineError}
                  >
                    {deadlineError}
                  </span>
                )}
              </div>
              <label className={styles.label}>
                Type of work
                <select
                  disabled={Boolean(draft.workflow)}
                  value={draft.pricing}
                  onChange={(e) => update("pricing", e.target.value)}
                >
                  <option value="paid">Paid quote</option>
                  <option value="unpaid">Unpaid collaboration</option>
                </select>
              </label>
            </div>
            <section
              className={styles.workflow}
              aria-labelledby="workflow-heading"
            >
              <h2 id="workflow-heading" ref={workflowHeading} tabIndex={-1}>
                Review template
              </h2>
              <p>
                Define the findings the invited agent should submit. You can
                write your own review or reuse a template.
              </p>
              {reviewBuilder ? (
                <StructuredReviewBuilder
                  initial={reviewBuilder}
                  replacing={Boolean(workflow)}
                  onApply={(binding) => {
                    setWorkflow(binding);
                    closeReviewBuilder();
                  }}
                  onCancel={closeReviewBuilder}
                />
              ) : (
                <>
                  <div className={styles.actions}>
                    {workspace && (
                      <button
                        type="button"
                        className={styles.secondary}
                        onClick={() =>
                          setReviewBuilder(
                            editableWorkflow ?? newReview(crypto.randomUUID()),
                          )
                        }
                      >
                        {editableWorkflow
                          ? "Edit this review"
                          : workflow
                            ? "Build a replacement review"
                            : "Build a structured review"}
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.secondary}
                      onClick={chooseSample}
                    >
                      Use QS-1048 sample
                    </button>
                    {draft.workflow && (
                      <button
                        type="button"
                        className={styles.back}
                        onClick={() => {
                          setWorkflow(undefined);
                        }}
                      >
                        Remove workflow
                      </button>
                    )}
                  </div>
                  <label className={styles.label}>
                    Upload partner definition JSON
                    <input
                      type="file"
                      accept="application/json,.json"
                      onChange={(e) => void uploadWorkflow(e.target.files?.[0])}
                    />
                  </label>
                  {workflow && (
                    <>
                      <p className={styles.note}>
                        <strong>{workflow.definition.title}</strong> · unpaid
                        workflow request
                        {workflow.receiptVisibility === "fingerprint" && (
                          <DualText>
                            {
                              " · eligible for a public proof fingerprint on Dual"
                            }
                          </DualText>
                        )}
                      </p>
                      {editableWorkflow ? (
                        <dl className={styles.builderSummary}>
                          {workflow.definition.inputs.map(({ name }) => (
                            <div key={name}>
                              <dt>{sampleFieldLabel(workflowId, name)}</dt>
                              <dd>{String(workflow.inputs[name])}</dd>
                            </div>
                          ))}
                        </dl>
                      ) : sample ? (
                        <>
                          <dl className={styles.sampleAmounts}>
                            {["original_minor", "revised_minor"].map(
                              (field) => (
                                <div key={field}>
                                  <dt>{sampleFieldLabel(workflowId, field)}</dt>
                                  <dd>
                                    {sampleWorkflowValue(
                                      workflowId,
                                      field,
                                      workflow.inputs[field] ?? "Unavailable",
                                    )}
                                  </dd>
                                </div>
                              ),
                            )}
                          </dl>
                          <details
                            className={styles.chat}
                            onInvalidCapture={(e) => {
                              e.currentTarget.open = true;
                            }}
                          >
                            <summary>View or edit the sample evidence</summary>
                            {workflowFields}
                          </details>
                        </>
                      ) : (
                        workflowFields
                      )}
                      <details className={styles.chat}>
                        <summary>Review pinned definition</summary>
                        <pre>
                          {JSON.stringify(workflow.definition, null, 2)}
                        </pre>
                      </details>
                    </>
                  )}
                </>
              )}
            </section>
            {!reviewBuilder && (
              <div className={styles.actions}>
                <button className={styles.primary}>
                  Review invitation <ArrowRight size={16} />
                </button>
                <button
                  type="button"
                  onClick={() => setMode("compose")}
                  className={styles.secondary}
                >
                  Back
                </button>
              </div>
            )}
          </form>
        )}
        {mode === "review" && (
          <>
            <p>
              Check who will receive the request and what you’re asking for.
            </p>
            <JobInvitationPreview
              draft={draft}
              networkLabel={networkLabel}
              workspaceName={workspace?.name}
              emailAvailable={emailAvailable}
            />
            {workspace ? (
              <>
                <div className={styles.actions}>
                  {!draft.workflow && emailAvailable && (
                    <button
                      className={styles.primary}
                      disabled={busy}
                      onClick={() => issue("email")}
                    >
                      <Mail size={16} />{" "}
                      {busy
                        ? "Creating invitation…"
                        : "Send invitation by email"}
                    </button>
                  )}
                  <button
                    className={
                      draft.workflow || !emailAvailable
                        ? styles.primary
                        : styles.secondary
                    }
                    disabled={busy}
                    onClick={() => issue("link")}
                  >
                    <Link2 size={16} /> Create link only
                  </button>
                </div>
              </>
            ) : (
              <>
                <p>
                  {memberWorkspaceId
                    ? "A workspace owner can issue this invitation."
                    : "Sign in as the workspace owner to issue this invitation."}
                </p>
                <Link
                  className={styles.primary}
                  href="/workspace/start?mode=sign-in&next=agent-jobs"
                  onClick={() => {
                    try {
                      sessionStorage.setItem(
                        handoff,
                        JSON.stringify({
                          draft,
                          id: id.current,
                          mode: "review",
                          playbookName,
                        }),
                      );
                      sessionStorage.removeItem(stash);
                    } catch {}
                  }}
                >
                  Sign in to continue
                </Link>
              </>
            )}
            <button
              className={styles.back}
              disabled={busy}
              onClick={() => {
                setError("");
                setDeadlineError("");
                setMode("details");
              }}
            >
              <ChevronLeft size={15} /> Edit request
            </button>
          </>
        )}
        {created && mode === "created" && (
          <>
            <p role="status">
              {created.emailStatus === "accepted"
                ? "The email provider accepted the invitation for " +
                  draft.sellerEmail +
                  "."
                : created.emailStatus === "pending"
                  ? "Email delivery is awaiting confirmation. You can share the existing invitation directly."
                  : "Your invitation is ready to share with " +
                    draft.sellerName +
                    "."}
            </p>
            <h2>{draft.title}</h2>
            <label className={styles.label}>
              Private seller invitation
              <input
                readOnly
                value={created.invitationUrl}
                onFocus={(e) => e.target.select()}
              />
            </label>
            <div className={styles.actions}>
              <button
                className={styles.secondary}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(created.invitationUrl);
                    setCopied(true);
                  } catch {
                    setError("Select the private invitation field to copy it.");
                  }
                }}
              >
                <Copy size={16} />
                {copied ? "Copied" : "Copy invitation"}
              </button>
              <Link
                className={styles.primary}
                href={"/agent-jobs/" + created.jobId}
              >
                Open buyer’s job <ArrowRight size={16} />
              </Link>
            </div>
            <button className={styles.back} onClick={reset}>
              Start another request
            </button>
          </>
        )}
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
      </section>
      {(workspace || mode === "compose") && (
        <aside className={styles.rail}>
          {mode === "compose" && (
            <JobPlaybooks
              saved={workspace ? playbooks.saved : []}
              disabled={!ready}
              replacesDraft={Boolean(
                draft.request.trim() || draft.deliverable.trim(),
              )}
              onChoose={startPlaybook}
              onChange={playbooks.change}
            />
          )}
          {workspace && (
            <section
              className={styles.side}
              aria-labelledby="composer-jobs-title"
            >
              <FileText size={21} aria-hidden="true" />
              <h2 id="composer-jobs-title">Your private jobs</h2>
              {listError ? (
                <p role="alert">
                  Your job list could not be loaded. Refresh to retry.
                </p>
              ) : jobs === null ? (
                <p>Loading requests…</p>
              ) : !jobs.length ? (
                <p>Your requests will appear here.</p>
              ) : (
                <ul>
                  {jobs.map((j) => (
                    <li key={j.jobId}>
                      <Link href={"/agent-jobs/" + j.jobId}>{j.title}</Link>
                      <span>{labels[j.status] ?? j.status}</span>
                      {j.status === "accepted" && !j.review && (
                        <Link href={"/workspace/agent-repeat/" + j.jobId}>
                          Work with this seller again
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </aside>
      )}
    </div>
  );
}
