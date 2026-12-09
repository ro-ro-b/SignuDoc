import { Check, Link2 } from "lucide-react";
import { type Ref, useState } from "react";

import { Button } from "@/components/ui/button";

import { documentVerificationPath } from "./document-input";

export function VerificationLinkButton({
  reference,
  mainnet = false,
  size,
  compact = false,
  className,
  buttonRef,
}: {
  reference: string;
  mainnet?: boolean;
  size?: "sm";
  compact?: boolean;
  className?: string;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  const [state, setState] = useState<"ready" | "copied" | "manual">("ready");
  const [manualLink, setManualLink] = useState("");
  const copied = state === "copied";

  async function copy() {
    const link = new URL(
      documentVerificationPath(reference, mainnet ? "mainnet" : "sandbox"),
      location.origin,
    ).href;
    try {
      await navigator.clipboard.writeText(link);
      setState("copied");
    } catch {
      setManualLink(link);
      setState("manual");
    }
  }

  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        size={size}
        variant="outline"
        className={className}
        onClick={() => void copy()}
        aria-label={
          compact ? undefined : `Copy verification link for ${reference}`
        }
      >
        {copied ? (
          <Check
            aria-hidden="true"
            className={compact ? "hidden @md:block" : undefined}
          />
        ) : (
          <Link2
            aria-hidden="true"
            className={compact ? "hidden @md:block" : undefined}
          />
        )}
        {copied ? (
          "Link copied"
        ) : compact ? (
          <>
            <span className="@md:hidden">Copy link</span>
            <span className="hidden @md:inline">Copy verification link</span>
          </>
        ) : (
          "Copy verification link"
        )}
        {compact && <span className="sr-only"> for {reference}</span>}
      </Button>
      <span className="sr-only" role="status">
        {copied && "Verification link copied."}
      </span>
      {state === "manual" && (
        <label className="col-span-full block w-full text-xs text-(--secondary)">
          Copy this verification link
          <input
            className="field-input mt-1 w-full"
            onFocus={(event) => event.currentTarget.select()}
            readOnly
            value={manualLink}
          />
        </label>
      )}
    </>
  );
}
