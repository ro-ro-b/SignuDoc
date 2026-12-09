"use client";

import { WorkspaceFileUses } from "@/components/document-use/file-uses";
import { ItemProgress } from "@/components/workspace/progress/item-progress";
import type { ProgressView } from "@/lib/workspace-progress/display";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { AgreementPayment } from "./agreement-payment";
import { AgreementArchive } from "./agreement-archive";
import { WorkspaceQuoteVersions } from "./workspace-quote-versions";
import { WorkspaceAgentDraftSource } from "./workspace-agent-draft-request";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  Archive,
  ArrowLeft,
  Copy,
  Download,
  ExternalLink,
  PenLine,
  ShieldCheck,
} from "lucide-react";

import { PostQuantumSigningNote } from "@/components/products/post-quantum-signing-note";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import type { MainnetActionFeeReview } from "@/lib/dual-tenant/actions";
import type { MainnetAgreementReviewData } from "@/lib/dual-tenant/mainnet-review";
import {
  approvalRouteFromForm,
  TemplateApprovalFields,
  WorkspaceApproval,
} from "@/components/workspace/workspace-approval";
import { WorkspaceRecipientCorrection } from "@/components/workspace/workspace-recipient-correction";
import { WorkspaceInvitationControls } from "@/components/workspace/workspace-invitation-controls";
import { WorkspaceReminderTimers } from "@/components/workspace/workspace-reminder-timers";
import { WorkspaceDelegation } from "@/components/workspace/workspace-delegation";
import { WorkspaceWithdrawal } from "@/components/workspace/workspace-withdrawal";
import {
  WorkspaceSendReview,
} from "@/components/workspace/workspace-send-review";
import {
  CopyValue,
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  postWorkspace,
  RefreshButton,
  useIsWorkspaceOwner,
  useMainnetSigning,
} from "@/components/workspace/workspace-ui";
import {
  defaultTemplateRoleName,
  SIGNING_ORDINALS,
  signingPlace,
} from "@/lib/dual-tenant/template-roles";
import type {
  StageState,
  TenantAgreementView,
} from "@/lib/dual-tenant/view";
import { draftGuidance, firstInvitationGuests } from "@/lib/dual-tenant/draft-guidance";
import {
  kickoffReadbackOutcome,
  readWorkspaceAgreement,
  savedKickoffStatus,
  type KickoffReadbackRequest,
} from "@/lib/dual-tenant/kickoff-feedback";
import { cn } from "@/lib/cn";
import { DUAL_CONSOLE_ORIGIN } from "@/lib/dual-workspace/protocol";

// One agreement: its document and guests, its record on the sender's own
// Dual Sandbox object stage by stage, and the one button that moves it on.
// Every button is safe to press again: nothing is ever sent to Dual twice.

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const STAGE_STATE: Record<StageState, { label: string; tone: Tone }> = {
  action_needed: { label: "Your action needed", tone: "accent" },
  confirmed: { label: "On Dual, read back", tone: "success" },
  not_started: { label: "Not yet", tone: "neutral" },
  problem: { label: "Needs attention", tone: "danger" },
  sending: { label: "Being sent", tone: "warning" },
  settling: { label: "Sent, settling", tone: "warning" },
};

const GUEST_STATUS: Record<string, { label: string; tone: Tone }> = {
  declined: { label: "Declined", tone: "danger" },
  notified: { label: "Their turn", tone: "accent" },
  pending: { label: "Waiting", tone: "neutral" },
  signed: { label: "Signed", tone: "success" },
};

const WAITING_STEPS = /^(check|release|wait_)/;

/** Steps where the agreement waits on no stage of its own record. */
const NO_GATE_STEPS = new Set(["done", "ended", "send"]);

/**
 * How far an invitation email got, where the server says: "pending",
 * "sending", "sent", "failed" or "unknown". Absent from older agreements.
 */
type InvitationView = { sentAt?: number | null; state: string };

type GuestView = Omit<TenantAgreementView["guests"][number], "slot"> & {
  invitation?: InvitationView | null;
  /** Where the guest signs, from 1. Absent from agreements read before it was. */
  position?: number;
  /** The two-guest slot ("first", "second") older agreements still carry. */
  slot?: string;
};

type NoticeTone = "accent" | "success" | "warning";

/** What Send answers, as far as this page reads it. */
type SentResult = {
  /** Parallel only: each guest's invitation, by position. */
  deliveries?: Array<{ guest: string; outcome: string; position: number }>;
  /** Where the first invitation's email stands; absent from older servers. */
  delivery?: string;
  expiresAt: number;
  notifiedGuest: string;
  routing?: string;
};

/**
 * What Send says when every guest was invited together. Every guest has
 * their turn; each invitation email went out (or not) on its own, so only
 * those the server reports as sent are called sent, by name.
 */
function parallelSentNotice(
  sent: SentResult,
  guestCount: number | undefined,
): { text: string; tone: NoticeTone } {
  const deliveries = sent.deliveries ?? [];
  const mixed = sent.routing?.startsWith("mixed:") === true;
  const count = mixed ? deliveries.length : guestCount ?? deliveries.length;
  const confirmed = deliveries.filter((delivery) => delivery.outcome === "sent");
  const unconfirmed = deliveries
    .filter((delivery) => delivery.outcome !== "sent")
    .map((delivery) => delivery.guest);

  if (deliveries.length > 0 && unconfirmed.length === 0) {
    return {
      text: `Sent. ${mixed ? "The first group of" : "All"} ${String(count)} guests have their turn and may sign in any order; each invitation was confirmed sent.`,
      tone: "success",
    };
  }

  return {
    text: `Out for signature: ${mixed ? "the first group of" : "all"} ${String(count)} guests have their turn and may sign in any order. Invitations confirmed sent: ${String(confirmed.length)} of ${String(count)}.${unconfirmed.length > 0 ? ` Not confirmed as sent: ${unconfirmed.join(", ")} (see Guests).` : ""}`,
    tone: "warning",
  };
}

/**
 * What Send says about the first guest's invitation. Only a delivery the
 * server reports as sent (or, from a server that reports none, the send
 * itself) is called sent; anything queued, in progress, failed or unknown
 * says so, and nothing more.
 */
function sentNotice(
  sent: SentResult,
  guestCount: number | undefined,
): { text: string; tone: NoticeTone } {
  if (sent.routing && sent.routing !== "ordered") {
    return parallelSentNotice(sent, guestCount);
  }

  const name = sent.notifiedGuest;
  const after =
    guestCount === 1
      ? ""
      : " Each guest after them is invited once Dual confirms the signature before theirs.";

  switch (sent.delivery) {
    case undefined:
    case "sent":
      return {
        text:
          guestCount === 1
            ? `Sent. ${name} has their invitation.`
            : `Sent. ${name} has their invitation; each guest after them is invited once Dual confirms the signature before theirs.`,
        tone: "success",
      };
    case "pending":
      return {
        text: `Out for signature. ${name}'s invitation is queued and not confirmed as sent yet.${after}`,
        tone: "accent",
      };
    case "leased":
      return {
        text: `Out for signature. ${name}'s invitation is being sent and not confirmed yet.${after}`,
        tone: "accent",
      };
    case "ended":
      return {
        text: "The agreement has ended, so no invitation is going out.",
        tone: "warning",
      };
    case "failed":
      return {
        text: `Out for signature, but ${name}'s invitation failed and is not confirmed as sent.${after}`,
        tone: "warning",
      };
    default:
      return {
        text: `Out for signature. ${name}'s invitation is not confirmed as sent.${after}`,
        tone: "warning",
      };
  }
}

