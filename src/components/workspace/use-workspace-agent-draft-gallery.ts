"use client";

import { useRouter } from "next/navigation";
import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  draftPath,
  exactDraftRequest,
  matchesDraftRequest,
  pickupReady,
  pickGallery,
  pickRequests,
  trackedDraftFromStorage,
  type DraftFields,
  type DraftRequest,
  type DraftRequests,
  type TrackedDraftRequest,
} from "./workspace-agent-draft-request-state";

export const requestsPath = "/api/workspace/agent-draft-requests";
const signedOutPath = "/workspace/start?mode=sign-in&ended=1";
const reviewMarker = "signudoc:agent-draft-review";

type ReadStatus = "checking" | "ready" | "offline" | "unavailable";

function useRequestRead<T>(
  path: string | null,
  pick: (payload: unknown) => T | null,
  interval: number,
  complete?: (data: T) => boolean,
) {
  const router = useRouter();
  const [snapshot, setSnapshot] = useState<{
    path: string;
    data: T | null;
    status: ReadStatus;
    checkedAt: number;
  }>();

  useEffect(() => {
    if (!path) return;
    const endpoint = path;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | null = null;
    let retryAt = 0;
    let finished = false;

    function report(status: ReadStatus, data?: T | null) {
      setSnapshot((previous) => ({
        path: endpoint,
        status,
        checkedAt: Date.now(),
        data:
          data === undefined
            ? previous?.path === endpoint
              ? previous.data
              : null
            : data,
      }));
    }

    async function read() {
      if (pending || finished || document.visibilityState !== "visible") return;
      clearTimeout(timeout);
      if (!navigator.onLine) {
        report("offline");
        return;
      }
      if (retryAt > Date.now()) {
        timeout = setTimeout(read, retryAt - Date.now());
        return;
      }
      const controller = new AbortController();
      pending = controller;
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(12_000),
          ]),
        });
        const body = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          finished = true;
          router.replace(signedOutPath);
          return;
        }
        if (response.status === 409 && body?.code === "wrong_step") {
          finished = true;
          router.replace("/workspace/start");
          return;
        }
        if (response.status === 429) {
          const seconds = Number(
            response.headers.get("Retry-After") ?? body?.retryAfterSeconds,
          );
          retryAt = Date.now() + (seconds > 0 ? seconds * 1_000 : 30_000);
        }
        const data = response.ok ? pick(body) : null;
        if (data) {
          finished = complete?.(data) ?? false;
          report("ready", data);
        } else {
          report(
            "unavailable",
            response.status === 403 || response.status === 404
              ? null
              : undefined,
          );
        }
      } catch {
        if (!controller.signal.aborted) report("offline");
      } finally {
        if (!controller.signal.aborted) {
          pending = null;
          if (!finished)
            timeout = setTimeout(
              read,
              Math.max(interval, retryAt - Date.now()),
            );
        }
      }
    }

    function pause() {
      clearTimeout(timeout);
      pending?.abort();
      pending = null;
    }

    function offline() {
      if (finished) return;
      pause();
      report("offline");
    }

    function visibilityChanged() {
      if (document.visibilityState === "visible") void read();
      else pause();
    }

    void read();
    window.addEventListener("focus", read);
    window.addEventListener("online", read);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      pause();
      window.removeEventListener("focus", read);
      window.removeEventListener("online", read);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [complete, interval, path, pick, router]);

  return snapshot?.path === path
    ? snapshot
    : { checkedAt: 0, data: null, status: "checking" as const };
}

type DraftSubmission = DraftFields & {
  grantId: string;
  note: string;
  templateId: string;
  sourceEnvelopeId?: string;
  expectedTemplateSha256?: string;
};
type DraftRequestInput = DraftSubmission &
  TrackedDraftRequest & { requirePickup: true };
type Feedback = {
  target: TrackedDraftRequest;
  status: "saving" | "uncertain" | "error" | "confirmed";
  message?: string;
  request?: DraftRequest;
};

function storedTarget() {
  if (typeof window === "undefined") return null;
  try {
    return trackedDraftFromStorage(window.sessionStorage.getItem(reviewMarker));
  } catch {
    return null;
  }
}

function saveTarget(target: TrackedDraftRequest | null) {
  try {
    if (target)
      window.sessionStorage.setItem(reviewMarker, JSON.stringify(target));
    else window.sessionStorage.removeItem(reviewMarker);
  } catch {
    // Blocking storage only prevents following the request through a reload.
  }
}

