"use client";

import { useEffect, useState } from "react";
import type {
  ProgressRecord,
  ProgressResult,
} from "@/lib/workspace-progress/types";

type ReadState =
  { status: "loading" | "error" } | { status: "ready"; data: ProgressResult };

export function useProgressRead({
  id,
  kind,
  network,
  source,
  enabled = true,
}: {
  id: string;
  kind: ProgressRecord["kind"];
  network: ProgressResult["network"];
  source: object;
  enabled?: boolean;
}) {
  const [read, setRead] = useState<ReadState>({ status: "loading" });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const path =
      "/api/workspace/progress/" +
      (kind === "job" ? "jobs" : "agreements") +
      "/" +
      encodeURIComponent(id);
    async function load() {
      try {
        const response = await fetch(path, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error("Progress unavailable");
        const data: ProgressResult = await response.json();
        if (
          data.network !== network ||
          data.record?.kind !== kind ||
          data.record.id !== id
        )
          throw new Error("Different item");
        if (!controller.signal.aborted) setRead({ status: "ready", data });
      } catch {
        if (!controller.signal.aborted) setRead({ status: "error" });
      }
    }
    void load();
    return () => controller.abort();
  }, [enabled, id, kind, network, source, revision]);

  function refresh() {
    setRead({ status: "loading" });
    setRevision((n) => n + 1);
  }

  const data =
    read.status === "ready" &&
    read.data.record.id === id &&
    read.data.record.kind === kind &&
    read.data.network === network
      ? read.data
      : null;
  return { data, status: read.status, refresh };
}
