"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useState,
  type FormEvent,
} from "react";
import { Check, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  formatDateTime,
  LoadError,
  PanelSkeleton,
  postWorkspace,
  RefreshButton,
  SectionMessage,
} from "@/components/workspace/workspace-ui";
import type { TeamData } from "@/lib/dual-workspace/team";
import { cn } from "@/lib/cn";

// The owner's team: who is in the workspace as Dual lists them, the
// invitations sent from here, and inviting one more teammate. Dual emails
// the invitation; nothing is sent until the owner presses Invite, and
// never twice.

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { data: TeamData; refreshing: boolean; status: "ready" };

const MEMBERS_CAN = [
  "See every agreement in this workspace and where it stands",
  "Open the documents, and download the sealed PDFs and certificates",
  "See the agreement templates",
] as const;

const MEMBERS_CANNOT = [
  "Create, edit, send or delete agreements and templates",
  "Invite people and manage workspace funding",
] as const;

const INVITE_STATES: Record<string, { label: string; tone: string }> = {
  dispatched: { label: "Sending", tone: "neutral" },
  not_applied: { label: "Not sent", tone: "neutral" },
  refused: { label: "Could not send", tone: "danger" },
  sent: { label: "Sent", tone: "success" },
  uncertain: { label: "Not confirmed", tone: "warning" },
};

