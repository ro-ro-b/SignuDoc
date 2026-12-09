"use client";

import { StatusPanel } from "@/components/shared/status-panel";

export default function WorkspaceError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <StatusPanel
      description="This page could not be shown. Nothing was changed; try again."
      footer={
        <button
          className="btn-quiet min-h-11 px-5"
          onClick={reset}
          type="button"
        >
          Try again
        </button>
      }
      title="Your workspace could not be loaded."
      tone="error"
    />
  );
}
