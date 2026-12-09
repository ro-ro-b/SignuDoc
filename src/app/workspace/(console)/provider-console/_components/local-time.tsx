"use client";

import { formatDateTime } from "@/components/workspace/workspace-ui";

/** A time in the reader's own time zone (the server renders it in its own). */
export function LocalTime({ at }: { at: number | null }) {
  return (
    <time
      dateTime={at === null ? undefined : new Date(at).toISOString()}
      suppressHydrationWarning
    >
      {formatDateTime(at)}
    </time>
  );
}
