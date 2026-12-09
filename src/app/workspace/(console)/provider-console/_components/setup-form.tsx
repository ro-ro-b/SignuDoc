"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";

/** The provider workspace's owner names the provider as clients will see it. */
export function ProviderSetupForm({
  initial,
  submitLabel = "Set up provider console",
}: {
  initial?: { displayName: string; supportContact: string | null };
  submitLabel?: string;
}) {
  const router = useRouter();
  const nameId = useId();
  const contactId = useId();
  const [displayName, setDisplayName] = useState(initial?.displayName ?? "");
  const [supportContact, setSupportContact] = useState(
    initial?.supportContact ?? "",
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    tone: "danger" | "success";
  } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setMessage(null);

    const answer = await postWorkspace(
      "/api/workspace/provider-console/profile",
      {
        displayName,
        supportContact: supportContact.trim() ? supportContact : null,
      },
    );

    setBusy(false);

    if (!answer.ok) {
      setMessage({
        text: answer.data?.error ?? "The profile was not saved.",
        tone: "danger",
      });
      return;
    }

    setMessage({ text: "Saved.", tone: "success" });
    router.refresh();
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <label
            className="block text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor={nameId}
          >
            Provider name clients see
          </label>
          <input
            autoComplete="organization"
            className="field-input"
            id={nameId}
            maxLength={80}
            minLength={2}
            onChange={(event) => setDisplayName(event.target.value)}
            required
            value={displayName}
          />
        </div>
        <div className="space-y-1.5">
          <label
            className="block text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor={contactId}
          >
            Support contact (optional)
          </label>
          <input
            className="field-input"
            id={contactId}
            maxLength={200}
            onChange={(event) => setSupportContact(event.target.value)}
            placeholder="e.g. support@provider.example"
            value={supportContact}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} type="submit">
          {busy ? "Saving…" : submitLabel}
        </Button>
        {message && (
          <p
            className={
              message.tone === "danger"
                ? "text-sm text-(--danger)"
                : "text-sm text-(--success)"
            }
            role={message.tone === "danger" ? "alert" : "status"}
          >
            {message.text}
          </p>
        )}
      </div>
    </form>
  );
}
