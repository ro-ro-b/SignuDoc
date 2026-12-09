"use client";
import { useCallback, useEffect, useState } from "react";
import { BuyerDocuments } from "@/components/document-use/buyer-documents";
import { Button } from "@/components/ui/button";
import {
  outcomeActions,
  type DeskAction,
} from "@/lib/agent-outcomes/contracts";
import type { OutcomeOverview } from "@/lib/agent-outcomes/client";

type View = Pick<OutcomeOverview, "desk" | "permissions" | "requests">;
export function ReceivingDesk({
  workspaceId,
  workspaceName,
  selected,
}: {
  workspaceId: string;
  workspaceName: string;
  selected?: string;
}) {
  const [view, setView] = useState<View | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [status, setStatus] = useState("");
  const [openRecords, setOpenRecords] = useState<Set<string>>(
    () => new Set(selected ? [selected] : []),
  );
  const [code, setCode] = useState(""),
    [sender, setSender] = useState<{
      name: string;
      organization: string;
    } | null>(null);
  const [kind, setKind] = useState<DeskAction>("booking_request"),
    [name, setName] = useState(workspaceName + " desk");
  const call = useCallback(
    async (body?: Record<string, unknown>, signal?: AbortSignal) => {
      const response = await fetch(
        "/api/workspace/receiving-desk" +
          (body
            ? ""
            : "?" + new URLSearchParams({ expectedWorkspaceId: workspaceId })),
        {
          cache: "no-store",
          credentials: "same-origin",
          signal,
          ...(body
            ? {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  ...body,
                  expectedWorkspaceId: workspaceId,
                }),
              }
            : {}),
        },
      );
      const data = await response.json();
      if (!response.ok)
        throw new Error(data.error ?? "The receiving desk is unavailable.");
      return data;
    },
    [workspaceId],
  );
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const result: View = await call(undefined, signal);
      if (!signal?.aborted) setView(result);
    },
    [call],
  );
  useEffect(() => {
    const c = new AbortController();
    void call(undefined, c.signal)
      .then((result: View) => {
        if (!c.signal.aborted) setView(result);
      })
      .catch((error: Error) => {
        if (!c.signal.aborted) setError(error.message);
      });
    return () => c.abort();
  }, [call]);
  async function perform(run: () => Promise<void>) {
    if (busy) return;
    setError("");
    setStatus("");
    setBusy(true);
    try {
      await run();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "The desk could not confirm that change.",
      );
    } finally {
      setBusy(false);
    }
  }
  const selectedRecord = view?.requests.find((r) => r.id === selected);
  const headline = view?.desk?.name ?? "Receiving desk";
  const section =
    "rounded-2xl border border-(--border) bg-(--paper) p-5 space-y-3";
  return (
    <div className="mx-auto max-w-4xl space-y-5">
      <header>
        <h1 className="text-3xl font-bold">{headline}</h1>
        <p className="mt-2 text-(--secondary)">
          Review draft requests received by {workspaceName} after their
          approvals were verified on Dual.
        </p>
      </header>
      {error && (
        <p role="alert" className="notice notice-warning">
          {error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      {selected && view && !selectedRecord && (
        <p role="status">
          This request is unavailable in your receiving workspace.
        </p>
      )}
      <section className={section}>
        <div className="flex items-center justify-between">
          <h2 className="text-xl font-semibold">Received requests</h2>
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void perform(() => refresh())}
          >
            Refresh
          </Button>
        </div>
        {!view ? (
          <p>Loading requests…</p>
        ) : !view.requests.length ? (
          <p>Your approved requests will appear here.</p>
        ) : (
          <ul className="space-y-3">
            {(selectedRecord
              ? [
                  selectedRecord,
                  ...view.requests.filter((r) => r.id !== selectedRecord.id),
                ]
              : view.requests
            ).map((r) => (
              <li
                key={r.id}
                className="rounded-xl border border-(--border) p-4"
              >
                <details
                  open={selected === r.id || undefined}
                  onToggle={(event) => {
                    const open = event.currentTarget.open;
                    setOpenRecords((previous) => {
                      if (previous.has(r.id) === open) return previous;
                      const next = new Set(previous);
                      if (open) next.add(r.id);
                      else next.delete(r.id);
                      return next;
                    });
                  }}
                >
                  <summary className="cursor-pointer font-semibold">
                    {r.number} · {r.deliverable.selectedOption}
                  </summary>
                  <p className="my-2">{r.deliverable.goal}</p>
                  <p className="text-sm">{outcomeActions[r.action]} · Draft</p>
                  {r.action === "purchase_request" && openRecords.has(r.id) && (
                    <BuyerDocuments
                      key={workspaceId + r.id}
                      workspaceId={workspaceId}
                      requestId={r.id}
                    />
                  )}
                  <p className="my-2 whitespace-pre-wrap">
                    {r.deliverable.draft}
                  </p>
                  {r.approvalDetails && (
                    <div className="my-3 space-y-1 text-sm">
                      <p>
                        Approved by {r.approvalDetails.sender}, version{" "}
                        {r.approvalDetails.version}
                      </p>
                      <p>
                        {new Date(
                          r.approvalDetails.approvedAt,
                        ).toLocaleString()}
                      </p>
                      <details>
                        <summary className="cursor-pointer">
                          Approval details
                        </summary>
                        <p className="mt-2 break-all">
                          Dual organization {r.approvalDetails.organizationId}
                        </p>
                        <p className="mt-1 break-all">
                          Approved draft SHA-256{" "}
                          <code>{r.approvalDetails.deliverableSha256}</code>
                        </p>
                      </details>
                    </div>
                  )}
                  <a
                    className="break-all text-sm underline"
                    href={`https://api-sandbox.dual.network/public/objects/${encodeURIComponent(r.objectId)}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View verified Dual object
                  </a>
                </details>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className={section}>
        <h2 className="text-xl font-semibold">Sender permissions</h2>
        {view?.permissions.map((p) => (
          <div
            key={p.id}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <span>
              {p.sender} · {outcomeActions[p.action]}
            </span>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  await call({ action: "revoke", permissionId: p.id });
                  await refresh();
                  setStatus(
                    "Future requests using this permission are blocked.",
                  );
                })
              }
            >
              Revoke permission
            </Button>
          </div>
        ))}
        <details>
          <summary className="cursor-pointer font-medium">
            Connect a sender
          </summary>
          <div className="mt-4 grid max-w-xl gap-3">
            <label>
              Sender connection code
              <input
                className="field-input block w-full"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value);
                  setSender(null);
                }}
              />
            </label>
            <Button
              disabled={busy || !code.trim()}
              variant="outline"
              onClick={() =>
                void perform(async () =>
                  setSender(
                    (await call({ action: "lookup", code: code.trim() }))
                      .sender,
                  ),
                )
              }
            >
              Check sender
            </Button>
            {sender && (
              <>
                <p>
                  {sender.name} · Dual organization {sender.organization}
                </p>
                {!view?.desk && (
                  <label>
                    Desk name
                    <input
                      className="field-input block w-full"
                      value={name}
                      maxLength={100}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </label>
                )}
                <label>
                  Allowed request type
                  <select
                    className="field-input block w-full"
                    value={kind}
                    onChange={(e) => setKind(e.target.value as DeskAction)}
                  >
                    {(Object.keys(outcomeActions) as DeskAction[]).map((k) => (
                      <option key={k} value={k}>
                        {outcomeActions[k]}
                      </option>
                    ))}
                  </select>
                </label>
                <Button
                  disabled={busy || !name.trim()}
                  onClick={() =>
                    void perform(async () => {
                      await call({
                        action: "grant",
                        kind,
                        code: code.trim(),
                        deskName: view?.desk?.name ?? name,
                      });
                      await refresh();
                      setSender(null);
                      setCode("");
                      setStatus("Sender permission is active.");
                    })
                  }
                >
                  Allow this sender and request type
                </Button>
              </>
            )}
          </div>
        </details>
      </section>
    </div>
  );
}
