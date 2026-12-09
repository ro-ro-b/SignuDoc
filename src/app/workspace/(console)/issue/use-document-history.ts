import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import {
  documentApi,
  readDocumentHistory,
  readPendingDocument,
  requestIdPattern,
  type DocumentIssue,
  type PendingDocument,
} from "./document-input.ts";

const changed = "signudoc-document-issue-changed";
const readServerSnapshot = () => null;

function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => {
    window.removeEventListener(changed, notify);
    window.removeEventListener("storage", notify);
  };
}

export function pendingDocumentPrefix(workspaceId: string) {
  return `signudoc-document-issue:${workspaceId}:`;
}

function readStored(prefix: string): string {
  const pending: PendingDocument[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const issue = readPendingDocument(localStorage.getItem(key));
      if (issue && key === prefix + issue.requestId) pending.push(issue);
    }
  } catch {
    // A blocked browser store leaves durable history available from the API.
  }
  return JSON.stringify(pending);
}

export function usePendingDocuments(prefix: string) {
  return useSyncExternalStore(
    subscribe,
    () => readStored(prefix),
    readServerSnapshot,
  );
}

export function saveStored(
  prefix: string,
  issue: PendingDocument,
  replacedRequestId?: string,
) {
  localStorage.setItem(prefix + issue.requestId, JSON.stringify(issue));
  if (replacedRequestId) localStorage.removeItem(prefix + replacedRequestId);
  window.dispatchEvent(new Event(changed));
}

export function clearStored(prefix: string, ...requestIds: string[]) {
  try {
    for (const requestId of requestIds)
      localStorage.removeItem(prefix + requestId);
    window.dispatchEvent(new Event(changed));
  } catch {
    // The confirmed server history supersedes this local entry.
  }
}

function resumeKey(workspaceId: string) {
  return `signudoc-document-resume:${workspaceId}`;
}

export function documentResumeDestination(
  workspaceId: string,
  requestId: string,
  browser: Pick<Window, "sessionStorage" | "dispatchEvent"> = window,
) {
  try {
    browser.sessionStorage.setItem(resumeKey(workspaceId), requestId);
    browser.dispatchEvent(new Event(changed));
    return "/workspace/issue?resume=1";
  } catch {
    return "/workspace/issue#document-history";
  }
}

export function keepIssuanceRequestOnRefresh(
  workspaceId: string,
  requestId: string,
  browser: Pick<Window, "sessionStorage" | "dispatchEvent" | "history"> = window,
) {
  const destination = documentResumeDestination(workspaceId, requestId, browser);
  browser.history.replaceState(null, "", destination);
}

export function readDocumentResume(
  workspaceId: string,
  browser: Pick<Window, "sessionStorage"> = window,
) {
  try {
    const id = browser.sessionStorage.getItem(resumeKey(workspaceId));
    return id && requestIdPattern.test(id) ? id : null;
  } catch {
    return null;
  }
}

export function useDocumentResume(workspaceId: string, enabled: boolean) {
  return useSyncExternalStore(
    subscribe,
    () => (enabled ? readDocumentResume(workspaceId) : null),
    readServerSnapshot,
  );
}

type History =
  | { state: "loading" | "unavailable" }
  | { state: "ready"; documents: DocumentIssue[]; refreshing: boolean };

export function useDocumentHistory(
  workspaceId: string,
  view: "recent" | "dashboard" = "recent",
) {
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState<History>({ state: "loading" });
  const reloadHistory = useCallback(() => {
    setHistory((previous) =>
      previous.state === "ready"
        ? { ...previous, refreshing: true }
        : { state: "loading" },
    );
    setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const url =
          view === "dashboard" ? `${documentApi}?view=dashboard` : documentApi;
        const response = await fetch(url, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Document history unavailable");
        const documents = readDocumentHistory(
          await response.json(),
          workspaceId,
        );
        if (!documents) throw new Error("Invalid history");
        if (!controller.signal.aborted) {
          setHistory({ state: "ready", refreshing: false, documents });
        }
      } catch {
        if (!controller.signal.aborted) setHistory({ state: "unavailable" });
      }
    }
    void load();
    return () => controller.abort();
  }, [revision, view, workspaceId]);

  return { history, reloadHistory };
}
