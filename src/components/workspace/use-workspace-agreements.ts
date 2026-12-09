"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import { inboxStatusOf } from "@/lib/dual-tenant/inbox-status";
import type { TenantListItem } from "@/lib/dual-tenant/view";

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const STATUS: Record<Exclude<ReturnType<typeof inboxStatusOf>, "attention">, { label: string; tone: Tone }> =
  {
    expired: { label: "Expired", tone: "neutral" },
    awaiting: { label: "Signed, awaiting Dual", tone: "warning" },
    sealed: { label: "Signed", tone: "success" },
    declined: { label: "Declined", tone: "danger" },
    draft: { label: "Draft", tone: "neutral" },
    sent: { label: "Out for signature", tone: "accent" },
    voided: { label: "Voided", tone: "danger" },
  };

export function statusOf(item: TenantListItem, owner: boolean) {
  const status = inboxStatusOf(item);
  if (status === "attention") {
    return item.held === "key"
      ? { label: owner ? "Your action needed" : "Owner action needed", tone: "warning" as const }
      : { label: "Held, needs attention", tone: "danger" as const };
  }
  return STATUS[status];
}

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | {
      smartIdDemo: boolean;
      certificateSigning: boolean;
      items: TenantListItem[];
      refreshing: boolean;
      status: "ready";
    };

export function useWorkspaceAgreements() {
  const router = useRouter();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [reads, setReads] = useState(0);

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/workspace/agreements", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          agreements?: TenantListItem[];
          smartIdDemo?: boolean;
          certificateSigning?: boolean;
          code?: string;
          error?: string;
        } | null;

        if (controller.signal.aborted) return;

        if (response.status === 401) {
          router.replace("/workspace/start?mode=sign-in&ended=1");
          return;
        }

        if (response.status === 409 && payload?.code === "wrong_step") {
          router.replace("/workspace/start");
          return;
        }

        if (!response.ok || !Array.isArray(payload?.agreements)) {
          setState({
            message: payload?.error ?? "Your agreements could not be read.",
            status: "error",
          });
          return;
        }

        setState({
          smartIdDemo: payload.smartIdDemo === true,
          certificateSigning: payload.certificateSigning === true,
          items: payload.agreements,
          refreshing: false,
          status: "ready",
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({
            message: "The connection dropped. Try again.",
            status: "error",
          });
        }
      });

    return () => controller.abort();
  }, [reads, router]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready"
        ? { ...current, refreshing: true }
        : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  return { state, refresh };
}
