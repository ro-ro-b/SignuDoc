"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { Check, ShieldCheck, Trash2, type LucideIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  PanelSkeleton,
  postWorkspace,
  useMainnetSigning,
} from "@/components/workspace/workspace-ui";
import type { RetentionView } from "@/lib/dual-workspace/retention";
import { cn } from "@/lib/cn";

// The owner's document retention: what a period covers, the period in force,
// and choosing another. Nothing is deleted from here. The daily job applies
// the period, never within 30 days of a change, and never contacts Dual.

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { data: RetentionView; readAt: number; status: "ready" };

const DAY_MS = 24 * 60 * 60 * 1000;

const dayFormatter = new Intl.DateTimeFormat("en-US", { dateStyle: "medium" });

const SCOPE: ReadonlyArray<{
  icon: LucideIcon;
  items: readonly string[];
  title: string;
}> = [
  {
    icon: Check,
    items: ["Completed agreements once their Dual record is published"],
    title: "Applies to",
  },
  {
    icon: Trash2,
    items: [
      "The original PDF, the sealed PDF and both certificates",
      "Signatures, field values and the page preview",
      "Guest names and email addresses, the audit trail and private evidence",
    ],
    title: "Deleted when due",
  },
  {
    icon: ShieldCheck,
    items: [
      "The published Dual record at its verification link",
      "The agreement's public history on Dual",
      "Templates and agreements that do not have a sealed, verified PDF",
    ],
    title: "Always kept",
  },
];

function labelOf(view: RetentionView, periodDays: number | null): string {
  return (
    view.options.find((option) => option.periodDays === periodDays)?.label ??
    "Keep indefinitely"
  );
}

