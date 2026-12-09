"use client";

import { DualText } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useState } from "react";
import { ExternalLink, Mail } from "lucide-react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";

export function WorkspaceConsoleAccess({
  email,
  consoleUrl,
  organization,
  organizationId,
}: {
  email: string;
  consoleUrl: string;
  organization: string;
  organizationId: string;
}) {
  const [state, setState] = useState<
    "ready" | "sending" | "requested" | "uncertain"
  >("ready");
  const [error, setError] = useState("");
  const [needsSignIn, setNeedsSignIn] = useState(false);

  async function requestLink() {
    if (state !== "ready" || needsSignIn) return;
    setState("sending");
    setError("");
    const result = await postWorkspace<{ requested: boolean }>(
      "/api/workspace/console-access/setup",
      { confirm: true, expectedEmail: email, organizationId },
    );
    if (result.ok && result.data?.requested === true) {
      setState("requested");
      return;
    }
    if (
      result.status === 0 ||
      result.ok ||
      result.data?.code === "dual_uncertain" ||
      (result.status >= 500 && !result.data?.code)
    ) {
      setState("uncertain");
      return;
    }
    setState("ready");
    setNeedsSignIn(result.status === 401);
    const wait = result.data?.retryAfterSeconds;
    setError(
      result.status === 429 && wait
        ? `Please wait ${String(wait)} seconds before requesting another link.`
        : (result.data?.error ??
            "Could not request a setup link. You can open the password page below."),
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <section className="panel space-y-5 p-6 sm:p-8">
        <div className="space-y-2">
          <h1 className="text-2xl font-extrabold tracking-tight text-(--fg)"><DualText>
            Dual Console access
          </DualText></h1>
          <p className="text-sm leading-6 text-(--secondary)">
            Manage settings, balances and records for{" "}
            <strong className="text-(--fg)">{organization}</strong>. Sign in with
            your workspace email and Console password. You can also use Google
            if it’s linked to your account.</p>
        </div>
        <p className="wrap-anywhere rounded-xl bg-(--surface) px-4 py-3 text-sm font-semibold">
          {email}
        </p>
        <Button asChild>
          <a href={consoleUrl} rel="noopener noreferrer" target="_blank">
            Open Console <ExternalLink aria-hidden="true" />
            <span className="sr-only">in a new tab</span>
          </a>
        </Button>
      </section>
      <section
        aria-labelledby="console-password-heading"
        className="panel space-y-4 p-6 sm:p-8"
      >
        <div className="space-y-2">
          <h2 id="console-password-heading" className="text-lg font-bold">
            Set up or recover your password
          </h2>
          <p className="text-sm leading-6 text-(--secondary)">
            If you joined with an email code or forgot your Console password,
            request a setup link. Follow it to choose a password. You can keep
            signing in to SignuDoc with email codes.
          </p>
        </div>
        {state === "requested" || state === "uncertain" ? (
          <p
            role="status"
            className={
              state === "requested"
                ? "notice notice-success"
                : "notice notice-warning"
            }
          >
            {state === "requested"
              ? "Setup link requested."
              : "We couldn’t confirm the request."}{" "}
            Check your inbox and spam folder for a password email from{" "}
            <DualText>Dual</DualText>.
          </p>
        ) : (
          <Button
            disabled={state === "sending" || needsSignIn}
            onClick={() => void requestLink()}
            type="button"
            variant="outline"
          >
            <Mail aria-hidden="true" />
            {state === "sending" ? "Requesting link…" : "Email me a setup link"}
          </Button>
        )}
        {error && (
          <p className="notice notice-danger" role="alert">
            {error}
          </p>
        )}
        {needsSignIn && (
          <Link className="btn-quiet" href="/workspace/start?mode=sign-in">
            Sign in to SignuDoc
          </Link>
        )}
        <a
          className="flex w-fit items-center gap-1.5 text-sm font-semibold text-(--accent-ink) underline underline-offset-4"
          href="https://console.dual.network/auth/new-password"
          rel="noopener noreferrer"
          target="_blank"
        >
          Open the Console password page
          <ExternalLink aria-hidden="true" className="size-3.5" />
          <span className="sr-only">in a new tab</span>
        </a>
      </section>
    </div>
  );
}