export function useWorkspaceAgentDraftGallery(
  enabled: boolean,
  canOpenReview: boolean,
) {
  const router = useRouter();
  const [target, setTarget] = useState<TrackedDraftRequest | null>(
    storedTarget,
  );
  const targetRef = useRef(target);
  const sending = useRef(false);
  const retryInput = useRef<DraftRequestInput | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const gallery = useRequestRead(
    enabled ? requestsPath : null,
    pickGallery,
    12_000,
  );
  const active =
    gallery.data?.workspaceId === target?.expectedWorkspace ? target : null;
  const complete = useCallback(
    (data: DraftRequests) => {
      const confirmed = active ? exactDraftRequest(data, active) : null;
      return (
        confirmed?.status === "failed" || confirmed?.status === "fulfilled"
      );
    },
    [active],
  );
  const exact = useRequestRead(
    active
      ? `${requestsPath}?requestId=${encodeURIComponent(active.requestId)}`
      : null,
    pickRequests,
    4_000,
    complete,
  );
  const currentFeedback =
    feedback?.target.requestId === active?.requestId ? feedback : null;
  const readback = active ? exactDraftRequest(exact.data, active) : null;
  const request = readback ?? currentFeedback?.request ?? null;
  // The marker contains no recipient data. After a reload, an unconfirmed
  // submission can be resumed with re-entered details and the same request ID.
  const canResume = Boolean(
    active && exact.status === "ready" && !request && !currentFeedback,
  );

  useEffect(() => {
    if (!target || !gallery.data || targetRef.current !== target) return;
    if (gallery.data.workspaceId !== target.expectedWorkspace) {
      targetRef.current = null;
      saveTarget(null);
      startTransition(() => setTarget(null));
      return;
    }
    const path = draftPath(readback);
    if (
      !canOpenReview ||
      gallery.status !== "ready" ||
      !path ||
      exact.status !== "ready" ||
      document.visibilityState !== "visible"
    )
      return;

    targetRef.current = null;
    saveTarget(null);
    startTransition(() => {
      setTarget(null);
      router.push(path);
    });
  }, [
    canOpenReview,
    exact.status,
    gallery.data,
    gallery.status,
    readback,
    router,
    target,
  ]);

  function track(next: TrackedDraftRequest | null) {
    targetRef.current = next;
    saveTarget(next);
    setTarget(next);
  }

  const connectionReady = (templateId: string, grantId: string) =>
    gallery.status === "ready" &&
    pickupReady(gallery.data, templateId, grantId, gallery.checkedAt);

  async function send(input: DraftRequestInput, resuming = false) {
    if (
      sending.current ||
      gallery.data?.workspaceId !== input.expectedWorkspace ||
      gallery.status !== "ready" ||
      !navigator.onLine
    )
      return;
    if (
      !pickupReady(gallery.data, input.templateId, input.grantId, Date.now())
    ) {
      setFeedback({
        status: "error",
        target: input,
        message: "Waiting for your agent to connect for automatic pickup.",
      });
      return;
    }

    const { expectedWorkspace, templateId, grantId, requestId } = input;
    const prior = targetRef.current;
    const tracked =
      prior?.requestId === requestId
        ? prior
        : { expectedWorkspace, templateId, grantId, requestId };
    if (prior !== tracked) track(tracked);
    sending.current = true;
    retryInput.current = input;
    setFeedback({ status: "saving", target: tracked });
    const { data, ok, status } = await postWorkspace<{
      request?: DraftRequest;
    }>(requestsPath, input);
    sending.current = false;
    if (targetRef.current !== tracked) return;

    if (status === 401) {
      router.replace(signedOutPath);
      return;
    }

    const confirmed = matchesDraftRequest(data?.request, tracked);
    if (ok && confirmed) {
      retryInput.current = null;
      setFeedback({ status: "confirmed", target: tracked, request: confirmed });
    } else if (
      ok ||
      status === 0 ||
      status === 429 ||
      status >= 500 ||
      (resuming && status === 409)
    ) {
      setFeedback({
        status: "uncertain",
        target: tracked,
        message: status === 409 ? data?.error : undefined,
      });
    } else {
      retryInput.current = null;
      track(null);
      setFeedback({
        status: "error",
        target: tracked,
        message: data?.error ?? "The draft request could not be saved.",
      });
    }
  }

  function start(submission: DraftSubmission) {
    if (!gallery.data) return;
    const continuing =
      active?.templateId === submission.templateId &&
      request?.status !== "failed"
        ? active
        : null;
    if (continuing && (!canResume || continuing.grantId !== submission.grantId))
      return;
    void send(
      {
        ...submission,
        expectedWorkspace: gallery.data.workspaceId,
        requestId: continuing?.requestId ?? crypto.randomUUID(),
        requirePickup: true,
      },
      Boolean(continuing),
    );
  }

  function retry() {
    if (
      retryInput.current &&
      retryInput.current.requestId === active?.requestId &&
      !request
    ) {
      void send(retryInput.current);
    }
  }

  function stopFollowing() {
    if (sending.current) return;
    retryInput.current = null;
    track(null);
  }

  return {
    gallery,
    active,
    request,
    busy: currentFeedback?.status === "saving",
    canResume,
    activeError: currentFeedback?.message,
    connectionReady,
    retryAvailable:
      currentFeedback?.status === "uncertain" &&
      !request &&
      !currentFeedback.message,
    statusInterrupted:
      exact.status === "offline" || exact.status === "unavailable",
    error:
      feedback?.status === "error" &&
      feedback.target.expectedWorkspace === gallery.data?.workspaceId
        ? feedback
        : null,
    retry,
    start,
    stopFollowing,
  };
}

export type DraftGalleryController = ReturnType<
  typeof useWorkspaceAgentDraftGallery
>;
