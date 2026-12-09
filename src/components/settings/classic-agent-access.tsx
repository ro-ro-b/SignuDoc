"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  ClassicGrantSummary,
  ClassicScope,
} from "@/lib/classic-mcp/grants";

const path = "/api/account/agent-access";
const choices: Record<ClassicScope, string> = {
  "classic:read":
    "Read contacts, templates, envelopes, reports and audit history.",
  "classic:prepare":
    "Save contacts and templates and prepare unsent envelopes from templates.",
  "classic:send":
    "Send reviewed envelopes and their email invitations with the account’s usual signing checks.",
};
export function ClassicAgentAccess({
  account,
  endpoint,
  network,
}: {
  account: { id: string; email: string };
  endpoint: string;
  network: "sandbox" | "mainnet";
}) {
  const [connections, setConnections] = useState<ClassicGrantSummary[] | null>(
    null,
  );
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<ClassicScope[]>(["classic:read"]);
  const [minutes, setMinutes] = useState(60);
  const [token, setToken] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  const posting = useRef(false);
  const attempt = useRef<string | null>(null);
  const [reads, setReads] = useState(0);
  function refresh() {
    setReads((count) => count + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    fetch(path, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (
          !response.ok ||
          data.accountId !== account.id ||
          !Array.isArray(data.grants)
        )
          throw new Error("Invalid account connection list");
        setConnections(data.grants as ClassicGrantSummary[]);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setConnections(null);
        setNotice("Connections could not be read. Refresh or sign in again.");
      });
    return () => controller.abort();
  }, [account.id, reads]);
  useEffect(() => {
    const clear = () => {
      setToken("");
      setRevealed(false);
    };
    window.addEventListener("pagehide", clear);
    return () => window.removeEventListener("pagehide", clear);
  }, []);
  async function change(action: "create" | "revoke", id?: string) {
    if (posting.current) return;
    posting.current = true;
    setPending(true);
    setNotice("");
    const grantId = id ?? (attempt.current ??= crypto.randomUUID());
    try {
      const res = await fetch(path, {
        method: "POST",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          id: grantId,
          expectedAccount: account.id,
          ...(action === "create" ? { name, scopes, minutes } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setNotice(data.error ?? "Check your account connections.");
        return;
      }
      if (
        action === "create" &&
        typeof data.token === "string" &&
        data.grant?.id === grantId
      ) {
        setToken(data.token);
        setRevealed(false);
        setName("");
        attempt.current = null;
      } else if (action === "revoke" && data.revoked === grantId) {
        setNotice("Connection revoked.");
        setToken("");
        if (attempt.current === grantId) attempt.current = null;
      }
    } catch {
      setNotice(
        "Check the connection list. If a token was issued and its response was lost, revoke that connection before replacing it.",
      );
    } finally {
      refresh();
      posting.current = false;
      setPending(false);
    }
  }
  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <Link href="/settings" className="btn-quiet">
        Back to settings
      </Link>
      <header className="space-y-1">
        <h1 className="text-2xl font-extrabold">Sender agent access</h1>
        <p className="text-sm text-(--secondary)">
          Connect a client to the private sender account for{" "}
          <strong>{account.email}</strong> on <strong>Dual {network === "mainnet" ? "Mainnet" : "Sandbox"}</strong>.
          This token cannot be used on the other network. Signing out ends the
          connections created in that session.
        </p>
      </header>
      <form
        className="panel space-y-4 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          void change("create");
        }}
      >
        <label className="block text-sm font-semibold">
          Connection name
          <input
            className="field-input mt-1"
            maxLength={64}
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. My Codex"
          />
        </label>
        <fieldset className="space-y-2">
          <legend className="mb-1 font-semibold">Permissions</legend>
          {(Object.entries(choices) as [ClassicScope, string][]).map(
            ([scope, description]) => (
              <label
                key={scope}
                className="flex items-start gap-3 rounded-xl border border-(--border) p-3 text-sm"
              >
                <input
                  className="mt-1"
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked;
                    setScopes((s) =>
                      checked ? [...s, scope] : s.filter((v) => v !== scope),
                    );
                  }}
                />
                {description}
              </label>
            ),
          )}
        </fieldset>
        <label className="block text-sm font-semibold">
          Expires after
          <select
            className="field-input mt-1"
            value={minutes}
            onChange={(e) => setMinutes(Number(e.target.value))}
          >
            <option value={15}>15 minutes</option>
            <option value={60}>1 hour</option>
            <option value={240}>4 hours</option>
          </select>
        </label>
        <Button
          disabled={pending || !name.trim() || !scopes.length || Boolean(token)}
          type="submit"
        >
          Create account token
        </Button>
      </form>
      {token && (
        <section className="panel space-y-3 p-6">
          <h2 className="text-lg font-bold">One-time account token</h2>
          <input
            aria-label="One-time account token"
            className="field-input font-mono"
            readOnly
            type={revealed ? "text" : "password"}
            value={token}
            autoComplete="off"
            spellCheck={false}
            onFocus={(e) => e.target.select()}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(token);
                  setNotice("Token copied.");
                } catch {
                  setRevealed(true);
                  setNotice("Select the token to copy it.");
                }
              }}
            >
              Copy token
            </Button>
            <Button variant="outline" onClick={() => setRevealed(!revealed)}>
              {revealed ? "Hide token" : "Show token"}
            </Button>
            <Button variant="outline" onClick={() => setToken("")}>
              Done
            </Button>
          </div>
        </section>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}
      <section className="panel space-y-2 p-6">
        <h2 className="text-lg font-bold">Client settings</h2>
        <p className="text-sm">
          Use Streamable HTTP at this URL. In the client’s private settings set
          the <code>Authorization</code> header to{" "}
          <code>Bearer &lt;account token&gt;</code>.
        </p>
        <code className="block break-all text-sm">{endpoint}</code>
      </section>
      <section className="panel space-y-3 p-6">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold">Connections</h2>
          <button className="btn-quiet" onClick={refresh}>
            Refresh
          </button>
        </div>
        {connections === null ? (
          <p className="text-sm">Waiting for your account…</p>
        ) : connections.length === 0 ? (
          <p className="text-sm">No active connections.</p>
        ) : (
          <ul className="divide-y divide-(--border)">
            {connections.map((g) => (
              <li
                className="flex flex-wrap items-center justify-between gap-3 py-3"
                key={g.id}
              >
                <div>
                  <strong>{g.name}</strong>
                  <p className="text-sm text-(--secondary)">
                    {g.scopes.map((s) => s.split(":")[1]).join(", ")} • expires{" "}
                    {new Date(g.expiresAt).toLocaleString()}
                  </p>
                </div>
                <Button
                  variant="outline"
                  disabled={pending}
                  aria-label={`Revoke ${g.name}`}
                  onClick={() => void change("revoke", g.id)}
                >
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
