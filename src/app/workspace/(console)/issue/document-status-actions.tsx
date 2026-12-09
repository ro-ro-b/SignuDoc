import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/components/workspace/workspace-ui";

import {
  documentLabels,
  documentVerificationPath,
  type IssuedDocument,
} from "./document-input";
import {
  changeDocumentStatus,
  fetchDocumentStatus,
  readStatusChange,
  type DocumentStatus,
  type StatusChange,
} from "./document-status";

const changed = "signudoc-document-status-changed";
const serverSnapshot = () => null;
const statusLabels = {
  current: "Current",
  replaced: "Replaced",
  withdrawn: "Withdrawn",
  unavailable: "Unavailable",
};

function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener("storage", notify);
  };
}

type StatusRead =
  { state: "loading" | "failed" } | { state: "ready"; value: DocumentStatus };

export function DocumentStatusActions({
  workspaceId,
  source,
  issuedDocuments,
  canStartIssuance,
  onStartIssuance,
  onStatusRead,
  onClose,
  panelId,
}: {
  workspaceId: string;
  source: IssuedDocument;
  issuedDocuments: readonly IssuedDocument[];
  canStartIssuance: boolean;
  onStartIssuance: () => void;
  onStatusRead: (reference: string, value: DocumentStatus | null) => void;
  onClose: () => void;
  panelId: string;
}) {
  const reference = source.reference;
  const storageKey = `signudoc-document-status:${workspaceId}:${reference}`;
  const request = useSyncExternalStore(
    subscribe,
    () => {
      try {
        return localStorage.getItem(storageKey);
      } catch {
        return null;
      }
    },
    serverSnapshot,
  );
  const pending = readStatusChange(request, reference);
  const [status, setStatus] = useState<StatusRead>({ state: "loading" });
  const [refresh, setRefresh] = useState(0);
  const [action, setAction] = useState<"replace" | "withdraw" | null>(null);
  const [replacement, setReplacement] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const active = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
    const cancel = () => active.current?.abort();
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchDocumentStatus(reference, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setStatus({ state: "ready", value });
        onStatusRead(reference, value);
      },
      () => {
        if (controller.signal.aborted) return;
        setStatus({ state: "failed" });
        onStatusRead(reference, null);
      },
    );
    return () => controller.abort();
  }, [reference, refresh, onStatusRead]);

  function reloadStatus() {
    setStatus({ state: "loading" });
    setRefresh((value) => value + 1);
  }

  function clearRequest(sent: StatusChange) {
    try {
      const saved = readStatusChange(
        localStorage.getItem(storageKey),
        reference,
      );
      if (saved?.requestId === sent.requestId)
        localStorage.removeItem(storageKey);
      window.dispatchEvent(new Event(changed));
    } catch {
      // A subsequent check can reconcile the same request if the entry remains.
    }
  }

  async function send(change: StatusChange, retry = false) {
    if (active.current) return;
    setMessage("");
    try {
      const stored = localStorage.getItem(storageKey);
      const saved = readStatusChange(stored, reference);
      const payload = JSON.stringify(change);
      if (stored && (!saved || JSON.stringify(saved) !== payload)) {
        window.dispatchEvent(new Event(changed));
        setMessage("Review the saved request before making another change.");
        return;
      }
      if (retry && !saved) {
        window.dispatchEvent(new Event(changed));
        reloadStatus();
        return;
      }
      if (!saved) {
        localStorage.setItem(storageKey, payload);
        window.dispatchEvent(new Event(changed));
      }
    } catch {
      setMessage("Allow browser storage to save and recover this request.");
      return;
    }
    const controller = new AbortController();
    active.current = controller;
    onStatusRead(reference, null);
    setBusy(true);
    setStatus({ state: "loading" });
    resetAction();
    heading.current?.focus();
    try {
      const outcome = await changeDocumentStatus(
        reference,
        change,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (outcome.state === "completed") {
        clearRequest(change);
        setStatus({ state: "ready", value: outcome.documentStatus });
        onStatusRead(reference, outcome.documentStatus);
        setMessage("Status change confirmed.");
      } else if (outcome.state === "pending") {
        setStatus({ state: "ready", value: outcome.documentStatus });
        onStatusRead(reference, outcome.documentStatus);
        setMessage(
          "Status change awaiting confirmation. Check this same request again.",
        );
      } else if (outcome.state === "conflict") {
        clearRequest(change);
        setMessage(
          "SignuDoc couldn’t apply this change. Check the current document status and replacement.",
        );
        reloadStatus();
      } else {
        setStatus({ state: "failed" });
        setMessage(
          "Sign back in as the workspace owner to check this saved request.",
        );
      }
    } catch {
      if (!controller.signal.aborted) {
        setStatus({ state: "failed" });
        setMessage(
          "SignuDoc couldn’t confirm the change. Check this same request again.",
        );
      }
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  const statusValue = status.state === "ready" ? status.value : null;
  const replacements = issuedDocuments.filter(
    (candidate) =>
      candidate.reference !== reference && candidate.statusAvailable !== false,
  );
  const selected = replacements.find(
    (candidate) => candidate.reference === replacement,
  );
  const canChange = !pending && !busy && statusValue?.status === "current";
  const canCheckAgain =
    !pending &&
    (status.state === "failed" ||
      (statusValue?.status === "unavailable" && !statusValue.legacy));

  function resetAction() {
    setAction(null);
    setConfirming(false);
    setReplacement("");
  }

  function confirmChange() {
    const requestId = crypto.randomUUID();
    if (action === "withdraw") void send({ requestId, action });
    else if (selected) {
      void send({
        requestId,
        action: "replace",
        replacementReference: selected.reference,
      });
    }
  }

  return (
    <section
      id={panelId}
      aria-labelledby={`${panelId}-heading`}
      className="well space-y-3 p-4 text-sm"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <h4
        id={`${panelId}-heading`}
        ref={heading}
        tabIndex={-1}
        className="scroll-mt-24 font-bold"
      >
        Document status
        <span className="sr-only"> for {reference}</span>
      </h4>
      {status.state === "loading" ? (
        <p role="status">
          {busy ? "Checking status change…" : "Checking document status…"}
        </p>
      ) : statusValue ? (
        <div className="space-y-1" role="status">
          <p className="font-semibold">{statusLabels[statusValue.status]}</p>
          {statusValue.status === "unavailable" && (
            <p className="text-(--secondary)">
              {statusValue.legacy
                ? "This document was issued before status tracking was available."
                : "The current status could not be confirmed. Check again before making a change."}
            </p>
          )}
          {"effectiveAt" in statusValue && statusValue.effectiveAt && (
            <time
              className="text-(--secondary)"
              dateTime={statusValue.effectiveAt}
            >
              {formatDateTime(Date.parse(statusValue.effectiveAt))}
            </time>
          )}
          {statusValue.status === "replaced" && (
            <p className="break-all text-(--secondary)">
              Replacement{" "}
              <a
                className="font-mono text-(--accent-ink) underline"
                href={documentVerificationPath(statusValue.replacementReference)}
                rel="noopener noreferrer"
                target="_blank"
              >
                {statusValue.replacementReference}
              </a>
            </p>
          )}
        </div>
      ) : (
        <p role="status" className="text-(--secondary)">
          SignuDoc couldn’t read the document status.
        </p>
      )}

      {pending && (
        <div className="space-y-2">
          <p className="break-all text-(--secondary)">
            {pending.action === "replace"
              ? `Saved request to replace with ${pending.replacementReference}.`
              : "Saved request to withdraw this document."}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || status.state === "loading"}
            onClick={() => void send(pending, true)}
          >
            {busy ? "Checking change…" : "Check status change"}
          </Button>
        </div>
      )}

      {canChange && !action && (
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAction("replace")}
          >
            Replace document
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setAction("withdraw")}
          >
            Withdraw document
          </Button>
        </div>
      )}

      {canChange && action && (
        <div className="space-y-3">
          {action === "replace" && !confirming && (
            <>
              <p className="text-(--secondary)">
                Issue the corrected PDF first, then select its verification
                reference here.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canStartIssuance}
                onClick={onStartIssuance}
              >
                Issue corrected PDF
              </Button>
              {replacements.length > 0 && (
                <label className="block space-y-1 font-semibold">
                  Issued replacement
                  <select
                    className="field-input block w-full"
                    value={replacement}
                    onChange={(event) => setReplacement(event.target.value)}
                  >
                    <option value="">Select a document</option>
                    {replacements.map((candidate) => (
                      <option
                        key={candidate.reference}
                        value={candidate.reference}
                      >
                        {candidate.privateTitle ??
                          documentLabels[candidate.documentType]}{" "}
                        · {candidate.reference}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {(action === "withdraw" || confirming) && (
            <p className="break-words font-medium">
              {action === "withdraw"
                ? `Withdraw ${source.reference}? Recipients will see that the document was withdrawn. This change is permanent.`
                : `Replace ${source.reference} with ${replacement}? Recipients checking the original will see the replacement reference. This change is permanent.`}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {action === "replace" && !confirming ? (
              <Button
                type="button"
                size="sm"
                disabled={!selected}
                onClick={() => setConfirming(true)}
              >
                Review replacement
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                variant={action === "withdraw" ? "destructive" : "default"}
                disabled={action === "replace" && !selected}
                onClick={confirmChange}
              >
                {action === "withdraw"
                  ? "Confirm withdrawal"
                  : "Confirm replacement"}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={resetAction}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {canCheckAgain && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={reloadStatus}
        >
          Check status again
        </Button>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
