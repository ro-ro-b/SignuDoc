"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { CopyValue, postWorkspace } from "@/components/workspace/workspace-ui";
import {
  COLLABORATOR_LABELS,
  DEFAULT_PROVIDER_SCOPES,
  PROVIDER_SCOPES,
  SCOPE_DETAILS,
  SCOPE_LABELS,
  type Collaborators,
  type ProviderScope,
} from "@/lib/managed-provider/protocol";

/**
 * Makes a one-time connection code for one client. The code is shown once,
 * here; SignuDoc sends nothing. The client's owner enters it in their own
 * workspace and chooses what to allow.
 */
export function InviteClientForm() {
  const router = useRouter();
  const labelId = useId();
  const [clientLabel, setClientLabel] = useState("");
  const [scopes, setScopes] = useState<ProviderScope[]>([
    ...DEFAULT_PROVIDER_SCOPES,
  ]);
  const [collaborators, setCollaborators] = useState<Collaborators>("owner");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issued, setIssued] = useState<{ code: string; label: string } | null>(
    null,
  );

  function toggle(scope: ProviderScope) {
    setScopes((current) =>
      current.includes(scope)
        ? current.filter((value) => value !== scope)
        : PROVIDER_SCOPES.filter(
            (value) => value === scope || current.includes(value),
          ),
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setError(null);

    const answer = await postWorkspace<{ code: string }>(
      "/api/workspace/provider-console/invitations",
      { action: "create", clientLabel, collaborators, scopes },
    );

    setBusy(false);

    if (!answer.ok || !answer.data?.code) {
      setError(answer.data?.error ?? "No code was made. Try again.");
      return;
    }

    setIssued({ code: answer.data.code, label: clientLabel });
    setClientLabel("");
    setScopes((current) =>
      current.filter((scope) => DEFAULT_PROVIDER_SCOPES.includes(scope)),
    );
    router.refresh();
  }

  const link =
    issued && typeof window !== "undefined"
      ? `${window.location.origin}/workspace/service-providers#code=${issued.code}`
      : null;

  return (
    <div className="space-y-5">
      {issued && (
        <div className="notice notice-success space-y-2" role="status">
          <p className="font-bold">Connection code for {issued.label}</p>
          <p className="text-sm">
            Give this code to the client&apos;s workspace owner yourself. It is
            shown only now, works once, and expires in 7 days. SignuDoc does not
            email it.
          </p>
          <div className="flex flex-col gap-1.5">
            <CopyValue full label="connection code" value={issued.code} />
            {link && <CopyValue label="connection link" value={link} />}
          </div>
        </div>
      )}
      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-1.5">
          <label
            className="block text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor={labelId}
          >
            Who is this for? (only you see this)
          </label>
          <input
            className="field-input"
            id={labelId}
            maxLength={80}
            onChange={(event) => setClientLabel(event.target.value)}
            placeholder="e.g. Harbour Tiling, quotes team"
            required
            value={clientLabel}
          />
        </div>
        <fieldset className="space-y-2">
          <legend className="text-[0.8125rem] font-semibold text-(--secondary)">
            Ask the client to allow
          </legend>
          {PROVIDER_SCOPES.map((scope) => (
            <label
              className="well flex cursor-pointer items-start gap-3 p-3"
              key={scope}
            >
              <input
                checked={scopes.includes(scope)}
                className="mt-1 size-4"
                onChange={() => toggle(scope)}
                type="checkbox"
              />
              <span className="space-y-0.5">
                <span className="block text-sm font-bold text-(--fg)">
                  {SCOPE_LABELS[scope]}
                </span>
                <span className="block text-sm leading-5 text-(--secondary)">
                  {SCOPE_DETAILS[scope]}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        <fieldset className="space-y-2">
          <legend className="text-[0.8125rem] font-semibold text-(--secondary)">
            Who on your side works for this client
          </legend>
          <div className="flex flex-wrap gap-4">
            {(["owner", "team"] as const).map((value) => (
              <label className="flex items-center gap-2 text-sm" key={value}>
                <input
                  checked={collaborators === value}
                  className="size-4"
                  name="collaborators"
                  onChange={() => setCollaborators(value)}
                  type="radio"
                />
                {COLLABORATOR_LABELS[value]}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy || !clientLabel.trim()} type="submit">
            {busy ? "Making a code…" : "Make a connection code"}
          </Button>
          {error && (
            <p className="text-sm text-(--danger)" role="alert">
              {error}
            </p>
          )}
        </div>
      </form>
    </div>
  );
}
