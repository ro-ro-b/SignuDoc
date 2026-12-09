"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";

type Guest = { email: string; name: string };

/**
 * The owner names one guest for each role of their own template and starts
 * the draft in their workspace. Only a draft is made: they review, record
 * and send it from the agreement's own page, as any other.
 */
export function StartHandoffForm({
  agreementsHref,
  handoffId,
  packageRoles,
  roleNames,
}: {
  agreementsHref?: string;
  handoffId: string;
  /** The package's own labels, in the same order as the template's roles. */
  packageRoles: string[];
  roleNames: string[];
}) {
  const router = useRouter();
  const [guests, setGuests] = useState<Guest[]>(() =>
    roleNames.map(() => ({ email: "", name: "" })),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function setGuest(index: number, key: keyof Guest, value: string) {
    setGuests((current) =>
      current.map((guest, at) =>
        at === index ? { ...guest, [key]: value } : guest,
      ),
    );
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || started || !confirmed) return;

    setBusy(true);
    setError(null);

    const answer = await postWorkspace<{ envelopeId?: string }>(
      `/api/workspace/service-providers/handoffs/${handoffId}`,
      { action: "start", confirm: true, guests },
    );

    setBusy(false);

    if (!answer.ok) {
      setError(answer.data?.error ?? "No draft was made. Try again.");
      return;
    }

    const envelopeId = answer.data?.envelopeId;
    setStarted(true);
    if (agreementsHref && envelopeId && /^[a-f0-9-]{36}$/i.test(envelopeId)) {
      router.push(`${agreementsHref}/${envelopeId}`);
    }
  }

  async function dismiss() {
    if (
      busy ||
      !window.confirm(
        "Set this prepared draft aside? Your provider will see that you did.",
      )
    )
      return;

    setBusy(true);
    setError(null);

    const answer = await postWorkspace(
      `/api/workspace/service-providers/handoffs/${handoffId}`,
      {
        action: "dismiss",
      },
    );

    setBusy(false);

    if (!answer.ok) {
      setError(answer.data?.error ?? "Nothing was changed.");
      return;
    }

    router.refresh();
  }

  if (roleNames.length === 0) {
    return (
      <p className="text-sm text-(--warning)">
        The template this was prepared from can no longer be used. Set it aside
        and ask your provider again.
      </p>
    );
  }

  if (started) {
    return (
      <p className="text-sm text-(--secondary)" role="status">
        Draft started. Open Agreements to review it.
      </p>
    );
  }

  return (
    <form className="space-y-3" onSubmit={start}>
      <ol className="space-y-3">
        {roleNames.map((role, index) => (
          <li
            className="grid gap-2 sm:grid-cols-[10rem_1fr_1fr] sm:items-center"
            key={`${role}-${String(index)}`}
          >
            <span className="text-sm font-semibold text-(--fg)">
              {role}
              {packageRoles[index] && packageRoles[index] !== role && (
                <span className="block text-xs font-normal text-(--tertiary)">
                  {packageRoles[index]}
                </span>
              )}
            </span>
            <input
              aria-label={`${role}: full name`}
              autoComplete="off"
              className="field-input"
              maxLength={120}
              onChange={(event) => setGuest(index, "name", event.target.value)}
              placeholder="Full name"
              required
              value={guests[index]?.name ?? ""}
            />
            <input
              aria-label={`${role}: email`}
              autoComplete="off"
              className="field-input"
              maxLength={320}
              onChange={(event) => setGuest(index, "email", event.target.value)}
              placeholder="Email"
              required
              type="email"
              value={guests[index]?.email ?? ""}
            />
          </li>
        ))}
      </ol>
      <label className="flex items-start gap-2 text-sm">
        <input
          checked={confirmed}
          className="mt-1 size-4"
          onChange={(event) => setConfirmed(event.target.checked)}
          type="checkbox"
        />
        Start this as a draft in my workspace. Nobody is invited and nothing is
        recorded on Dual until I do it from the draft.
      </label>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !confirmed} size="sm" type="submit">
          {busy ? "Starting…" : "Start draft"}
        </Button>
        <Button
          disabled={busy}
          onClick={() => void dismiss()}
          size="sm"
          type="button"
          variant="ghost"
        >
          Set aside
        </Button>
      </div>
      {error && (
        <p className="text-sm text-(--danger)" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
