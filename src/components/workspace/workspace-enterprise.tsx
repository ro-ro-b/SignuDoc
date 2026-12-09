"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { EnterpriseAccessStatus } from "@/lib/dual-workspace/enterprise-policy";

const path = "/api/workspace/enterprise/";
async function request(endpoint: string, body?: unknown) {
  const response = await fetch(
    path + endpoint,
    body === undefined
      ? { cache: "no-store" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
        },
  );
  const result = await response.json();
  if (!response.ok)
    throw new Error(result.error || "This request could not be completed.");
  return result;
}
export function EnterpriseSignIn({ resume }: { resume?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <>
      <button
        className="btn-primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setError("");
          try {
            const { url } = await request("start", resume ? { resume } : {});
            window.location.assign(url);
          } catch (e) {
            setError(
              e instanceof Error ? e.message : "Sign-in could not start.",
            );
            setBusy(false);
          }
        }}
      >
        {busy ? "Opening provider…" : "Continue to identity provider"}
      </button>
      {error && <p role="alert">{error}</p>}
      <p>
        <button
          className="underline"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const result = await fetch("/api/workspace/sign-out", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: "{}",
              });
              if (!result.ok)
                throw new Error("Sign-out could not finish. Try again.");
              router.replace("/workspace/start?mode=sign-in");
              router.refresh();
            } catch (e) {
              setError(
                e instanceof Error ? e.message : "Sign-out could not finish.",
              );
              setBusy(false);
            }
          }}
        ><DualText>
          Sign out of Dual
        </DualText></button>
      </p>
    </>
  );
}
type Member = {
  walletId: string;
  email: string | null;
  subject: string | null;
};
type Policy = {
  available: boolean;
  issuer?: string;
  revision?: string | null;
  members?: Member[];
  bindings?: { walletId: string; subject: string }[];
};
const accessMessages: Record<EnterpriseAccessStatus, string> = {
  not_member: "Dual could not confirm an accepted membership for this teammate.",
  dual_only: "Dual confirmed the membership. This teammate uses Dual sign-in.",
  binding_required:
    "Dual confirmed the membership. Assign an enterprise identity to let this teammate enter.",
  provider_active:
    "Dual confirmed the membership and the identity provider reports an active account.",
  provider_inactive:
    "Dual confirmed the membership. The identity provider reports a blocked or removed account.",
};
export function EnterprisePolicySettings() {
  const [policy, setPolicy] = useState<Policy | null>(null),
    [error, setError] = useState(""),
    [wallet, setWallet] = useState(""),
    [subject, setSubject] = useState(""),
    [access, setAccess] = useState<{
      walletId: string;
      status: EnterpriseAccessStatus;
    } | null>(null),
    [busy, setBusy] = useState(false),
    [confirm, setConfirm] = useState(false);
  useEffect(() => {
    let live = true;
    request("policy")
      .then((value) => {
        if (live) setPolicy(value);
      })
      .catch(() => {
        if (live) setError("Enterprise identity settings could not be loaded.");
      });
    return () => {
      live = false;
    };
  }, []);
  if ((!policy && !error) || (policy && !policy.available)) return null;
  const act = async (action: "bind" | "remove" | "disable") => {
    if (!confirm || busy) return;
    setBusy(true);
    setError("");
    setAccess(null);
    try {
      await request("policy", {
        action,
        revision: policy?.revision ?? null,
        confirm: true,
        ...(action !== "disable" ? { walletId: wallet } : {}),
        ...(action === "bind" ? { subject } : {}),
      });
      setPolicy(await request("policy"));
      setConfirm(false);
      setSubject("");
      setWallet("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Settings could not be saved.");
    } finally {
      setBusy(false);
    }
  };
  const checkAccess = async () => {
    if (!wallet || busy) return;
    setBusy(true);
    setError("");
    setAccess(null);
    try {
      const result: { status: EnterpriseAccessStatus } = await request(
        "policy/check",
        { walletId: wallet },
      );
      setAccess({ walletId: wallet, status: result.status });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Access could not be checked.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel space-y-3 p-5">
      <h2 className="text-lg font-bold">Enterprise member sign-in</h2>
      {error && <p role="alert">{error}</p>}
      {policy?.available && (
        <>
          <p>
            {policy.revision
              ? "Enterprise verification is required for teammates."
              : "Binding the first account enables enterprise verification for all teammates."}{" "}<DualText>
            Members without a binding cannot enter. The workspace owner keeps
            their Dual sign-in.
          </DualText></p>
          <p className="break-all text-sm">
            Identity provider: {policy.issuer}
          </p>
          <label className="block"><DualText>
            Accepted Dual teammate
            </DualText><select
              className="form-input block"
              value={wallet}
              disabled={busy}
              onChange={(e) => {
                setWallet(e.target.value);
                setAccess(null);
                setSubject(
                  policy.members?.find((m) => m.walletId === e.target.value)
                    ?.subject ?? "",
                );
                setConfirm(false);
              }}
            >
              <option value="">Select a teammate</option>
              {policy.members?.map((m) => (
                <option key={m.walletId} value={m.walletId}>
                  {m.email ?? m.walletId} · {m.walletId}
                </option>
              ))}
              {policy.bindings
                ?.filter(
                  (b) =>
                    !policy.members?.some((m) => m.walletId === b.walletId),
                )
                .map((b) => (
                  <option key={b.walletId} value={b.walletId}>
                    {b.walletId} (former teammate)
                  </option>
                ))}
            </select>
          </label>
          <button
            type="button"
            className="btn-quiet"
            disabled={!wallet || busy}
            onClick={() => void checkAccess()}
          >
            Check member access
          </button>
          {access?.walletId === wallet && (
            <p role="status">{dualLabel(accessMessages[access.status])}</p>
          )}
          <label className="block">
            Auth0 user ID
            <input
              className="form-input block"
              maxLength={255}
              value={subject}
              onChange={(e) => {
                setSubject(e.target.value);
                setConfirm(false);
              }}
              autoComplete="off"
            />
          </label>
          <label className="flex items-baseline gap-2">
            <input
              type="checkbox"
              checked={confirm}
              onChange={(e) => setConfirm(e.target.checked)}
            />
            I confirm this change to member access.
          </label>
          <div className="flex flex-wrap gap-3">
            <button
              className="btn-primary"
              disabled={!confirm || busy || !wallet || !subject}
              onClick={() => void act("bind")}
            >
              Save binding
            </button>
            <button
              className="btn-quiet"
              disabled={
                !confirm ||
                busy ||
                !policy.bindings?.some((b) => b.walletId === wallet)
              }
              onClick={() => void act("remove")}
            >
              Remove binding
            </button>
            {policy.revision && (
              <button
                className="btn-quiet"
                disabled={!confirm || busy}
                onClick={() => void act("disable")}
              >
                Disable enterprise verification
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
