"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { DelegationView } from "@/lib/dual-tenant/delegation";

type Member = { walletId: string; label: string };
export function WorkspaceDelegation({
  agreementId,
  role,
}: {
  agreementId: string;
  role: "owner" | "member";
}) {
  const path =
    "/api/workspace/agreements/" +
    encodeURIComponent(agreementId) +
    "/delegation";
  const [view, setView] = useState<DelegationView | null>(null),
    [members, setMembers] = useState<Member[]>([]);
  const [wallet, setWallet] = useState(""),
    [position, setPosition] = useState(""),
    [busy, setBusy] = useState(false);
  const [error, setError] = useState(""),
    [generation, refresh] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      try {
        const response = await fetch(path, {
            signal: abort.signal,
            cache: "no-store",
          }),
          data = await response.json();
        if (!response.ok)
          throw new Error(data.error ?? "The delegation could not be loaded.");
        if (!abort.signal.aborted) setView(data.delegation);
        if (
          role === "owner" &&
          (!data.delegation.grant ||
            ["revoked", "cancelled"].includes(data.delegation.grant.status))
        ) {
          const roster = await fetch("/api/workspace/approval-members", {
              signal: abort.signal,
              cache: "no-store",
            }),
            people = await roster.json();
          if (!roster.ok)
            throw new Error(
              people.error ?? "Workspace members could not be loaded.",
            );
          if (!abort.signal.aborted) setMembers(people.approvers);
        }
      } catch (e) {
        if (!abort.signal.aborted)
          setError(
            e instanceof Error
              ? e.message
              : "The delegation could not be loaded.",
          );
      }
    }
    void load();
    return () => abort.abort();
  }, [path, role, generation]);
  const [feeReview, setFeeReview] = useState<{
    digest: string;
    summary: string;
    body: Record<string, unknown>;
  } | null>(null);
  const grant = view?.grant;
  async function act(action: "grant" | "remind" | "revoke", approved = false) {
    setBusy(true);
    setError("");
    try {
      const grantId =
        action === "grant" && grant?.status !== "confirming"
          ? crypto.randomUUID()
          : grant?.id;
      const body =
        approved && feeReview
          ? { ...feeReview.body, mainnetReviewSha256: feeReview.digest }
          : {
              action,
              confirm: true,
              grantId,
              ...(action === "grant"
                ? {
                    walletId:
                      grant?.status === "confirming" ? grant.walletId : wallet,
                    position:
                      grant?.status === "confirming"
                        ? grant.position
                        : Number(position),
                  }
                : {}),
            };
      const response = await fetch(path, {
        method: action === "remind" ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error ?? "The delegation could not be changed.");
      if (data.mainnetReview) {
        setFeeReview({ ...data.mainnetReview, body });
        return;
      }
      setFeeReview(null);
      setView(data.delegation);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "The delegation could not be changed.",
      );
    } finally {
      setBusy(false);
      refresh((n) => n + 1);
    }
  }
  if (role === "member" && !grant && !error) return null;
  return (
    <section aria-label="Reminder delegation" className="well space-y-3 p-5">
      <h3 className="font-semibold">Reminder delegation</h3>
      {grant && (
        <>
          <p className="text-sm">
            {grant.member} · Guest {grant.position} · {grant.status} · expires{" "}
            {new Date(grant.expiresAt * 1000).toLocaleString()}
          </p>
          {grant.receipt && (
            <details className="text-xs">
              <summary><DualText>Dual records</DualText></summary>
              {(
                [
                  ["Grant", grant.receipt],
                  ["Reminder authorization", grant.exercise],
                  ["Revocation", grant.revocation],
                ] as const
              ).map(
                ([label, r]) =>
                  r && (
                    <p className="break-all" key={label}>
                      {label} · Object {r.objectId} · Action {r.actionId}
                    </p>
                  ),
              )}
            </details>
          )}
          {grant.delivery === "sent" && (
            <p role="status">The mail provider accepted the reminder.</p>
          )}
          {grant.delivery === "unknown" && (
            <p role="status">
              Delivery is unconfirmed. This reminder cannot be sent again.
            </p>
          )}
          {role === "owner" &&
            !["revoked", "cancelled"].includes(grant.status) && (
              <div className="flex flex-wrap gap-2">
                {grant.status === "confirming" && (
                  <Button
                    disabled={busy}
                    onClick={() => act("grant")}
                    variant="outline"
                  >
                    Check grant
                  </Button>
                )}
                <Button
                  disabled={busy}
                  onClick={() => act("revoke")}
                  variant="outline"
                >
                  {grant.status === "revoking"
                    ? "Check revocation"
                    : "Revoke delegation"}
                </Button>
              </div>
            )}

          {grant.canExercise && (
            <Button disabled={busy} onClick={() => act("remind")}>
              Send one reminder to guest {grant.position}
            </Button>
          )}
        </>
      )}
      {role === "owner" &&
        view &&
        (!grant || ["revoked", "cancelled"].includes(grant.status)) &&
        view.targets.length > 0 && (
          <>
            <p className="text-sm">
              Let one member remind a guest using the guest’s current signing
              link. The grant ends within 24 hours and applies to the agreement
              at its current stage.
            </p>
            <label className="block text-sm">
              Workspace member
              <select
                className="mt-1 block w-full rounded border p-2"
                value={wallet}
                onChange={(e) => setWallet(e.target.value)}
              >
                <option value="">Select a member</option>
                {members.map((m) => (
                  <option key={m.walletId} value={m.walletId}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Guest to remind
              <select
                className="mt-1 block w-full rounded border p-2"
                value={position}
                onChange={(e) => setPosition(e.target.value)}
              >
                <option value="">Select a guest</option>
                {view.targets.map((t) => (
                  <option key={t.position} value={t.position}>
                    {t.position}. {t.name}
                  </option>
                ))}
              </select>
            </label>
            <Button
              disabled={busy || !wallet || !position}
              onClick={() => act("grant")}
            >
              Grant one reminder
            </Button>
          </>
        )}
      {role === "owner" && view && !grant && !view.targets.length && (
        <p className="text-sm">
          No guest currently has a delivered invitation available for a
          reminder.
        </p>
      )}
      {feeReview && role === "owner" && (
        <div className="space-y-2 border-t pt-3" role="status">
          <p className="text-sm">{dualLabel(feeReview.summary)}</p>
          <p className="break-all text-xs">Review digest {feeReview.digest}</p>
          <Button
            disabled={busy}
            onClick={() =>
              act(feeReview.body.action as "grant" | "revoke", true)
            }
          >
            Authorize Mainnet fees and continue
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => setFeeReview(null)}
          >
            Cancel fee review
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
      <Button
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setError("");
          refresh((n) => n + 1);
        }}
      >
        Refresh delegation
      </Button>
    </section>
  );
}
