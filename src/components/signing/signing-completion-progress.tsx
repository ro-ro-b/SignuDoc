"use client";

import { Download, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import type { GuestCompletion } from "@/lib/dual-tenant/guest-completion";
import { Button } from "@/components/ui/button";

const REFRESH_MS = 5_000;

export type SigningCompletionProgressProps = {
  initial: GuestCompletion;
  statusUrl: string;
};

function pending(state: GuestCompletion["state"]) {
  return state === "waiting" || state === "confirming";
}

export function SigningCompletionProgress({
  initial,
  statusUrl,
}: SigningCompletionProgressProps) {
  const [completion, setCompletion] = useState(initial);
  const [failure, setFailure] = useState<"expired" | "retry" | null>(null);

  useEffect(() => {
    if (!pending(initial.state)) return;

    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;

    async function refresh() {
      if (document.hidden) {
        timer = setTimeout(refresh, REFRESH_MS);
        return;
      }

      controller = new AbortController();
      const timeout = setTimeout(() => controller?.abort(), 10_000);
      try {
        const response = await fetch(statusUrl, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (stopped) return;
        if ([401, 403, 404, 410].includes(response.status)) {
          setFailure("expired");
          return;
        }
        if (!response.ok) throw new Error("Could not read completion status");

        const next: GuestCompletion = await response.json();
        if (stopped) return;
        setCompletion(next);
        setFailure(null);
        if (!pending(next.state)) return;
      } catch {
        if (stopped) return;
        setFailure("retry");
      } finally {
        clearTimeout(timeout);
      }

      timer = setTimeout(refresh, REFRESH_MS);
    }

    timer = setTimeout(refresh, REFRESH_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
      controller?.abort();
    };
  }, [initial.state, statusUrl]);

  let title: string;
  let description: string;
  if (failure === "expired") {
    title = "Check your completion email";
    description = "This signing session has ended. Your completion email will have the download links when the agreement is ready.";
  } else if (completion.state === "waiting") {
    title = completion.nextSignerPosition
      ? `Signer ${completion.nextSignerPosition} is next`
      : "Waiting for other signers";
    description = "The sealed copy will be ready after everyone signs and the agreement record is confirmed.";
  } else if (completion.state === "confirming") {
    title = `Confirming the agreement on ${completion.networkName}`;
    description = "Everyone has signed. SignuDoc is finishing the sealed PDF and checking the agreement record.";
  } else if (completion.state === "ready") {
    title = "The signed agreement is ready";
    description = completion.bundleAvailable
      ? "The bundle contains the sealed PDF and its matching holder receipt. Use it to verify the agreement."
      : "The sealed PDF is ready. Check your completion email for your copy.";
  } else {
    title = "The agreement is closed";
    description = "Contact the sender if you need more information.";
  }

  return (
    <div className="mx-auto mt-6 max-w-[480px] rounded-xl border border-(--border) bg-(--surface) p-4 text-left sm:p-5">
      <div aria-live="polite" aria-atomic="true">
        <h2 className="break-words text-base font-bold text-(--fg)">{title}</h2>
        <p className="mt-2 text-sm leading-6 text-(--secondary)">{description}</p>
        {failure === "retry" ? (
          <p className="mt-2 text-sm text-(--secondary)">Status is temporarily unavailable. This page will try again.</p>
        ) : null}
      </div>
      {completion.state === "ready" && failure !== "expired" ? (
        <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
          {completion.bundleAvailable ? (
            <Button asChild className="min-h-11 h-auto whitespace-normal text-center">
              <a href={`${statusUrl}?file=verification-bundle`} download>
                <Download aria-hidden="true" /> Download verification bundle
              </a>
            </Button>
          ) : null}
          {completion.verificationPath ? (
            <Button asChild variant="outline" className="min-h-11 h-auto whitespace-normal text-center">
              <a href={completion.verificationPath} rel="noreferrer">
                <ShieldCheck aria-hidden="true" /> Verify signed agreement
              </a>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