/** A guest's invitation, in words that never claim more than the server knows. */
function invitationLine(invitation: InvitationView): { text: string; warn: boolean } {
  switch (invitation.state) {
    case "sent":
      return {
        text: invitation.sentAt
          ? `Invitation sent ${formatDateTime(invitation.sentAt)}`
          : "Invitation sent",
        warn: false,
      };
    case "pending":
      return { text: "Invitation queued, not sent yet", warn: false };
    case "sending":
      return { text: "Invitation being sent, not confirmed yet", warn: false };
    case "failed":
      return { text: "Invitation failed, not confirmed as sent", warn: true };
    default:
      return { text: "Invitation not confirmed as sent", warn: true };
  }
}

/** Guests in signing order: by position, or as listed (already in order) where there is none. */
function inSigningOrder(guests: readonly GuestView[]) {
  return guests
    .map((guest, index) => ({
      guest,
      position:
        typeof guest.position === "number" &&
        Number.isSafeInteger(guest.position) &&
        guest.position > 0
          ? guest.position
          : index + 1,
    }))
    .sort((left, right) => left.position - right.position);
}

function Pill({ label, tone }: { label: string; tone: Tone }) {
  return <span className={cn("pill shrink-0", `pill-${tone}`)}>{dualLabel(label)}</span>;
}

function Row({ label, children }: { children: ReactNode; label: string }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[13rem_1fr] sm:gap-4">
      <dt className="text-[0.8125rem] font-semibold text-(--secondary)">
        {dualLabel(label)}
      </dt>
      <dd className="min-w-0 text-sm text-(--fg)">{children}</dd>
    </div>
  );
}

type LoadState =
  | { status: "loading" }
  | { status: "not-found" }
  | { message: string; status: "error" }
  | { status: "ready"; view: TenantAgreementView };

type DraftReviewRead = {
  revision: number;
  id: string;
  reads: number;
} & ({ review: MainnetAgreementReviewData } | { error: string });

/**
 * How many guests an agreement kept as a template may have, by its record
 * version: two for version 1, 1 to 10 for version 2. The server holds the
 * same bounds.
 */
function canKeepAsTemplate(recordVersion: number, guestCount: number) {
  return recordVersion === 1
    ? guestCount === 2
    : recordVersion === 2 && guestCount >= 1 && guestCount <= 10;
}

/** How a template's guests are invited: in role order, or all at once. */
type TemplateRouting = "ordered" | "parallel" | "mixed" | "conditional";

/**
 * "First role (signs first)", "Third role (signs after the second)" and so
 * on; in parallel, where the role's place decides only whose fields are
 * whose, "First role", "Second role" and so on.
 */
function roleInputLabel(
  index: number,
  count: number,
  routing: TemplateRouting = "ordered",
): string {
  if (count === 1) {
    return "Role (the only signer)";
  }

  if (routing !== "ordered") {
    return `${signingPlace(index)} role`;
  }

  return index === 0
    ? `${signingPlace(index)} role (signs first)`
    : `${signingPlace(index)} role (signs after the ${SIGNING_ORDINALS[index - 1]!})`;
}

/** The two ways a template's guests can be invited, as the form offers them. */
const ROUTING_OPTIONS: ReadonlyArray<{
  hint: string;
  label: string;
  value: TemplateRouting;
}> = [
  {
    hint: "Guests sign one after another, in role order. Each is invited once Dual confirms the signature before theirs.",
    label: "Ordered",
    value: "ordered",
  },
  {
    hint: "Invite every guest together. They can sign in any order and fill the fields assigned to their role.",
    label: "Parallel",
    value: "parallel",
  },
  { hint: "Invite each group together. The next group waits until every earlier signature is confirmed on Dual.", label: "Signing groups", value: "mixed" },
  {
    hint: "Choose between inviting all guests together or inviting them in order based on the agreement value.",
    label: "Conditional",
    value: "conditional",
  },
];

/**
 * Keeps the agreement's PDF and fields as an agreement template, one role
 * for each guest, in role order, and how a draft from it invites its
 * guests: ordered (the default) or parallel. The guests, what they entered
 * and the record stay here.
 */