export function WorkspaceRetention() {
  const router = useRouter();
  const mainnet = useMainnetSigning();
  const dualOrigin = mainnet ? "https://api.dual.network" : "https://api-sandbox.dual.network";
  const confirmId = useId();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reads, setReads] = useState(0);
  const [choice, setChoice] = useState<number | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feeReview, setFeeReview] = useState<{ digest: string; summary: string } | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    tone: "danger" | "success" | "warning";
  } | null>(null);

  const show = useCallback((data: RetentionView) => {
    setFeeReview(null);
    setState({ data, readAt: Date.now(), status: "ready" });
    setChoice(data.periodDays);
    setConfirmed(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/workspace/retention", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
          retention?: RetentionView;
        } | null;

        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        if (response.status === 403) {
          router.replace("/workspace");
          return;
        }

        if (response.status === 409 && payload?.code === "wrong_step") {
          router.replace("/workspace/start");
          return;
        }

        if (!response.ok || !payload?.retention) {
          setState({
            message:
              payload?.error ?? "Retention could not be read. Try again.",
            status: "error",
          });
          return;
        }

        show(payload.retention);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({
            message: "The connection dropped. Try again.",
            status: "error",
          });
        }
      });

    return () => controller.abort();
  }, [reads, router, show]);

  const data = state.status === "ready" ? state.data : null;
  const changing = data !== null && choice !== data.periodDays;
  const needsConfirm = changing && choice !== null;
  // Counted from when the page read the period; the server counts from the
  // moment it saves, which is never earlier.
  const earliest =
    state.status === "ready"
      ? dayFormatter.format(
          new Date(state.readAt + state.data.graceDays * DAY_MS),
        )
      : "";

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy || !data || !changing || data.status === "pending") {
      return;
    }

    if (needsConfirm && !confirmed) {
      setNotice({
        text: "Confirm the deletion rule to choose this period.",
        tone: "danger",
      });
      return;
    }

    setBusy(true);
    setNotice(null);

    const answer = await postWorkspace<{
      message?: string;
      retention?: RetentionView;
      mainnetReview?: { digest: string; summary: string };
    }>("/api/workspace/retention", {
      confirm: needsConfirm ? confirmed : false,
      periodDays: choice,
      version: data.version,
      ...(feeReview ? { mainnetReviewSha256: feeReview.digest } : {}),
    });

    setBusy(false);

    if (answer.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }

    if (answer.status === 403) {
      router.replace("/workspace");
      return;
    }

    if (answer.ok && answer.data?.mainnetReview) {
      setFeeReview(answer.data.mainnetReview);
      return;
    }
    setFeeReview(null);
    if (answer.ok && answer.data?.retention) {
      show(answer.data.retention);
      setNotice({
        text: answer.data.message ?? "Saved.",
        tone:
          answer.data.retention.status === "pending" ? "warning" : "success",
      });
      return;
    }

    setNotice({
      text: answer.data?.error ?? "Nothing was changed. Try again.",
      tone: "danger",
    });

    if (answer.status === 409) {
      setReads((count) => count + 1);
    }
  }

  return (
    <div className="space-y-5">
      <section className="panel space-y-1.5 px-6 py-6 sm:px-8 sm:py-7">
        <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
          Document retention
        </h1>
        <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)"><DualText>
          Choose how long this workspace keeps sealed agreements. Dual records
          the workspace owner&apos;s policy on </DualText>{dualLabel(mainnet ? "Dual Mainnet" : "Dual Sandbox")}.
        </p>
      </section>

      <section className="panel space-y-5 p-6 sm:p-8">
        <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
          What a period covers
        </h2>
        <div className="grid gap-4 md:grid-cols-3">
          {SCOPE.map(({ icon: Icon, items, title }) => (
            <div className="well space-y-2 p-4" key={title}>
              <p className="text-sm font-bold text-(--fg)">{title}</p>
              <ul className="space-y-1.5 text-sm leading-6 text-(--secondary)">
                {items.map((line) => (
                  <li className="flex gap-2" key={line}>
                    <Icon
                      aria-hidden="true"
                      className="mt-1 size-4 shrink-0 text-(--tertiary)"
                    />
                    {dualLabel(line)}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <p className="max-w-3xl text-sm leading-6 text-(--secondary)">
          An agreement is due once the period has passed since it finished.
          Nothing is deleted within {data?.graceDays ?? 30} days of choosing or
          changing a period. Download anything you want to keep before then.
        </p>
      </section>

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={3} />
        </section>
      ) : state.status === "error" ? (
        <section className="panel space-y-4 p-6 sm:p-8" role="alert">
          <p className="text-sm leading-6 text-(--secondary)">
            {dualLabel(state.message)}
          </p>
          <button
            className="btn-quiet"
            onClick={() => {
              setState({ status: "loading" });
              setReads((count) => count + 1);
            }}
            type="button"
          >
            Try again
          </button>
        </section>
      ) : (
        <section className="panel space-y-5 p-6 sm:p-8">
          <div className="space-y-1">
            <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
              Period
            </h2>
            <p className="text-sm leading-6 text-(--secondary)">
              {state.data.periodDays === null
                ? "Finished agreements are kept indefinitely."
                : `${labelOf(state.data, state.data.periodDays)} after an agreement finishes, chosen ${dayFormatter.format(new Date(state.data.changedAt ?? 0))}. The earliest deletion is ${dayFormatter.format(new Date(state.data.earliestDeletionAt ?? 0))}.`}
            </p>
          </div>

          {!state.data.available ? (
            <p className="notice notice-warning" role="status">
              Retention becomes available once this site&apos;s database is
              updated.
            </p>
          ) : (
            <form className="space-y-4" noValidate onSubmit={save}>
              {state.data.status === "pending" ? (
                <p className="notice notice-warning" role="status"><DualText>
                  The Dual policy is awaiting confirmation. Refresh to check its
                  status.
                </DualText></p>
              ) : null}
              {state.data.reference && state.data.status === "confirmed" ? (
                <p className="text-sm text-(--secondary)">
                  <a
                    className="font-semibold underline underline-offset-4"
                    href={`${dualOrigin}/public/objects/${state.data.reference.objectId}`}
                    rel="noopener noreferrer"
                    target="_blank"
                  ><DualText>
                    View policy record on Dual
                  </DualText></a>{" "}
                  · Revision {state.data.reference.revision}
                </p>
              ) : null}
              <fieldset
                className="space-y-2"
                disabled={busy || state.data.status === "pending"}
              >
                <legend className="sr-only">Retention period</legend>
                {state.data.options.map((option) => (
                  <label
                    className="flex items-start gap-3 text-sm text-(--fg)"
                    key={option.label}
                  >
                    <input
                      checked={choice === option.periodDays}
                      className="mt-0.5 size-4.5 shrink-0 cursor-pointer accent-(--accent)"
                      name="retention-period"
                      onChange={() => {
                        setChoice(option.periodDays);
                        setFeeReview(null);
                        setConfirmed(false);
                        setNotice(null);
                      }}
                      type="radio"
                      value={option.periodDays ?? "indefinite"}
                    />
                    <span>
                      {option.label}
                      {option.periodDays === state.data.periodDays ? (
                        <span className="text-(--tertiary)"> · current</span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </fieldset>

              {needsConfirm ? (
                <div className="flex items-start gap-3 rounded-2xl bg-(--surface) p-4">
                  <Checkbox
                    checked={confirmed}
                    className="mt-0.5"
                    disabled={busy}
                    id={confirmId}
                    onCheckedChange={(value) => setConfirmed(value === true)}
                  />
                  <label
                    className="text-sm leading-6 text-(--fg)"
                    htmlFor={confirmId}
                  >
                    Expire each eligible sealed agreement{" "}
                    {labelOf(state.data, choice).toLowerCase()} after it is
                    completed, starting no earlier than {earliest}. SignuDoc
                    keeps its public verification record.
                  </label>
                </div>
              ) : null}

              {feeReview && <p role="status" className="notice">{dualLabel(feeReview.summary)}</p>}
              {notice ? (
                <p
                  className={cn(
                    "notice",
                    notice.tone === "danger" && "notice-danger",
                    notice.tone === "success" && "notice-success",
                    notice.tone === "warning" && "notice-warning",
                  )}
                  role={notice.tone === "danger" ? "alert" : "status"}
                >
                  {dualLabel(notice.text)}
                </p>
              ) : null}

              <Button
                disabled={
                  busy ||
                  state.data.status === "pending" ||
                  !changing ||
                  (needsConfirm && !confirmed)
                }
                type="submit"
              >
                {busy ? "Saving…" : feeReview ? "Authorize Mainnet fee and save" : mainnet ? "Review Mainnet change" : "Save"}
              </Button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
