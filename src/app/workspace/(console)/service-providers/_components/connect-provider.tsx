"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useState, type FormEvent } from "react";
import { ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  COLLABORATOR_LABELS,
  DEFAULT_PROVIDER_SCOPES,
  SCOPE_DETAILS,
  SCOPE_LABELS,
  type Collaborators,
  type ProviderScope,
} from "@/lib/managed-provider/protocol";
import type { InvitationPreview } from "@/lib/managed-provider/relations";

/**
 * The workspace's owner enters a provider's one-time code, sees exactly who
 * is asking and for what, and approves only what they choose. A link with
 * the code after # fills it in; the code never reaches the server in an
 * address, and is cleared from the address bar at once.
 */
export function ConnectProviderForm({
  workspaceName,
}: {
  workspaceName: string;
}) {
  const router = useRouter();
  const codeId = useId();
  const [code, setCode] = useState("");
  const [checkedInvitation, setCheckedInvitation] = useState<{
    code: string;
    preview: InvitationPreview;
  } | null>(null);
  const preview =
    checkedInvitation?.code === code ? checkedInvitation.preview : null;
  const [scopes, setScopes] = useState<ProviderScope[]>([]);
  const [collaborators, setCollaborators] = useState<Collaborators>("owner");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    tone: "danger" | "success";
  } | null>(null);

  useEffect(() => {
    // The address bar is outside React: read a code from it once the page
    // is shown, and again if the address changes.
    function readCode() {
      const match = /(?:^#|&)code=([A-Za-z0-9-]{16,64})/.exec(
        window.location.hash,
      );

      if (match?.[1]) {
        setCheckedInvitation(null);
        setCode(match[1].toUpperCase());
        window.history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search,
        );
      }
    }

    const frame = window.requestAnimationFrame(readCode);

    window.addEventListener("hashchange", readCode);

    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", readCode);
    };
  }, []);

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setMessage(null);
    setCheckedInvitation(null);

    const answer = await postWorkspace<{ preview: InvitationPreview }>(
      "/api/workspace/service-providers",
      { action: "preview", code },
    );

    setBusy(false);

    if (!answer.ok || !answer.data?.preview) {
      setMessage({
        text: answer.data?.error ?? "That code could not be checked.",
        tone: "danger",
      });
      return;
    }

    setCheckedInvitation({ code, preview: answer.data.preview });
    setScopes(
      answer.data.preview.requestedScopes.filter((scope) =>
        DEFAULT_PROVIDER_SCOPES.includes(scope),
      ),
    );
    setCollaborators("owner");
    setConfirmed(false);
  }

  async function decide(action: "approve" | "decline") {
    if (busy || !preview) return;

    setBusy(true);
    setMessage(null);

    const answer = await postWorkspace(
      "/api/workspace/service-providers",
      action === "approve"
        ? { action, code, collaborators, confirm: true, scopes }
        : { action, code },
    );

    setBusy(false);

    if (!answer.ok) {
      setMessage({
        text: answer.data?.error ?? "Nothing was changed.",
        tone: "danger",
      });
      return;
    }

    setMessage({
      text:
        action === "approve"
          ? `${preview.provider.displayName} is connected with the access you chose. You can change or revoke it below.`
          : "Declined. The code no longer works.",
      tone: "success",
    });
    setCheckedInvitation(null);
    setCode("");
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <form
        className="flex flex-col gap-3 sm:flex-row sm:items-end"
        onSubmit={check}
      >
        <div className="min-w-0 flex-1 space-y-1.5">
          <label
            className="block text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor={codeId}
          >
            Connection code from your provider
          </label>
          <input
            autoComplete="off"
            className="field-input font-mono uppercase tracking-[0.08em]"
            disabled={busy}
            id={codeId}
            maxLength={64}
            onChange={(event) => {
              setCheckedInvitation(null);
              setCode(event.target.value);
            }}
            placeholder="XXXXX-XXXXX-XXXXX-XXXXX"
            spellCheck={false}
            value={code}
          />
        </div>
        <Button
          disabled={busy || code.trim().length < 16}
          type="submit"
          variant="outline"
        >
          {busy && !preview ? "Checking…" : "Check code"}
        </Button>
      </form>

      {preview && (
        <div className="well space-y-4 p-4 sm:p-5">
          <div className="flex items-start gap-3">
            <ShieldCheck
              aria-hidden="true"
              className="mt-0.5 size-5 shrink-0 text-(--accent-ink)"
            />
            <div className="min-w-0 space-y-1">
              <p className="text-[0.9375rem] font-bold text-(--fg)">
                {preview.provider.displayName} asks to work for {workspaceName}
              </p>
              <p className="text-sm text-(--secondary)">
                Their Dual organization: {preview.provider.organizationName} (
                <code className="font-mono text-xs">
                  {preview.provider.organizationId}
                </code>
                )
                {preview.provider.supportContact
                  ? ` · ${preview.provider.supportContact}`
                  : ""}
              </p>
              <p className="text-xs text-(--tertiary)">
                You keep control of your organization, sign-in and documents.
                Your workspace handles recording, sending, signing and paying
                fees.
              </p>
            </div>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-[0.8125rem] font-semibold text-(--secondary)">
              Allow
            </legend>
            {preview.requestedScopes.length === 0 && (
              <p className="text-sm text-(--secondary)">
                Nothing beyond seeing that you are their client and whether this
                access is active.
              </p>
            )}
            {preview.requestedScopes.map((scope) => (
              <label
                className="flex cursor-pointer items-start gap-3 rounded-xl border border-(--border) bg-(--paper) p-3"
                key={scope}
              >
                <input
                  checked={scopes.includes(scope)}
                  className="mt-1 size-4"
                  onChange={() => {
                    setConfirmed(false);
                    setScopes((current) =>
                      current.includes(scope)
                        ? current.filter((value) => value !== scope)
                        : preview.requestedScopes.filter(
                            (value) =>
                              value === scope || current.includes(value),
                          ),
                    );
                  }}
                  type="checkbox"
                />
                <span className="space-y-0.5">
                  <span className="block text-sm font-bold text-(--fg)">
                    {SCOPE_LABELS[scope]}
                  </span>
                  <span className="block text-sm leading-5 text-(--secondary)">
                    {SCOPE_DETAILS[scope]}
                  </span>
                  {scope === "billing:usage" && (
                    <span className="block text-sm leading-5 text-(--secondary)">
                      Billing is optional. You can approve the other permissions
                      with billing unchecked.
                    </span>
                  )}
                </span>
              </label>
            ))}
          </fieldset>

          <fieldset className="space-y-2">
            <legend className="text-[0.8125rem] font-semibold text-(--secondary)">
              Who on the provider&apos;s side may do this
            </legend>
            {preview.collaborators === "team" ? (
              <div className="flex flex-wrap gap-4">
                {(["owner", "team"] as const).map((value) => (
                  <label
                    className="flex items-center gap-2 text-sm"
                    key={value}
                  >
                    <input
                      checked={collaborators === value}
                      className="size-4"
                      name="provider-collaborators"
                      onChange={() => {
                        setConfirmed(false);
                        setCollaborators(value);
                      }}
                      type="radio"
                    />
                    {COLLABORATOR_LABELS[value]}
                  </label>
                ))}
              </div>
            ) : (
              <p className="text-sm text-(--secondary)">
                {COLLABORATOR_LABELS.owner}
              </p>
            )}
          </fieldset>

          <label className="flex items-start gap-2 text-sm">
            <input
              checked={confirmed}
              className="mt-1 size-4"
              onChange={(event) => setConfirmed(event.target.checked)}
              type="checkbox"
            />
            I allow {preview.provider.displayName} exactly this access to{" "}
            {workspaceName}, until I change or revoke it here.
          </label>

          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || !confirmed}
              onClick={() => void decide("approve")}
              type="button"
            >
              {busy ? "Saving…" : "Approve access"}
            </Button>
            <Button
              disabled={busy}
              onClick={() => void decide("decline")}
              type="button"
              variant="ghost"
            >
              Decline
            </Button>
          </div>
        </div>
      )}

      {message && (
        <p
          className={
            message.tone === "danger"
              ? "notice notice-danger"
              : "notice notice-success"
          }
          role={message.tone === "danger" ? "alert" : "status"}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}