function SaveAsTemplate({
  envelopeId,
  guestCount,
  onCancel,
  onSaved,
  recordVersion,
  title,
}: {
  envelopeId: string;
  /** How many guests sign, so how many roles the template has. */
  guestCount: number;
  onCancel: () => void;
  onSaved: (name: string, routing: TemplateRouting) => void;
  /** The agreement's own record version: a version 1 one kept as parallel makes a version 2 template. */
  recordVersion: number;
  title: string;
}) {
  const router = useRouter();
  const formId = useId();
  const nameId = `${formId}-name`;
  const roleId = (index: number) => `${formId}-role-${String(index)}`;
  const routingId = (value: TemplateRouting) => `${formId}-routing-${value}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [routing, setRouting] = useState<TemplateRouting>("ordered");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy) {
      return;
    }

    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "").trim();
    const groups = [1];
    if (routing === "mixed") {
      for (let index = 1; index < guestCount; index += 1) {
        const previous = groups[index - 1]!;
        groups.push(form.has(`together-${index}`) ? previous : previous + 1);
      }
    }

    setBusy(true);
    setError(null);

    // One label per guest, in role order; one left empty is called by its
    // place ("First signer", "Second signer" and so on).
    const approverWalletId = text("approverWalletId");
    // An ordered review route instead of one approver, when chosen.
    const approvalRoute = approvalRouteFromForm(form);
    const result = await postWorkspace<{
      template?: { id: string; name: string };
    }>(`/api/workspace/agreements/${envelopeId}/template`, {
      approvalRequired: form.has("approvalRequired"),
      ...(approvalRoute ? { approvalRoute } : approverWalletId ? { approverWalletId } : {}),
      name: text("name"),
      roleNames: Array.from(
        { length: guestCount },
        (_, index) =>
          text(`role-${String(index)}`) || defaultTemplateRoleName(index),
      ),
      routing,
      ...(routing === "mixed" ? { groups } : {}),
      ...(routing === "conditional" ? { threshold: text("threshold") } : {}),
    });

    setBusy(false);

    if (result.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }

    if (!result.ok || !result.data?.template) {
      setError(
        result.data?.error ?? "The template could not be saved. Try again.",
      );
      return;
    }

    onSaved(result.data.template.name, routing);
  }

  const label = "block text-[0.8125rem] font-semibold text-(--secondary)";

  return (
    <form className="well space-y-4 p-5" onSubmit={(event) => void submit(event)}>
      <div className="space-y-1">
        <p className="text-[0.9375rem] font-bold text-(--fg)">Save as template</p>
        <p className="text-sm leading-6 text-(--secondary)">
          Saves the uploaded PDF and field placements under reusable role
          labels. Name a new guest for each role when you use the template.
        </p>
      </div>
      <div className="space-y-1.5">
        <label className={label} htmlFor={nameId}>
          Template name
        </label>
        <input
          className="field-input"
          defaultValue={title}
          id={nameId}
          maxLength={160}
          name="name"
          required
          type="text"
        />
      </div>
      {/* One guest signs alone: there is no order to choose. */}
      {guestCount > 1 ? (
        <fieldset className="space-y-2" disabled={busy}>
          <legend className={label}>How the guests sign</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            {ROUTING_OPTIONS.map((option) => (
              <div
                className={cn(
                  "flex items-start gap-3 rounded-2xl border px-4 py-3",
                  routing === option.value
                    ? "border-(--accent) bg-(--accent-softer)"
                    : "border-(--border)",
                )}
                key={option.value}
              >
                <input
                  aria-describedby={`${routingId(option.value)}-hint`}
                  checked={routing === option.value}
                  className="mt-1"
                  id={routingId(option.value)}
                  name="routing"
                  onChange={() => setRouting(option.value)}
                  type="radio"
                  value={option.value}
                />
                <div className="space-y-0.5">
                  <label
                    className="block text-sm font-bold text-(--fg)"
                    htmlFor={routingId(option.value)}
                  >
                    {option.label}
                  </label>
                  <p
                    className="text-xs leading-5 text-(--secondary)"
                    id={`${routingId(option.value)}-hint`}
                  >
                    {option.hint}
                  </p>
                </div>
              </div>
            ))}
          </div>
          {routing === "conditional" ? (
            <div className="space-y-1.5 pt-2">
              <label className={label} htmlFor={`${formId}-threshold`}>
                Agreement value threshold
              </label>
              <input
                aria-describedby={`${formId}-threshold-hint`}
                className="field-input sm:max-w-64"
                id={`${formId}-threshold`}
                inputMode="numeric"
                min={1}
                max={999999999}
                name="threshold"
                required
                step={1}
                type="number"
              />
              <p className="text-xs leading-5 text-(--secondary)" id={`${formId}-threshold-hint`}>
                Below this value, guests are invited together. At this value or above, they sign in role order.
              </p>
            </div>
          ) : null}
          {routing !== "ordered" && recordVersion === 1 ? (
            <p className="text-xs text-(--tertiary)">
              This two-guest agreement stays as it is; the template is kept
              for guests named one by one, so they can be invited together.
            </p>
          ) : null}
        </fieldset>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        {Array.from({ length: guestCount }, (_, index) => (
          <div className="space-y-1.5" key={index}>
            <label className={label} htmlFor={roleId(index)}>
              {roleInputLabel(index, guestCount, routing)}
            </label>
            <input
              autoComplete="off"
              className="field-input"
              id={roleId(index)}
              maxLength={60}
              name={`role-${String(index)}`}
              placeholder={defaultTemplateRoleName(index)}
              type="text"
            />
            {routing === "mixed" && index === 0 ? (
              <p className="text-xs text-(--secondary)">
                Starts the first signing group
              </p>
            ) : null}
            {routing === "mixed" && index > 0 ? (
              <label className="flex items-center gap-2 text-xs text-(--secondary)">
                <input
                  className="size-4 accent-(--accent)"
                  name={`together-${index}`}
                  type="checkbox"
                />
                Invite together with the previous signer
              </label>
            ) : null}
          </div>
        ))}
      </div>
      <p className="text-xs text-(--tertiary)">
        {routing !== "ordered"
          ? "Role labels are optional. Empty labels use the role's position, such as “First signer”."
          : "Role labels are optional. Empty labels use the signing position, such as “First signer”."}
      </p>
      <TemplateApprovalFields disabled={busy} />
      {error ? (
        <p
          className="rounded-2xl bg-(--danger-soft) px-4 py-3 text-sm font-semibold text-(--danger)"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy} type="submit">
          {busy ? "Saving…" : "Save template"}
        </Button>
        <button
          className="btn-quiet"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

export function WorkspaceAgreement({
  id,
  initialProgress,
  postQuantumCopy,
}: {
  id: string;
  initialProgress?: ProgressView;
  postQuantumCopy?: string;
}) {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const mainnet = useMainnetSigning();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reads, setReads] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const actionInFlight = useRef(false);
  const activeRead = useRef<AbortController | null>(null);
  const [recovery, setRecovery] = useState<(KickoffReadbackRequest & { id: string }) | null>(null);
  const [reviewRevision, setReviewRevision] = useState(0);
  const [draftReviewRead, setDraftReviewRead] = useState<DraftReviewRead | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    tone: NoticeTone;
  } | null>(null);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [feeConsent, setFeeConsent] = useState(false);
  const [feeReview, setFeeReview] = useState<{ review: MainnetActionFeeReview; action: string; extra: Record<string, unknown> } | null>(null);
  const [savedTemplate, setSavedTemplate] = useState<{
    name: string;
    routing: TemplateRouting;
  } | null>(null);

  const readAgreement = useCallback(async () => {
    activeRead.current?.abort();
    const controller = new AbortController();
    activeRead.current = controller;
    const response = await readWorkspaceAgreement(id, controller.signal);
    return controller.signal.aborted ? null : response;
  }, [id]);

  useEffect(() => {
    void readAgreement().then((response) => {
      if (!response) return;
      if (response.status === 401) {
        router.replace("/workspace/start?mode=sign-in&ended=1");
      } else if (response.status === 404 && response.code === "not_found") {
        setState({ status: "not-found" });
      } else if (response.view) {
        setState({ status: "ready", view: response.view });
      } else {
        setState({ message: response.error ?? "This agreement could not be read.", status: "error" });
      }
    });
    return () => activeRead.current?.abort();
  }, [readAgreement, reads, router]);

  // Reads the agreement again; a read still on its way is abandoned.
  const reload = useCallback(() => setReads((count) => count + 1), []);
  const view = state.status === "ready" ? state.view : null;
  const kickoff = view?.kickoff;
  const kickoffState = kickoff?.state;
  const kickoffRecovery = recovery?.id === id ? recovery : null;
  const reviewClosure = kickoff?.requiresOwnerClosure === true && !kickoff.resumeRecording;
  const reviewDraft = owner && !mainnet && !kickoffRecovery && view?.envelope.status === "draft" &&
    view.envelope.recordVersion === 2 && !view.record && !kickoff && view.next.step === "record";
  const draftReview = draftReviewRead?.id === id && draftReviewRead.revision === reviewRevision &&
    draftReviewRead.reads === reads ? draftReviewRead : null;

  useEffect(() => {
    if (!reviewDraft) return;
    const controller = new AbortController();
    const read = { revision: reviewRevision, id, reads };
    const error = "The current draft could not be reviewed. Use Check now to try again.";
    fetch(`/api/workspace/agreements/${encodeURIComponent(id)}/mainnet-review`, {
      cache: "no-store",
      signal: controller.signal,
    }).then(async (response) => {
      const payload = await response.json().catch(() => null) as { error?: string; review?: MainnetAgreementReviewData } | null;
      if (controller.signal.aborted) return;
      if (response.status === 401) {
        router.replace("/workspace/start?mode=sign-in&ended=1");
        return;
      }
      const review = payload?.review;
      if (response.ok && review?.id === id && /^[a-f0-9]{64}$/.test(review.digest) && !review.recordStarted) {
        setDraftReviewRead({ ...read, review });
      } else {
        setDraftReviewRead({ ...read, error: payload?.error ?? error });
      }
    }).catch(() => {
      if (!controller.signal.aborted) setDraftReviewRead({ ...read, error });
    });
    return () => controller.abort();
  }, [id, reads, reviewDraft, reviewRevision, router]);

  const reconcileKickoff = useCallback(async (request: KickoffReadbackRequest, background: boolean) => {
    const response = await readAgreement();
    if (!response) return;
    if (response.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }
    if (response.view) setState({ status: "ready", view: response.view });
    const outcome = kickoffReadbackOutcome(request, response.view);
    if (outcome.state === "unknown") {
      // A background Check now equivalent cannot invalidate a previously read status.
      if (!background) setRecovery({ ...request, id });
      return;
    }
    setRecovery(null);
    if (outcome.state === "rejected") {
      setProblem(outcome.message);
      if (request.action === "start") setReviewRevision((current) => current + 1);
    }
  }, [id, readAgreement, router]);

  const act = useCallback(
    async (action: string, extra: Record<string, unknown> = {}, background = false) => {
      if (actionInFlight.current || (kickoffRecovery && action !== "read_kickoff")) {
        return;
      }

      actionInFlight.current = true;
      setBusy(action);
      if (!background || !kickoffState || kickoffState === "started") {
        setProblem(null);
        setNotice(null);
      }

      if (action === "read_kickoff" && kickoffRecovery) {
        await reconcileKickoff(kickoffRecovery, background);
        actionInFlight.current = false;
        setBusy(null);
        return;
      }

      const endpoint = `/api/workspace/agreements/${id}${owner ? "" : "/approval"}`;
      const optionalCharge = ["withdraw", "correct", "resume_correction", "attest_closure"].includes(action) ||
        (action === "send" && extra.closureDeadline !== undefined) ||
        (action === "resume_kickoff" && reviewClosure);
      if (mainnet && owner && optionalCharge && !extra.mainnetReviewSha256) {
        const preview = await postWorkspace<{ feeReview?: MainnetActionFeeReview }>(endpoint, {
          action: "review_fees", request: { action, ...extra },
        });
        actionInFlight.current = false;
        setBusy(null);
        setFeeConsent(false);
        if (preview.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
        } else if (preview.ok && preview.data?.feeReview?.envelopeId === id) {
          setFeeReview({ review: preview.data.feeReview, action, extra });
        } else {
          setProblem(preview.data?.error ?? "The additional Mainnet fees could not be reviewed.");
          reload();
        }
        return;
      }
      setFeeReview(null);
      setFeeConsent(false);
      const result = await postWorkspace<{
        deleted?: boolean;
        redirectPath?: string;
        sent?: SentResult;
        view?: TenantAgreementView;
      }>(endpoint, { action, ...extra });

      const kickoffAction = action === "record" && extra.kickoff ? "start"
        : action === "resume_kickoff" ? "resume"
        : action === "check" && kickoffState && kickoffState !== "started" ? "check"
        : null;
      const actionView = result.data?.view?.envelope?.id === id ? result.data.view : undefined;
      if (kickoffAction && result.status !== 401 && (
        !result.ok || !actionView || (kickoffAction === "start" && !actionView.kickoff)
      )) {
        await reconcileKickoff({
          action: kickoffAction,
          code: result.data?.code,
          error: result.data?.error,
          status: result.status,
        }, background);
        actionInFlight.current = false;
        setBusy(null);
        return;
      }

      actionInFlight.current = false;
      setBusy(null);

      if (result.status === 401) {
        router.replace("/workspace/start?mode=sign-in&ended=1");
        return;
      }

      if (result.data?.deleted && result.data.redirectPath) {
        router.push(result.data.redirectPath);
        return;
      }

      if (actionView) {
        setState({ status: "ready", view: actionView });
      }

      if (!result.ok) {
        setProblem(result.data?.error ?? "That did not go through. Try again.");
        reload();
        return;
      }

      if (result.data?.sent) {
        setNotice(
          sentNotice(result.data.sent, result.data.view?.guests.length),
        );
      }
    },
    [id, kickoffState, kickoffRecovery, mainnet, owner, reconcileKickoff, reload, reviewClosure, router],
  );

  const waiting = view
    ? WAITING_STEPS.test(view.next.step) || view.approval?.state === "pending" || kickoff?.state === "pending"
    : false;

  const checkingMemberDecision =
    !owner && view?.approval?.canCheck === true;

  // Owners can also advance signing. A member's check only reads back their
  // existing approval, and other teammates only refresh the agreement.
  useEffect(() => {
    if ((!waiting && !kickoffRecovery) || feeReview) {
      return;
    }

    const timer = setInterval(() => {
      if (kickoffRecovery) {
        void act("read_kickoff", {}, true);
      } else if (owner || checkingMemberDecision) {
        void act("check", {}, true);
      } else {
        reload();
      }
    }, 30_000);

    return () => clearInterval(timer);
  }, [act, checkingMemberDecision, feeReview, kickoffRecovery, owner, reload, waiting]);

  if (state.status === "loading") {
    return (
      <section aria-busy="true" className="panel p-6 sm:p-8">
        <PanelSkeleton rows={6} />
      </section>
    );
  }

  if (state.status === "not-found") {
    return (
      <section aria-label="Agreement unavailable" className="panel p-6 sm:p-8" role="alert">
        <EmptyState
          title="Agreement unavailable in this workspace"
          body="Open your agreements to find a document you can access here."
          action={<Link className="btn-quiet" href="/workspace/agreements">Back to Prepare &amp; send</Link>}
        />
      </section>
    );
  }
  if (state.status === "error") {
    return <LoadError message={state.message} onRetry={reload} />;
  }

  const { approval, correction, envelope, guests, next, record, quoteHistory } = state.view;
  const quoteVersion = quoteHistory?.versions.find((version) => version.id === envelope.id);
  const savedDeadline = record?.closure?.deadline;

  const reviewControlsNext =
    approval && approval.state !== "approved" && approval.state !== "awaiting-issuance";
  const released = record?.released.completion ?? false;
  const canArchive =
    owner && record?.published && envelope.status === "completed";
  const ordered = inSigningOrder(guests);
  // Every guest invited at Send, in any order (absent from older servers:
  // ordered).
  const activeRouting = record?.routing ?? envelope.routing;
  const firstGuests = firstInvitationGuests(ordered.map(({ guest }) => guest), activeRouting);
  const automaticInvitations = envelope.recordVersion === 2;
  const preview = draftReview && "review" in draftReview ? draftReview.review : null;
  const previewMatches = preview?.signingNetwork === "sandbox" &&
    preview.title === envelope.title && preview.document.filename === envelope.filename &&
    preview.document.pages === envelope.pageCount && preview.routing === activeRouting &&
    Boolean(preview.approval) === Boolean(approval) &&
    preview.recipients.length === ordered.length && preview.recipients.every((recipient, index) => {
      const { guest, position } = ordered[index]!;
      return recipient.position === position && recipient.email === guest.email && recipient.name === guest.name;
    });
  const signingReviewKey = JSON.stringify([
    envelope.id, reviewRevision, activeRouting, savedDeadline,
    preview?.digest,
    guests.map(({ name, email, position, hasSignatureField }) => [name, email, position, hasSignatureField]),
  ]);

  const mixedPlan = activeRouting?.startsWith("mixed:") ? activeRouting.slice(6) : null;
  const parallel = activeRouting === "parallel";
  const pendingDraftGuestLabel = envelope.status === "draft" && !envelope.expired
    ? (record ? "Waiting for invitation" : "Waiting for agreement to start")
    : undefined;
  const preparingDraft =
    owner && !kickoffRecovery && !reviewControlsNext && envelope.status === "draft" && !record && !kickoff && next.step === "record";
  const kickoffPending = owner && envelope.status === "draft" && kickoff &&
    kickoff.state !== "started" && approval?.state !== "rejected";
  const documentUrl = `/api/workspace/agreements/${envelope.id}/document`;
  const openDocument = (
    <a
      className={preparingDraft ? "btn-quiet" : "font-semibold underline-offset-4 hover:underline"}
      href={documentUrl}
      rel="noopener"
      target="_blank"
    >
      Open the document
    </a>
  );
  const startAgreement = owner && !mainnet && !kickoff && !kickoffRecovery && next.step === "record" && (record || !automaticInvitations) ? (
    <Button
      className={preparingDraft ? "max-w-full whitespace-normal text-left" : undefined}
      disabled={busy !== null}
      onClick={() => void act("record")}
    >
      {dualLabel(busy === "record"
        ? "Starting agreement on Dual…"
        : record
          ? "Resume setup"
          : "Start agreement on Dual")}
    </Button>
  ) : null;
  const editFields = owner && !kickoffRecovery && envelope.status === "draft" && !record && correction?.state !== "replacement" ? (
    <Link
      aria-disabled={busy !== null}
      className={cn("btn-quiet", busy !== null && "pointer-events-none opacity-60")}
      href={`/workspace/agreements/${envelope.id}/fields`}
    >
      <PenLine aria-hidden="true" className="size-4" />
      Edit fields
    </Link>
  ) : null;
  const reviewFees = mainnet && preparingDraft ? (
    <Button
      asChild
      className="max-w-full whitespace-normal text-left"
    >
      <Link href={`/workspace/mainnet/review/${envelope.id}`}>Review Mainnet fees</Link>
    </Button>
  ) : null;
  const draftActions = {
    review: <>{openDocument}<a className="btn-quiet" href="#agreement-guests">View guests</a></>,
    fields: editFields,
    record: <>{startAgreement}{reviewFees}</>,
    send: null,
  };
  const inlineKickoff = preparingDraft && automaticInvitations && !mainnet;
  const isDraft = envelope.status === "draft";
  const agreementProgress = (
    <ItemProgress
      kind="agreement"
      id={envelope.id}
      network={mainnet ? "mainnet" : "sandbox"}
      source={state.view}
      initialView={initialProgress}
      preparationHref={preparingDraft ? "#prepare-draft-heading" : undefined}
    />
  );
  // The stage the agreement waits on now: the first not yet confirmed on Dual.
  const gate = NO_GATE_STEPS.has(next.step) || (kickoffPending && record?.stages.some(
    (stage) => stage.stage === "issued" && stage.state === "confirmed",
  ))
    ? null
    : (record?.stages.find((stage) => stage.state !== "confirmed")?.stage ?? null);

  return (
    <div className="space-y-5">
      <Link
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-(--secondary) hover:text-(--fg)"
        href="/workspace/agreements"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        Prepare &amp; send
      </Link>

      <section className="panel space-y-4 px-6 py-6 sm:px-8 sm:py-7">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <h1 className="break-words text-[clamp(1.5rem,3vw,1.875rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
              {envelope.title}
            </h1>
            <p className="text-sm text-(--secondary)">
              {quoteVersion && quoteVersion.label !== envelope.title ? <strong>{quoteVersion.label} · </strong> : null}
              {envelope.filename} · {envelope.pageCount} page
              {envelope.pageCount === 1 ? "" : "s"}
              {preparingDraft ? null : <> · {openDocument}</>}
            </p>
            {mixedPlan ? <p className="text-sm text-(--secondary)">Signing groups: {mixedPlan}. Each group is invited together after every earlier signature is confirmed.</p> : null}
            {parallel ? (
              <p className="flex flex-wrap items-center gap-2 text-sm text-(--secondary)">
                <Pill label="Parallel" tone="accent" />
                Every guest is invited at once and signs in any order.
              </p>
            ) : null}
          </div>
          {owner ? (
            <RefreshButton
              busy={busy === "check" || busy === "read_kickoff"}
              label="Check now"
              onRefresh={() => {
                if (kickoffRecovery) {
                  void act("read_kickoff");
                  return;
                }
                setReviewRevision((current) => current + 1);
                void act(
                  "check",
                  next.step === "action_needed" ? { submitHeld: true } : {},
                );
              }}
            />
          ) : (
            <RefreshButton busy={false} onRefresh={reload} />
          )}
        </div>

        {!isDraft && agreementProgress}

        {envelope.status === "completed" && quoteVersion && (
          <Link className="btn-quiet" href={`/workspace/jobs/${encodeURIComponent(envelope.id)}`}>
            Open job card
          </Link>
        )}

        {owner && !kickoffRecovery && envelope.status === "draft" && !record ? (
          <WorkspaceAgentDraftSource envelopeId={envelope.id} />
        ) : null}
        {quoteHistory ? (
          <WorkspaceQuoteVersions history={quoteHistory} viewingId={envelope.id} surface="agreements" />
        ) : null}
        {owner && !mainnet && (envelope.status === "draft" || envelope.status === "completed") && (
          <AgreementPayment
            id={envelope.id}
            edit={!kickoffRecovery && envelope.status === "draft" && !record && envelope.recordVersion === 2}
            onTermsSaved={() => setReviewRevision((current) => current + 1)}
          />
        )}
        {kickoffRecovery ? (
          <div className="well space-y-1 p-5" role="status">
            <p className="text-[0.9375rem] font-bold text-(--fg)">Kickoff status unconfirmed</p>
            <p className="text-sm leading-6 text-(--secondary)">
              Use Check now to look up the latest saved agreement status.
            </p>
          </div>
        ) : preparingDraft ? (
          <section aria-labelledby="prepare-draft-heading" className="well space-y-3 p-4 sm:p-5">
            <h2 id="prepare-draft-heading" tabIndex={-1} className="scroll-mt-28 text-[0.9375rem] font-bold text-(--fg)">
              Prepare to send
            </h2>
            <PostQuantumSigningNote copy={postQuantumCopy} />
            <ol className="list-decimal divide-y divide-(--border) pl-5 text-sm leading-6 text-(--secondary)">
              {draftGuidance({
                mainnet,
                replacement: correction?.state === "replacement",
                automaticInvitations,
                approvalRequired: Boolean(approval),
                guests,
                routing: activeRouting,
              }).map(({ step, title, detail }) => (
                <li className="py-3 first:pt-0 last:pb-0" key={step}>
                  <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4">
                    <div className="min-w-0">
                      <p className="font-bold text-(--fg)">{dualLabel(title)}</p>
                      <p>{dualLabel(detail)}</p>
                    </div>
                    {draftActions[step] ? (
                      <div className="flex flex-wrap items-center gap-2 md:shrink-0 md:justify-end">
                        {draftActions[step]}
                      </div>
                    ) : null}
                  </div>
                  {step === "record" && inlineKickoff ? (
                    <div className="mt-4">
                      {!draftReview && <p className="text-sm text-(--secondary)" role="status">Checking the current draft…</p>}
                      {draftReview && "error" in draftReview && <p className="text-sm text-(--danger)" role="alert">{draftReview.error}</p>}
                      {preview && !previewMatches && (
                        <p className="text-sm text-(--danger)" role="alert">The draft changed during review. Use Check now to load the current document and guests.</p>
                      )}
                      {preview && previewMatches && (
                        <details className="mb-3 text-sm">
                          <summary className="cursor-pointer font-semibold">
                            {preview.document.filename} · {preview.fieldCount} signing {preview.fieldCount === 1 ? "field" : "fields"}
                          </summary>
                          <p className="wrap-anywhere">PDF SHA-256 <code>{preview.document.sha256}</code></p>
                        </details>
                      )}
                      {preview && preview.problems.length > 0 && (
                        <ul className="mb-3 list-disc pl-5 text-sm text-(--secondary)">
                          {preview.problems.map((issue) => <li key={issue}>{dualLabel(issue)}</li>)}
                        </ul>
                      )}
                      <WorkspaceSendReview
                        key={signingReviewKey}
                        agreementTitle={envelope.title}
                        allowClosure
                        allowRehearsal
                        approvalRequired={Boolean(approval)}
                        busy={busy === "record"}
                        disabled={busy !== null || !previewMatches || preview.problems.length > 0}
                        firstGuests={previewMatches ? preview.recipients.filter((guest) => guest.group === 1) : firstGuests}
                        kickoff
                        mainnet={false}
                        onConfirm={(terms) => {
                          if (previewMatches) void act("record", { kickoff: terms, draftReviewSha256: preview.digest });
                        }}
                        submitLabel="Start and send"
                        busyLabel="Starting agreement…"
                      />
                    </div>
                  ) : null}
                </li>
              ))}
            </ol>
          </section>
        ) : kickoffPending ? (
          <div className="well space-y-3 p-5">
            <div className="space-y-1" role="status">
              <p className="text-[0.9375rem] font-bold text-(--fg)">
                {kickoff.state === "needs_owner"
                  ? kickoff.canResume ? "Kickoff needs your review" : "Invitations on hold"
                  : "First invitations"}
              </p>
              <p className="text-sm leading-6 text-(--secondary)">
                {dualLabel(savedKickoffStatus(state.view))}
                {" "}<a className="font-semibold underline-offset-4 hover:underline" href="#agreement-guests">View guests</a>
              </p>
              {kickoff.closureDeadline ? (
                <p className="text-sm text-(--secondary)">Reviewed signing deadline · {formatDateTime(kickoff.closureDeadline * 1000)}</p>
              ) : kickoff.expiresInDays ? (
                <p className="text-sm text-(--secondary)">Signing period · {kickoff.expiresInDays} {kickoff.expiresInDays === 1 ? "day" : "days"}</p>
              ) : null}
            </div>
            {kickoff.state === "needs_owner" && kickoff.canResume === true && (
              <Button
                disabled={busy !== null}
                onClick={() => void act("resume_kickoff", { confirm: true })}
                type="button"
              >
                {busy === "resume_kickoff" ? "Checking setup…" : reviewClosure
                  ? mainnet ? "Review closure fee" : "Authorize closure policy"
                  : "Resume setup"}
              </Button>
            )}
          </div>
        ) : owner && !reviewControlsNext ? (
          <div className="well space-y-1 p-5" role="status">
            <p className="text-[0.9375rem] font-bold text-(--fg)">What happens next</p>
            <p className="text-sm leading-6 text-(--secondary)">{next.detail}</p>
          </div>
        ) : !owner && !approval && envelope.status === "draft" ? (
          <p className="well p-5 text-sm text-(--secondary)">
            Draft. The workspace owner is preparing this agreement.
          </p>
        ) : null}

        <Dialog open={feeReview !== null} onOpenChange={(open) => { if (!open) { setFeeReview(null); setFeeConsent(false); } }}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Review additional Mainnet fees</DialogTitle>
              <DialogDescription>{feeReview?.review.label}</DialogDescription>
            </DialogHeader>
            {feeReview && <div className="space-y-3 text-sm">
              <p>This operation records up to {feeReview.review.maximumActions}<DualText> additional action on Dual Mainnet, paid from </DualText><strong>{feeReview.review.organizationName}</strong>. The exact network fee is unquoted.</p>
              <p className="break-all">Organization · {feeReview.review.organizationId}</p>
              <p>Agreement · {envelope.title}</p>
              {typeof feeReview.extra.email === "string" && <p>Corrected guest {String(feeReview.extra.position)} · {feeReview.extra.email}</p>}
              {typeof feeReview.extra.closureDeadline === "number" && <p>Signing deadline · {formatDateTime(feeReview.extra.closureDeadline * 1000)}</p>}
              {feeReview.action === "resume_kickoff" && kickoff?.closureDeadline && <p>Signing deadline · {formatDateTime(kickoff.closureDeadline * 1000)}</p>}
              {feeReview.action === "attest_closure" && <p>Captured closure · {record?.closure?.kind} · last recorded stage {record?.closure?.lastStage}</p>}
              {["correct", "resume_correction"].includes(feeReview.action) && <p>The replacement remains a local draft until you separately review and record it.</p>}
              {["send", "resume_kickoff"].includes(feeReview.action) && <p>A later closure attestation needs its own fee approval. Declining or expiry cannot spend additional fees automatically.</p>}
              <label className="flex items-start gap-3"><input type="checkbox" checked={feeConsent} onChange={(event) => setFeeConsent(event.target.checked)} />I authorize this operation and its real Mainnet fee for this organization.</label>
            </div>}
            <DialogFooter>
              <Button variant="outline" onClick={() => { setFeeReview(null); setFeeConsent(false); }}>Cancel</Button>
              <Button disabled={!feeConsent || busy !== null || !feeReview} onClick={() => {
                if (feeReview) void act(feeReview.action, { ...feeReview.extra, confirm: true, mainnetReviewSha256: feeReview.review.digest });
              }}>Authorize and continue</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {problem ? (
          <p
            className="rounded-2xl bg-(--danger-soft) px-4 py-3 text-sm font-semibold text-(--danger)"
            role="alert"
          >
            {problem}
          </p>
        ) : null}
        {notice ? (
          <p
            className={cn(
              "rounded-2xl px-4 py-3 text-sm font-semibold",
              notice.tone === "success" && "bg-(--success-soft) text-(--success)",
              notice.tone === "accent" && "bg-(--accent-softer) text-(--accent-ink)",
              notice.tone === "warning" && "bg-(--warning-soft) text-(--warning)",
            )}
            role="status"
          >
            {dualLabel(notice.text)}
          </p>
        ) : null}
        {savedTemplate ? (
          <p
            className="rounded-2xl bg-(--success-soft) px-4 py-3 text-sm font-semibold text-(--success)"
            role="status"
          >
            Saved &ldquo;{savedTemplate.name}&rdquo; as an agreement template
            {savedTemplate.routing === "parallel"
              ? " whose guests are all invited together and sign in any order"
              : ""}
            .{" "}
            <Link
              className="underline underline-offset-4"
              href="/workspace/agreements/templates"
            >
              Agreement templates
            </Link>
          </p>
        ) : null}

        {envelope.certificateSigning && (
          <p className="well p-4 text-sm">
            Each guest must confirm their email and sign with a certificate in their own name
            {envelope.certificateProviderName ? ` through ${envelope.certificateProviderName}` : ""}.
          </p>
        )}
        {!envelope.documentPackage && envelope.sourceSha256 && (
          <WorkspaceFileUses sha256={envelope.sourceSha256} />
        )}
        {envelope.documentPackage && (
          <section
            className="space-y-3 rounded-2xl border border-(--border) p-4"
            aria-label="Document package"
          >
            <div
              className="border-l-4 pl-3"
              style={{ borderColor: envelope.documentPackage.brand.color }}
            >
              <p className="text-sm font-semibold">
                {envelope.documentPackage.brand.workspace}
              </p>
              <h3 className="text-lg font-bold">{envelope.documentPackage.brand.title}</h3>
            </div>
            <ol className="space-y-1 text-sm">
              {envelope.documentPackage.documents.map((doc, index) => (
                <li key={index} className="flex flex-wrap justify-between gap-x-3">
                  <div className="min-w-0"><span className="break-all">{doc.filename}</span>
                    <WorkspaceFileUses sha256={doc.original_sha256} />
                  </div>
                  <span className="text-(--secondary)">
                    {doc.first_page === doc.last_page
                      ? "Page " + doc.first_page
                      : "Pages " + doc.first_page + "–" + doc.last_page}
                  </span>
                </li>
              ))}
            </ol>
            <details className="space-y-2 text-sm">
              <summary className="cursor-pointer font-semibold">
                Original file fingerprints
              </summary>
              <p className="text-(--secondary)">
                {dualLabel(record?.objectId
                  ? "The Dual record commits to these original SHA-256 fingerprints in document order through the private agreement manifest."
                  : "Recording this package on Dual will commit to these original SHA-256 fingerprints in document order.")}
              </p>
              <ol className="list-decimal space-y-1 pl-5 font-mono text-xs">
                {envelope.documentPackage.documents.map((doc, index) => (
                  <li key={index} className="break-all">{doc.original_sha256}</li>
                ))}
              </ol>
            </details>
            {preparingDraft ? null : (
              <a className="btn-quiet" href={documentUrl} target="_blank" rel="noreferrer">
                Review package PDF
              </a>
            )}
          </section>
        )}
        {released && record?.privateReceipt ? (
          <p className="text-sm text-(--secondary)">
            Share the verification bundle with the intended recipient so they
            can check the sealed PDF and holder receipt in one step.
          </p>
        ) : null}
        <div
          aria-label={preparingDraft ? "Draft actions" : undefined}
          className={cn("flex flex-wrap items-center gap-2", preparingDraft && "border-t border-(--border) pt-4")}
          role={preparingDraft ? "group" : undefined}
        >
          {preparingDraft ? null : <>{startAgreement}{editFields}</>}
          {/* A template is kept from a draft or a signed agreement, one role per guest. */}
          {owner &&
          (envelope.status === "draft" || envelope.status === "completed") &&
          !envelope.certificateSigning && canKeepAsTemplate(envelope.recordVersion, guests.length) &&
          !savingTemplate ? (
            <button
              className="btn-quiet"
              disabled={busy !== null}
              onClick={() => {
                setSavedTemplate(null);
                setSavingTemplate(true);
              }}
              type="button"
            >
              <Copy aria-hidden="true" className="size-4" />
              Save as template
            </button>
          ) : null}
          {owner && !kickoffRecovery && envelope.status === "draft" ? (
            <button
              className="btn-quiet btn-quiet-danger"
              disabled={busy !== null}
              onClick={() => void act("delete")}
              type="button"
            >
              Delete the draft
            </button>
          ) : null}
          {released ? (
            <>
              {record?.privateReceipt ? (
                <a
                  className="btn-quiet"
                  href={`/api/workspace/agreements/${envelope.id}/download?file=verification-bundle`}
                >
                  <Download aria-hidden="true" className="size-4" />
                  Download verification bundle
                </a>
              ) : null}
              <a
                className="btn-quiet"
                href={`/api/workspace/agreements/${envelope.id}/download?file=signed`}
              >
                <Download aria-hidden="true" className="size-4" />
                Sealed PDF
              </a>
              <a
                className="btn-quiet"
                href={`/api/workspace/agreements/${envelope.id}/download?file=evidence`}
              >
                <Download aria-hidden="true" className="size-4" />
                Certificate
              </a>
              {record?.privateReceipt ? (
                <>
                <a
                  className="btn-quiet"
                  href={`/api/workspace/agreements/${envelope.id}/download?file=holder-receipt`}
                >
                  <Download aria-hidden="true" className="size-4" />
                  Holder receipt
                </a>
                <a className="btn-quiet" href={`/api/workspace/agreements/${envelope.id}/download?file=receipt-fingerprint`}>Receipt fingerprint</a>
                </>
              ) : null}
            </>
          ) : null}
          {canArchive && !mainnet ? (
            <a className="btn-quiet" href="#archive-and-recover">
              <Archive aria-hidden="true" className="size-4" />
              Archive and recover
            </a>
          ) : null}
          {record?.published && !record.privateReceipt ? (
            <a className="btn-quiet" href={record.verifyPath}>
              <ShieldCheck aria-hidden="true" className="size-4" />
              Public verification
            </a>
          ) : null}
          {record?.privateReceipt ? (
            <a className="btn-quiet" href="/verify/tenant">
              <ShieldCheck aria-hidden="true" className="size-4" />
              Verify sealed agreement
            </a>
          ) : null}
          {owner ? (
            <a className="btn-quiet" href={`/api/workspace/agreements/${envelope.id}/audit`}>
              <Download aria-hidden="true" className="size-4" />
              Audit trail
            </a>
          ) : null}
          {preparingDraft && !mainnet ? (
            <Link className="btn-quiet" href={`/workspace/mainnet/review/${envelope.id}`}>View Mainnet fee information</Link>
          ) : null}
        </div>

        {owner && savingTemplate ? (
          <SaveAsTemplate
            envelopeId={envelope.id}
            guestCount={guests.length}
            onCancel={() => setSavingTemplate(false)}
            onSaved={(name, routing) => {
              setSavingTemplate(false);
              setSavedTemplate({ name, routing });
            }}
            recordVersion={envelope.recordVersion}
            title={envelope.title}
          />
        ) : null}

        {canArchive ? (
          <AgreementArchive
            id={envelope.id}
            reference={record.businessRef}
            sandbox={!mainnet}
          />
        ) : null}

        {approval ? (
          <WorkspaceApproval
            approval={approval}
            busy={busy !== null}
            canDecide={!kickoffRecovery && envelope.status === "draft" && (approval.canDecide ?? (owner && !approval.approver))}
            onCheck={checkingMemberDecision ? () => void act("check") : undefined}
            onDecision={(decision) => void act(decision, { confirm: true })}
          />
        ) : null}

        {owner &&
          !envelope.certificateSigning && state.view.withdrawal?.state === "available" &&
          !correction &&
          guests.some((guest) => guest.signedAt !== null) && (
            <p className="text-sm text-(--secondary)"><DualText>
              A recipient correction can continue once Dual confirms earlier signatures in
              recipient order on an original version-two agreement. Use Check now to reconcile
              a recent signature.
            </DualText></p>
          )}
        {owner && !envelope.certificateSigning && (
          <WorkspaceRecipientCorrection
            key={envelope.id}
            busy={busy !== null}
            correction={correction}
            guests={guests}
            onCorrect={(position, email) => void act("correct", { position, email, confirm: true })}
            onResume={() => void act("resume_correction")}
          />
        )}

        {record?.closure && envelope.status !== "draft" && <div className="well space-y-2 p-4">
          <p className="font-semibold">Agreement closure</p>
          {record.closure.policy && record.closure.privateFingerprint && (
            <a className="text-sm underline" href={`https://${mainnet ? "api" : "api-sandbox"}.dual.network/public/objects/${record.closure.policy}`} target="_blank" rel="noopener noreferrer">View public policy fingerprint</a>
          )}
          <p className="text-sm">{record.closure.kind === "declined" ? `Guest ${record.closure.position} declined. Signing is closed.`
            : record.closure.kind === "expired" || envelope.expired ? "The signing deadline has passed. Signing is closed."
            : `The closure policy sets the signing deadline to ${formatDateTime(record.closure.deadline*1000)}.`}</p>
          {record.closure.reason && <p className="text-sm">Guest’s reason · {record.closure.reason}</p>}
          {record.closure.lastAction && <p className="text-sm break-all">Last recorded stage · {record.closure.lastStage} · {record.closure.lastAction}</p>}
          {record.closure.state === "confirmed" && record.closure.receipt ? <p className="text-sm break-all"><DualText>Owner attestation verified on Dual · object </DualText>{record.closure.receipt.objectId} · action {record.closure.receipt.actionId} · state change {record.closure.receipt.changeId}</p>
            : record.closure.state === "checking" ? <p className="text-sm"><DualText>Awaiting exact Dual readback. Check now to verify the saved action.</DualText></p>
            : record.closure.state === "held" ? <p className="text-sm"><DualText>Signing is closed. Dual could not confirm the policy and original agreement at the reviewed stage.</DualText></p>
            : record.closure.state === "awaiting_owner" ? <p className="text-sm">The closure is awaiting the workspace owner’s attestation.</p> : null}
          {owner && ["held","awaiting_owner"].includes(record.closure.state) && <Button disabled={busy!==null}
            onClick={()=>void act("attest_closure",{confirm:true,review:record.closure!.review})}><DualText>Attest closure on Dual</DualText></Button>}
        </div>}
        <WorkspaceWithdrawal
          busy={busy !== null}
          onWithdraw={() => void act("withdraw", { confirm: true })}
          withdrawal={state.view.withdrawal}
        />

        {owner && envelope.status === "sent" && envelope.recordVersion === 2 && record && (
          <WorkspaceInvitationControls agreementId={envelope.id} />
        )}
        {owner && envelope.recordVersion === 2 && record && envelope.status !== "draft" ? (
          <WorkspaceReminderTimers agreementId={envelope.id} />
        ) : null}
        {envelope.status === "sent" && envelope.recordVersion === 2 && record ? (
          <WorkspaceDelegation agreementId={envelope.id} role={owner ? "owner" : "member"} />
        ) : null}

        {owner && !kickoff && !kickoffRecovery && next.step === "send" &&
        (!approval || approval.state === "approved") ? (
          <section aria-label="Send the recorded agreement" className="well space-y-4 p-5">
            <h2 className="text-[0.9375rem] font-bold text-(--fg)">Send the recorded agreement</h2>
            <WorkspaceSendReview
              key={signingReviewKey}
              allowClosure={envelope.recordVersion === 2}
              allowRehearsal={!mainnet && record?.privateReceipt === true}
              busy={busy === "send"}
              busyLabel="Sending…"
              disabled={busy !== null}
              firstGuests={firstGuests}
              initialClosure={record?.privateReceipt === false}
              kickoff={false}
              mainnet={mainnet}
              onConfirm={(terms) => void act("send", terms)}
              savedDeadline={savedDeadline}
              submitLabel="Send invitations"
            />
          </section>
        ) : null}
      </section>

      <section className="panel space-y-3 p-6 sm:p-8">
        <div className="space-y-1">
          <h2
            className="scroll-mt-28 text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
            id="agreement-guests"
            tabIndex={-1}
          >
            Guests
          </h2>
          {mixedPlan ? <p className="text-sm text-(--secondary)">Groups in role order: {mixedPlan}. Guests in a group may sign in any order.</p> : parallel && ordered.length > 1 ? (
            <p className="text-sm leading-6 text-(--secondary)">
              Guests are invited together and can sign in any order. Their
              position determines their fields and the order signatures are recorded.
            </p>
          ) : ordered.length > 1 ? (
            <p className="text-sm leading-6 text-(--secondary)">
              Guests are invited in order after each previous signature is confirmed.
            </p>
          ) : null}
        </div>
        <ol className="divide-y divide-(--border)">
          {ordered.map(({ guest, position }) => {
            const status =
              (parallel || mixedPlan !== null) && guest.status === "notified"
                ? { label: "Can sign now", tone: "accent" as const }
                : (GUEST_STATUS[guest.status] ?? {
                    label: guest.status,
                    tone: "neutral" as const,
                  });
            // Where their invitation email stands, until they have answered it.
            const invitation =
              guest.invitation &&
              guest.status !== "signed" &&
              guest.status !== "declined"
                ? invitationLine(guest.invitation)
                : null;

            return (
              <li
                className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                key={`${String(position)}:${guest.email}`}
              >
                <div className="min-w-0">
                  <p className="text-sm font-bold text-(--fg)">
                    Guest {position}: {guest.name}
                  </p>
                  <p className="truncate text-xs text-(--tertiary)">
                    {guest.email} · one-time email code
                    {guest.signedAt ? ` · signed ${formatDateTime(guest.signedAt)}` : ""}
                  </p>
                  {invitation ? (
                    <p
                      className={cn(
                        "text-xs",
                        invitation.warn
                          ? "font-semibold text-(--warning)"
                          : "text-(--secondary)",
                      )}
                    >
                      {invitation.text}
                    </p>
                  ) : null}
                </div>
                <Pill
                  label={guest.status === "pending" ? pendingDraftGuestLabel ?? status.label : status.label}
                  tone={status.tone}
                />
              </li>
            );
          })}
        </ol>
      </section>

      {isDraft && agreementProgress}

      {owner ? (
        <section className="panel space-y-3 p-6 sm:p-8">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
              <DualText>On Dual </DualText>{mainnet ? "Mainnet" : "Sandbox"}
            </h2>
            {record?.objectId && (
              <div className="flex flex-wrap gap-2">
                <a
                  className="btn-quiet"
                  href={`https://explorer.dual.network/objects/${encodeURIComponent(record.objectId)}?platform=${mainnet ? "production" : "sandbox"}`}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  View in Public Explorer
                  <ExternalLink aria-hidden="true" className="size-4" />
                </a>
                <a
                  className="btn-quiet"
                  href={`${DUAL_CONSOLE_ORIGIN}/${encodeURIComponent(record.organizationId)}/collections/objects?autocomplete=${encodeURIComponent(record.objectId)}`}
                  rel="noopener noreferrer"
                  target="_blank"
                  title={`Opens the object search in Console. Use ${mainnet ? "Production" : "Sandbox"} in Console.`}
                >
                  <DualText>View in Dual Console</DualText>
                  <ExternalLink aria-hidden="true" className="size-4" />
                </a>
              </div>
            )}
          </header>
          {!record ? (
            <p className="text-sm leading-6 text-(--secondary)">
              Not recorded yet. Recording creates a template in your
              organization for this agreement, reads it back, and mints its one
              object with one public fingerprint,
              paid from your {dualLabel(mainnet ? "Mainnet balance" : "test DUAL")}. Keep the sealed PDF and its private
              receipt together for verification.
            </p>
          ) : (
            <>
              <dl className="divide-y divide-(--border)">
                <Row label="Reference">
                  <CopyValue full label="reference" value={record.businessRef} />
                </Row>
                <Row label="Organization">
                  <CopyValue label="organization id" value={record.organizationId} />
                </Row>
                <Row label="Owner account">
                  <CopyValue label="owner account" value={record.owner} />
                </Row>
                <Row label="Template">
                  {record.templateId ? (
                    <CopyValue label="template id" value={record.templateId} />
                  ) : (
                    "Not created yet"
                  )}
                </Row>
                <Row label="Object">
                  {record.objectId ? (
                    <CopyValue label="object id" value={record.objectId} />
                  ) : (
                    "Not minted yet"
                  )}
                </Row>
                <Row label="Key for later writes">
                  {dualLabel(record.authority.state === "live"
                    ? `Live until ${formatDateTime(record.authority.expiresAt)}; one permission (run actions), sealed here`
                    : record.authority.state === "cleared"
                      ? "Cleared here; revoked at Dual the next time you are signed in"
                      : record.authority.state === "revoked"
                        ? "Cleared here and revoked at Dual"
                        : kickoff
                          ? "No key yet. SignuDoc creates it during kickoff."
                          : "No key yet. SignuDoc creates it when you send.")}
                </Row>
              </dl>
              {mixedPlan ? <p className="text-sm text-(--secondary)">Signing groups: {mixedPlan}. Each group is invited together after every earlier signature is confirmed.</p> : null}
            {parallel ? (
                <p className="text-sm leading-6 text-(--secondary)">
                  Guests can sign in any order. Signatures are recorded in role
                  order, with the time each guest actually signed.
                </p>
              ) : null}
              <ol className="space-y-2.5 pt-2">
                {record.stages.map((stage) => {
                  const status = STAGE_STATE[stage.state];
                  const current = stage.stage === gate;

                  return (
                    <li
                      aria-current={current ? "step" : undefined}
                      className={cn(
                        "well space-y-1 px-4 py-3",
                        current && "ring-2 ring-(--accent) ring-inset",
                      )}
                      key={stage.stage}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-sm font-bold text-(--fg)">{stage.label}</p>
                        <Pill label={status.label} tone={status.tone} />
                      </div>
                      {stage.actionId ? (
                        <p className="text-xs text-(--tertiary)">
                          Action{" "}
                          <code className="font-mono">{stage.actionId}</code>
                          {stage.nonce !== null ? ` · number ${String(stage.nonce)}` : ""}
                          {stage.confirmedAt
                            ? ` · read back ${formatDateTime(stage.confirmedAt)}`
                            : ""}
                        </p>
                      ) : null}
                      {stage.problem && stage.state !== "confirmed" ? (
                        <p className="text-xs text-(--secondary)">{stage.problem}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
              {record.completionMail ? (
                <section className="space-y-2" aria-label="Completion email">
                  <h3 className="font-semibold">Completion email</h3>
                  {record.completionMail.historical ? (
                    <p className="text-sm">Historical dispatch. The audit contains {record.completionMail.historicalReceipts} provider receipts. Automatic sending is closed for this agreement.</p>
                  ) : record.completionMail.recipients.length === 0 ? (
                    <p className="text-sm">Preparing the recipient list.</p>
                  ) : (
                    <ul className="space-y-1 text-sm">
                      {record.completionMail.recipients.map(row => (
                        <li key={row.ordinal}>
                          <strong>{row.label}</strong>
                          {" · "}{row.state === "accepted" ? "Accepted by mail provider" :
                            row.state === "unknown" ? (row.canLookUp
                              ? "Awaiting provider confirmation. Check now to look up the original message."
                              : "Provider acceptance is unknown. The original dispatch needs manual reconciliation.") :
                            row.state === "sending" ? "Awaiting provider acknowledgement" : "Waiting to send"}
                          {row.messageId ? <span className="break-all text-(--tertiary)"> · {row.messageId}</span> : null}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              ) : null}
              {record.releaseProblem ? (
                <p className="text-sm text-(--danger)">{record.releaseProblem}</p>
              ) : null}
              {record.published && !record.privateReceipt ? (
                <p className="text-sm text-(--secondary)">
                  <a
                    className="inline-flex items-center gap-1 font-semibold underline-offset-4 hover:underline"
                    href={`/api/dual-tenant/verify/${record.businessRef}`}
                    rel="noopener"
                    target="_blank"
                  >
                    The public record
                    <ExternalLink aria-hidden="true" className="size-3.5" />
                  </a>{" "}<DualText>
                  holds digests and Dual identifiers only.
                </DualText></p>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
