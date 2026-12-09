"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  COLLABORATOR_LABELS,
  PROVIDER_SCOPES,
  SCOPE_LABELS,
  type Collaborators,
  type ProviderScope,
} from "@/lib/managed-provider/protocol";

/** The owner narrows one provider's access, or revokes it, at once. */
export function ProviderAccessControls({
  collaborators,
  providerName,
  relationshipId,
  scopes,
}: {
  collaborators: Collaborators;
  providerName: string;
  relationshipId: string;
  scopes: ProviderScope[];
}) {
  const router = useRouter();
  const [chosen, setChosen] = useState<ProviderScope[]>(scopes);
  const [team, setTeam] = useState(collaborators === "team");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed =
    chosen.length !== scopes.length || (collaborators === "team") !== team;

  async function post(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);

    const answer = await postWorkspace(
      `/api/workspace/service-providers/${relationshipId}`,
      body,
    );

    setBusy(false);

    if (!answer.ok) {
      setError(answer.data?.error ?? "Nothing was changed. Try again.");
      return;
    }

    router.refresh();
  }

  return (
    <div className="space-y-3">
      <fieldset className="space-y-1.5">
        <legend className="text-xs text-(--secondary)">
          Untick anything {providerName} should no longer do. To allow more, ask
          them for a new code.
        </legend>
        {PROVIDER_SCOPES.filter((scope) => scopes.includes(scope)).map(
          (scope) => (
            <label className="flex items-center gap-2 text-sm" key={scope}>
              <input
                checked={chosen.includes(scope)}
                className="size-4"
                disabled={busy}
                onChange={() =>
                  setChosen((current) =>
                    current.includes(scope)
                      ? current.filter((value) => value !== scope)
                      : PROVIDER_SCOPES.filter(
                          (value) => value === scope || current.includes(value),
                        ),
                  )
                }
                type="checkbox"
              />
              {SCOPE_LABELS[scope]}
            </label>
          ),
        )}
        {collaborators === "team" && (
          <label className="flex items-center gap-2 text-sm">
            <input
              checked={team}
              className="size-4"
              disabled={busy}
              onChange={(event) => setTeam(event.target.checked)}
              type="checkbox"
            />
            {COLLABORATOR_LABELS.team}
          </label>
        )}
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={busy || !changed}
          onClick={() =>
            void post({
              action: "narrow",
              collaborators: team ? "team" : "owner",
              scopes: chosen,
            })
          }
          size="sm"
          type="button"
          variant="outline"
        >
          Save narrower access
        </Button>
        <Button
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                `Revoke ${providerName}’s access? It stops at once, drafts they prepared that you have not started are withdrawn, and they would need a new code from you to reconnect.`,
              )
            ) {
              void post({ action: "revoke", confirm: true });
            }
          }}
          size="sm"
          type="button"
          variant="destructive"
        >
          Revoke access
        </Button>
      </div>
      {error && (
        <p className="text-sm text-(--danger)" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
