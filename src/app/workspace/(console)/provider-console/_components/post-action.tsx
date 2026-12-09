"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";

/**
 * One button that POSTs one action to a workspace route, asking first when
 * the action cannot be undone, then shows the page again as the server now
 * sees it. The server checks every request for itself.
 */
export function PostActionButton({
  body,
  children,
  confirmText,
  path,
  redirectTo,
  size = "sm",
  variant = "outline",
}: {
  body: Record<string, unknown>;
  children: ReactNode;
  /** Asked with a native confirm dialog before anything is sent. */
  confirmText?: string;
  path: string;
  redirectTo?: string;
  size?: "default" | "sm" | "xs";
  variant?: "default" | "destructive" | "outline" | "secondary" | "ghost";
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    if (busy) return;
    if (confirmText && !window.confirm(confirmText)) return;

    setBusy(true);
    setError(null);

    const answer = await postWorkspace(path, body);

    setBusy(false);

    if (!answer.ok) {
      setError(answer.data?.error ?? "That did not work. Try again.");
      return;
    }

    if (redirectTo) router.push(redirectTo);
    router.refresh();
  }

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        aria-busy={busy}
        disabled={busy}
        onClick={() => void run()}
        size={size}
        type="button"
        variant={variant}
      >
        {children}
      </Button>
      {error && (
        <span className="text-xs text-(--danger)" role="alert">
          {error}
        </span>
      )}
    </span>
  );
}
