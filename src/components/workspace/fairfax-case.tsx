"use client";

import { DualText } from "@/components/layout/dual-wordmark";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { FairfaxCaseView as Case } from "@/lib/notarization/flow";
const api = "/api/workspace/notarization";
async function load(
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Case> {
  const r = await fetch(api, {
    cache: "no-store",
    signal,
    ...(body
      ? {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const v = await r.json();
  if (!r.ok) throw new Error(v.error || "Case unavailable.");
  return v;
}
async function fileHash(f: File, limit: number) {
  if (!f.size || f.size > limit)
    throw new Error("The selected PDF exceeds the QA file limit.");
  const buf = await f.arrayBuffer();
  const sum = await crypto.subtle.digest("SHA-256", buf);
  return {
    bytes: new Uint8Array(buf),
    sha: Array.from(new Uint8Array(sum), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join(""),
  };
}
function encoded(bytes: Uint8Array) {
  let value = "";
  for (let i = 0; i < bytes.length; i += 8192)
    value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
export function FairfaxCase() {
  const [record, setRecord] = useState<Case | null>(null),
    [file, setFile] = useState<File | null>(null),
    [selectedUrl, setSelectedUrl] = useState<string | null>(null),
    [candidate, setCandidate] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    const c = new AbortController();
    load(undefined, c.signal)
      .then((data) => {
        if (!c.signal.aborted) setRecord(data);
      })
      .catch(() => {
        if (!c.signal.aborted)
          setError("The approved case could not be loaded.");
      });
    return () => c.abort();
  }, []);
  useEffect(
    () => () => {
      if (selectedUrl) URL.revokeObjectURL(selectedUrl);
    },
    [selectedUrl],
  );
  async function act(
    action: "authorize" | "send" | "reconcile" | "complete" | "refresh",
  ) {
    if (!record) return;
    setBusy(true);
    setError("");
    try {
      let body: Record<string, unknown> | undefined;
      if (action === "reconcile")
        body = { action, transactionId: record.transactionId || candidate };
      if (
        action === "authorize" ||
        action === "send" ||
        action === "complete"
      ) {
        if (!file) throw new Error("Choose the PDF you reviewed.");
        const result = await fileHash(
          file,
          action === "complete" ? 8 * 1024 * 1024 : 1024 * 1024,
        );
        if (action !== "complete" && result.sha !== record.sourceSha256)
          throw new Error("This file differs from the approved source PDF.");
        body =
          action === "complete"
            ? { action, finalSha256: result.sha, confirm: true }
            : {
                action,
                review: record.review,
                pdf: encoded(result.bytes),
                confirm: true,
              };
      }
      const result = await load(body);
      if (result.state !== record.state && result.state !== "authorized")
        setFile(null);
      setRecord(result);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not check the case.");
      if (
        action === "send" ||
        action === "authorize" ||
        action === "reconcile"
      ) {
        try {
          setRecord(await load());
        } catch {
          /* Keep the initial error available. */
        }
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel max-w-2xl space-y-5 p-6">
      <h1 className="text-2xl font-bold">Test notarization</h1>
      {error && <p role="alert">{error}</p>}
      {!record && !error && <p>Loading the approved case…</p>}
      {record && (
        <>
          <p>
            Proof Fairfax will email <strong>{record.signerEmail}</strong> to
            meet a test notary and complete this document.
          </p>
          <dl className="space-y-1 text-sm">
            <dt>Expected notary and act</dt>
            <dd>
              {record.notaryName} · {record.notaryRegistration} · {record.act}
            </dd>
            <dt>Fairfax organization</dt>
            <dd>{record.organizationId}</dd>
            <dt>Approved source PDF SHA-256</dt>
            <dd className="break-all font-mono">{record.sourceSha256}</dd>
          </dl>
          {(record.state === "review" ||
            record.state === "authorized" ||
            record.state === "sent") && (
            <label className="block space-y-2 font-semibold">
              {record.state === "sent"
                ? "Choose the notarized PDF received from Fairfax (up to 8 MiB)"
                : "Choose the QA PDF you reviewed (up to 1 MiB)"}
              <input
                className="block w-full text-sm"
                type="file"
                accept="application/pdf,.pdf"
                onChange={(e) => {
                  const picked = e.target.files?.[0] || null;
                  setFile(picked);
                  setSelectedUrl(
                    picked
                      ? URL.createObjectURL(
                          new Blob([picked], { type: "application/pdf" }),
                        )
                      : null,
                  );
                }}
              />
            </label>
          )}
          {file && selectedUrl && (
            <a
              className="inline-block underline"
              href={selectedUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open the selected PDF for review
            </a>
          )}
          {record.state === "review" && (
            <Button
              disabled={!file || busy}
              onClick={() => void act("authorize")}
            ><DualText>
              Authorize this PDF and recipient on Dual
            </DualText></Button>
          )}
          {record.state === "authorized" && (
            <Button disabled={!file || busy} onClick={() => void act("send")}>
              Send one Fairfax invitation
            </Button>
          )}
          {record.state === "reconcile" && (
            <>
              <p>
                Delivery was attempted. Check the existing Fairfax transaction
                before continuing.
              </p>
              {record.transactionId ? (
                <p>Transaction {record.transactionId}</p>
              ) : (
                <label className="block">
                  Existing Fairfax transaction ID
                  <input
                    className="block border p-2"
                    value={candidate}
                    onChange={(e) => setCandidate(e.target.value)}
                  />
                </label>
              )}
              <Button
                disabled={busy || !(record.transactionId || candidate)}
                onClick={() => void act("reconcile")}
              >
                Verify original transaction
              </Button>
            </>
          )}
          {record.state === "sent" && (
            <>
              <p>
                Fairfax returned the approved source PDF. Once the signer and
                notary finish, choose the returned notarized file.
              </p>
              <Button
                disabled={busy || !file}
                onClick={() => void act("complete")}
              ><DualText>
                Verify the meeting and record completion on Dual
              </DualText></Button>
            </>
          )}
          {record.state === "completed" && record.evidence && (
            <p className="break-all">
              Verified Fairfax meeting {record.evidence.meetingId} · Transaction{" "}
              {record.evidence.transactionId} · Final PDF SHA-256{" "}
              {record.evidence.pdfSha256}
            </p>
          )}
          {(
            [
              ["Authorization", record.authorized],
              ["Completion", record.completion],
            ] as const
          ).map(
            ([label, r]) =>
              r && (
                <details key={label}>
                  <summary>{label}<DualText> on Dual</DualText></summary>
                  <p className="break-all text-sm">
                    Object {r.objectId} · Action {r.actionId} · Change{" "}
                    {r.changeId} · State {r.stateHash}
                  </p>
                </details>
              ),
          )}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void act("refresh")}
          >
            Refresh case
          </Button>
        </>
      )}
    </section>
  );
}