export function WorkspaceTeam() {
  const router = useRouter();
  const emailId = useId();
  const consentId = useId();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reads, setReads] = useState(0);
  const [email, setEmail] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{
    text: string;
    tone: "danger" | "success" | "warning";
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/workspace/team", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          error?: string;
          team?: TeamData;
        } | null;

        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        if (response.status === 403) {
          router.replace("/workspace");
          return;
        }

        if (!response.ok || !payload?.team) {
          setState({
            message: payload?.error ?? "Your team could not be read.",
            status: "error",
          });
          return;
        }

        setState({ data: payload.team, refreshing: false, status: "ready" });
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
  }, [reads, router]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready"
        ? { ...current, refreshing: true }
        : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy) {
      return;
    }

    const errors: Record<string, string> = {};

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      errors.email = "Enter the teammate's email address.";
    }

    if (!consent) {
      errors.consent = "Confirm that this person expects an invitation email.";
    }

    setFieldErrors(errors);
    setNotice(null);

    if (Object.keys(errors).length > 0) {
      return;
    }

    setBusy(true);

    const answer = await postWorkspace<{
      result?: { email: string; message: string; state: string };
    }>("/api/workspace/team", { consent: true, email: email.trim() });

    setBusy(false);

    if (answer.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }

    if (answer.ok && answer.data?.result) {
      setNotice({
        text: answer.data.result.message,
        tone: answer.data.result.state === "sent" ? "success" : "warning",
      });
      setEmail("");
      setConsent(false);
      refresh();
      return;
    }

    const detailErrors = answer.data?.detail?.fieldErrors;

    if (detailErrors && typeof detailErrors === "object") {
      setFieldErrors(detailErrors as Record<string, string>);
    }

    setNotice({
      text: answer.data?.error ?? "Nobody was invited. Try again.",
      tone: answer.data?.code === "dual_uncertain" ? "warning" : "danger",
    });
  }

  const data = state.status === "ready" ? state.data : null;

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            Team
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            Invite teammates to view this workspace&apos;s agreements. They can
            join SignuDoc with the link in their invitation email.
          </p>
        </div>
        <RefreshButton
          busy={
            state.status === "loading" ||
            (state.status === "ready" && state.refreshing)
          }
          onRefresh={refresh}
        />
      </section>

      <section className="panel space-y-5 p-6 sm:p-8">
        <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
          Invite a teammate
        </h2>

        <div className="grid gap-4 md:grid-cols-2">
          <div className="well space-y-2 p-4">
            <p className="text-sm font-bold text-(--fg)">Members can</p>
            <ul className="space-y-1.5 text-sm leading-6 text-(--secondary)">
              {MEMBERS_CAN.map((line) => (
                <li className="flex gap-2" key={line}>
                  <Check
                    aria-hidden="true"
                    className="mt-1 size-4 shrink-0 text-(--success)"
                  />
                  {line}
                </li>
              ))}
            </ul>
          </div>
          <div className="well space-y-2 p-4">
            <p className="text-sm font-bold text-(--fg)">Only you can</p>
            <ul className="space-y-1.5 text-sm leading-6 text-(--secondary)">
              {MEMBERS_CANNOT.map((line) => (
                <li className="flex gap-2" key={line}>
                  <XIcon
                    aria-hidden="true"
                    className="mt-1 size-4 shrink-0 text-(--tertiary)"
                  />
                  {line}
                </li>
              ))}
            </ul>
          </div>
        </div>

        {data && !data.canInvite ? (
          <p className="notice notice-warning" role="status"><DualText>
            Your role at Dual does not allow inviting members, so the Invite
            button is off.
          </DualText></p>
        ) : null}

        <form className="space-y-4" noValidate onSubmit={invite}>
          <div className="space-y-1.5">
            <label
              className="block text-[0.8125rem] font-semibold text-(--secondary)"
              htmlFor={emailId}
            >
              Teammate&apos;s email
            </label>
            <input
              aria-describedby={
                fieldErrors.email ? `${emailId}-error` : undefined
              }
              aria-invalid={fieldErrors.email ? true : undefined}
              autoComplete="off"
              className="field-input max-w-md"
              disabled={busy}
              id={emailId}
              maxLength={320}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="sam@acmestudio.com"
              type="email"
              value={email}
            />
            {fieldErrors.email ? (
              <p
                className="text-xs font-semibold text-(--danger)"
                id={`${emailId}-error`}
              >
                {fieldErrors.email}
              </p>
            ) : null}
          </div>
          <p className="text-sm text-(--secondary)">
            Role: <span className="font-semibold text-(--fg)">Member</span>
          </p>
          <div className="space-y-2">
            <div className="flex items-start gap-3 rounded-2xl bg-(--surface) p-4">
              <Checkbox
                aria-describedby={
                  fieldErrors.consent ? `${consentId}-error` : undefined
                }
                aria-invalid={fieldErrors.consent ? true : undefined}
                checked={consent}
                className="mt-0.5"
                disabled={busy}
                id={consentId}
                onCheckedChange={(value) => setConsent(value === true)}
              />
              <label
                className="text-sm leading-6 text-(--fg)"
                htmlFor={consentId}
              >
                This person expects this invitation and agreed to be emailed.
                The invitation link works once and lasts seven days.
              </label>
            </div>
            {fieldErrors.consent ? (
              <p
                className="text-xs font-semibold text-(--danger)"
                id={`${consentId}-error`}
              >
                {fieldErrors.consent}
              </p>
            ) : null}
          </div>
          {notice ? (
            <p
              className={cn(
                "notice",
                notice.tone === "danger" && "notice-danger",
                notice.tone === "warning" && "notice-warning",
                notice.tone === "success" && "notice-success",
              )}
              role={notice.tone === "danger" ? "alert" : "status"}
            >
              {dualLabel(notice.text)}
            </p>
          ) : null}
          <Button disabled={busy || (data !== null && !data.canInvite)} type="submit">
            {busy ? "Inviting…" : "Invite"}
          </Button>
        </form>
      </section>

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={3} />
        </section>
      ) : state.status === "error" ? (
        <LoadError message={state.message} onRetry={refresh} />
      ) : (
        <section className="panel space-y-5 p-6 sm:p-8">
          <div className="space-y-1">
            <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
              In this workspace
            </h2>
          </div>
          {state.data.members.state !== "ok" ? (
            <SectionMessage section={state.data.members} />
          ) : state.data.members.data === null ? (
            <p className="text-sm text-(--secondary)">
              The team list is temporarily unavailable. Refresh in a moment.
            </p>
          ) : (
            <ul className="divide-y divide-(--border)">
              {state.data.members.data.map((member, index) => (
                <li
                  className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                  key={`${String(index)}:${member.email ?? ""}`}
                >
                  <span className="truncate text-sm font-semibold text-(--fg)">
                    {member.email ?? "(no email shown)"}
                  </span>
                  <span className="flex flex-wrap gap-2">
                    <span className="pill pill-neutral">
                      {member.owner ? "Owner" : member.role === "member" ? "Member" : member.role}
                    </span>
                    <span
                      className={cn(
                        "pill",
                        member.status === "joined" ? "pill-success" : "pill-neutral",
                      )}
                    >
                      {member.status === "joined"
                        ? "Joined"
                        : member.status === "invited"
                          ? "Invited, not joined yet"
                          : "Other"}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}

          {state.data.invites.length > 0 ? (
            <div className="space-y-2 border-t border-(--border) pt-4">
              <h3 className="text-sm font-bold text-(--fg)">
                Invitations sent from here
              </h3>
              <ul className="divide-y divide-(--border)">
                {state.data.invites.map((invitation, index) => {
                  const shown = INVITE_STATES[invitation.state] ?? {
                    label: invitation.state,
                    tone: "neutral",
                  };

                  return (
                    <li
                      className="flex flex-col gap-1 py-2.5 text-sm sm:flex-row sm:items-center sm:justify-between"
                      key={`${String(index)}:${invitation.email}`}
                    >
                      <span className="truncate text-(--fg)">
                        {invitation.email}
                        <span className="text-(--tertiary)">
                          {" "}
                          · {formatDateTime(invitation.sentAt)}
                        </span>
                      </span>
                      <span className={cn("pill shrink-0", `pill-${shown.tone}`)}>
                        {dualLabel(shown.label)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </section>
      )}
    </div>
  );
}
