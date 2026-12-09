import { dualLabel } from "@/components/layout/dual-wordmark";
import Link from "next/link";
import type { MouseEvent, ReactNode } from "react";

import { ChevronLeftIcon } from "@/components/layout/nav-items";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

type CanvasShellProps = {
  backDisabled?: boolean;
  backHref: string;
  backLabel: string;
  children: ReactNode;
  nextDisabled?: boolean;
  nextHref?: string;
  nextLabel?: string;
  nextLoading?: boolean;
  /** Runs instead of following the back link on a plain click. */
  onBack?: () => void;
  onNext?: () => void;
  stepLabel: string;
  title: string;
};

export function CanvasShell({
  backDisabled = false,
  backHref,
  backLabel,
  children,
  nextDisabled = true,
  nextHref,
  nextLabel,
  nextLoading = false,
  onBack,
  onNext,
  stepLabel,
  title,
}: CanvasShellProps) {
  const nextButtonLabel = nextLoading ? "Loading..." : (nextLabel ?? "Next");

  function handleBackClick(event: MouseEvent<HTMLAnchorElement>) {
    if (backDisabled) {
      event.preventDefault();
      return;
    }

    // Opening it in a new tab or window leaves this page as it is.
    if (
      !onBack ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();
    onBack();
  }

  return (
    <div className="min-h-screen bg-(--page)">
      <a className="skip-to-content" href="#main-content">Skip to content</a>
      <header className="sticky top-0 z-20 bg-[rgba(255,255,255,0.92)] shadow-[0_1px_0_rgba(28,29,43,0.06)] backdrop-blur-md">
        <div className="flex min-h-[4.5rem] items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <Link
            aria-disabled={backDisabled || undefined}
            className={cn(
              "btn-quiet min-h-11 px-3.5",
              backDisabled && "pointer-events-none opacity-60",
            )}
            href={backHref}
            onClick={onBack || backDisabled ? handleBackClick : undefined}
          >
            <ChevronLeftIcon aria-hidden="true" className="-ml-1 size-4" />
            {backLabel}
          </Link>
          <div className="min-w-0 text-center">
            <p className="truncate text-base font-extrabold tracking-[-0.02em] text-(--fg) sm:text-lg">
              {title}
            </p>
            <p className="section-eyebrow mt-0.5">{dualLabel(stepLabel)}</p>
          </div>
          {nextHref && !nextDisabled && !nextLoading ? (
            <Button asChild>
              <Link href={nextHref}>{nextButtonLabel}</Link>
            </Button>
          ) : (
            <Button disabled={nextDisabled || nextLoading} onClick={onNext}>
              {nextButtonLabel}
            </Button>
          )}
        </div>
      </header>
      <main id="main-content" tabIndex={-1} className="min-h-[calc(100vh-73px)]">{children}</main>
    </div>
  );
}
