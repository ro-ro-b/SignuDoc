"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import {
  mainnetIssuance,
  mainnetIssuanceNotice,
  productTitle,
} from "@/components/products/product-content";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  Check,
  ExternalLink,
  FlaskConical,
  Globe2,
  MailCheck,
} from "lucide-react";

import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { FieldShell, ShellButton } from "@/components/shared/form-shell";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import type { WorkspaceView } from "@/lib/dual-workspace/flow";
import { consolePasswordProblem } from "@/lib/dual-workspace/console-password";
import { cn } from "@/lib/cn";
import type { SignuDocApp } from "@/lib/signudoc-app";

// The way in: create a workspace, join the one a teammate invited you to,
// or sign back in. Every step is decided by the server from its own record
// and Dual's answers, so a refresh or a restart picks up where the person
// was. Dual sends the codes and invitations; this page never sees a Dual
// token, and an invitation link is only ever sent in the body of the Join
// request, never kept or put in an address.

export type StartMode = "create" | "join" | "sign-in";

type Banner = {
  action?: { label: string; run: () => void };
  text: string;
  tone: "danger" | "success" | "warning";
};

type FlowAnswer = { view?: WorkspaceView };

const MODES = [
  ["create", "Create"],
  ["join", "Join"],
  ["sign-in", "Sign in"],
] as const;

const RESEND_WAIT_SECONDS = 60;

const SIGNING_GUIDANCE = {
  create: "Name your workspace and verify your email to open Agreements.",
  sandbox: "Agreements are recorded on Dual Sandbox using test credits with no monetary value.",
  recipient: "Sent a document to sign? Use the link in that email. Signers never need an account.",
};

const START_GUIDANCE = {
  issuance: {
    create: "Name your workspace and verify your email. An approved Sandbox issuer can then issue documents and images.",
    sandbox: "Issuance uses Dual Sandbox. Test credits have no monetary value.",
    recipient: "Received a file to verify? Open the verification link from its issuer.",
  },
  agreements: SIGNING_GUIDANCE,
  agents: {
    create: "Name your workspace and verify your email to manage agent access and private jobs.",
    sandbox: "This workspace uses Dual Sandbox. Test credits have no monetary value.",
    recipient: "Invited to a private job? Open the invitation from the requester.",
  },
};

// A code step belongs to signing in, unless it is a new sign-up confirming
// its address with a sign-in code: that one still verifies and creates.
function modeForCode(createsWorkspace: boolean): StartMode {
  return createsWorkspace ? "create" : "sign-in";
}

export function WorkspaceStartShell({
  app = null,
  destination = "/workspace",
  enterprisePath = "/workspace/enterprise",
  initialMode,
  initialView,
  isMainnet = false,
  operatorSignInHref,
  privatePilot = false,
  notice,
}: {
  app?: SignuDocApp | null;
  destination?: string;
  enterprisePath?: string;
  initialMode: StartMode;
  initialView: WorkspaceView;
  isMainnet?: boolean;
  operatorSignInHref?: string;
  privatePilot?: boolean;
  notice: string | null;
}) {
  const router = useRouter();
  const guidance = app ? START_GUIDANCE[app] : SIGNING_GUIDANCE;
  const mainnetIssuanceWorkspace = isMainnet && app === "issuance";
  const networkGuidance = !isMainnet
    ? guidance.sandbox
    : mainnetIssuanceWorkspace
      ? `${mainnetIssuanceNotice} Fees use real funds from your organization’s Mainnet balance.`
      : "Network fees use real funds from your organization’s Mainnet balance.";
  const [view, setView] = useState<WorkspaceView>(initialView);
  const [mode, setMode] = useState<StartMode>(() => {
    switch (initialView.step) {
      case "start":
        return initialMode;
      case "sign-in-code":
        return modeForCode(initialView.createsWorkspace);
      case "choose":
      case "connect-organization":
        return "sign-in";
      default:
        // Part-way through creating: joining has no steps of its own here.
        return initialMode === "join" ? "create" : initialMode;
    }
  });
  const [invitationLink, setInvitationLink] = useState("");
  const [banner, setBanner] = useState<Banner | null>(
    notice ? { text: notice, tone: "warning" } : null,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [email, setEmail] = useState(
    "email" in initialView ? initialView.email : "",
  );
  const [organizationName, setOrganizationName] = useState(
    initialView.step === "create" ? (initialView.organizationName ?? "") : "",
  );
  const [consent, setConsent] = useState(false);
  const consoleOptions = useRef<HTMLDetailsElement>(null);
  const [consolePassword, setConsolePassword] = useState("");
  const [code, setCode] = useState("");
  const [resendAt, setResendAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);
  const stepKey = `${mode}:${view.step}`;

  // Each new step takes the focus, so a screen reader hears where it is.
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }

    headingRef.current?.focus();
  }, [stepKey]);

  useEffect(() => {
    if (view.step === "enterprise") router.replace(enterprisePath);
    if (view.step === "active") {
      // Load the console with the active workspace session from the server.
      window.location.replace(destination);
    }
  }, [router, view.step, destination, enterprisePath]);

  useEffect(() => {
    if (resendAt === null) {
      return;
    }

    const timer = window.setInterval(() => setNow(Date.now()), 1000);

    return () => window.clearInterval(timer);
  }, [resendAt]);

  const resendWait =
    resendAt === null ? 0 : Math.max(0, Math.ceil((resendAt - now) / 1000));

  function moveTo(next: WorkspaceView) {
    setView(next);
    setFieldErrors({});
    setCode("");
    setConsolePassword("");

    if (next.step === "sign-in-code") {
      setMode(modeForCode(next.createsWorkspace));
    }

    if (next.step === "choose" || next.step === "connect-organization") {
      setMode("sign-in");
    }

    if ("email" in next) {
      setEmail(next.email);
    }

    if (next.step === "create" && next.organizationName) {
      setOrganizationName(next.organizationName);
    }
  }

  async function send(
    action: string,
    path: string,
    body: Record<string, unknown>,
  ): Promise<FlowAnswer | null> {
    setBusy(action);
    setBanner(null);
    setFieldErrors({});

    const answer = await postWorkspace<FlowAnswer>(path, body);

    setBusy(null);

    if (answer.ok && answer.data) {
      if (answer.data.view) {
        moveTo(answer.data.view);
      }

      return answer.data;
    }

    const data = answer.data;
    const errorCode = data?.code ?? "";
    const text = data?.error ?? "Something went wrong. Try again.";
    const detailErrors = data?.detail?.fieldErrors;

    if (detailErrors && typeof detailErrors === "object") {
      setFieldErrors(detailErrors as Record<string, string>);
    }

    if (errorCode === "account_exists") {
      setBanner({
        action: {
          label: "Email me a sign-in code",
          run: () => {
            setMode("sign-in");
            void send("code", "/api/workspace/sign-in/code", { email });
          },
        },
        text,
        tone: "warning",
      });
      return null;
    }

    if (errorCode === "already_active") {
      window.location.replace(destination);
      return null;
    }

    // An invitation link that cannot be used (again): signing in finds a
    // workspace already joined.
    if (errorCode === "invite_unusable") {
      setInvitationLink("");
      setBanner({
        action: {
          label: "Sign in with your email",
          run: () => switchMode("sign-in"),
        },
        text,
        tone: "warning",
      });
      return null;
    }

    if (
      errorCode === "session_required" ||
      errorCode === "session_ended" ||
      errorCode === "wrong_step" ||
      (path === "/api/workspace/sign-in/connect" && (errorCode === "forbidden" || errorCode === "readback_mismatch"))
    ) {
      // Whatever the server holds now is where this browser is.
      const state = await fetch("/api/workspace/state", { cache: "no-store" })
        .then((response) => response.json() as Promise<FlowAnswer>)
        .catch(() => null);

      moveTo(state?.view ?? { step: "start" });

      if (
        action === "code-submit" &&
        view.step === "sign-in-code" &&
        (!state?.view || state.view.step === "start")
      ) {
        setMode("sign-in");
        setBanner({
          action: {
            label: "Send a new sign-in code",
            run: () =>
              void send("code", "/api/workspace/sign-in/code", { email }),
          },
          text: "Your sign-in session ended. Request a new code to continue.",
          tone: "warning",
        });
        return null;
      }
    }

    const retry =
      data?.retryAfterSeconds && answer.status === 429
        ? ` You can try again in about ${String(data.retryAfterSeconds)} seconds.`
        : "";

    setBanner({
      text: `${text}${retry}`,
      tone: errorCode === "dual_uncertain" ? "warning" : "danger",
    });

    return null;
  }

  function switchMode(next: StartMode) {
    setConsolePassword("");
    setMode(next);
    setBanner(null);
    setFieldErrors({});
  }

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const errors: Record<string, string> = {};

    if (organizationName.trim().length < 2) {
      errors.organizationName = "Enter a workspace name.";
    }

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      errors.email = "Enter a valid email address.";
    }

    if (!consent) {
      errors.consent = "Confirm that you want to create this workspace.";
    }
    if (consolePassword) {
      const problem = consolePasswordProblem(consolePassword);
      if (problem) {
        errors.consolePassword = problem;
        if (consoleOptions.current) consoleOptions.current.open = true;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    await send("signup", "/api/workspace/signup", {
      ...(consolePassword ? { consolePassword } : {}),
      consent: true,
      email: email.trim(),
      organizationName,
    });
    setConsolePassword("");
  }

  async function submitJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const link = invitationLink.trim();

    if (!link || link.length > 2048) {
      setFieldErrors({
        link: "Paste the full link from your invitation email.",
      });
      return;
    }

    const answer = await send("join", "/api/workspace/join", {
      confirm: true,
      link,
    });

    if (answer) {
      setInvitationLink("");
    }
  }

  async function submitSignInEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) {
      setFieldErrors({ email: "Enter a valid email address." });
      return;
    }

    const answer = await send("code", "/api/workspace/sign-in/code", {
      email: email.trim(),
    });

    if (answer) {
      setResendAt(Date.now() + RESEND_WAIT_SECONDS * 1000);
    }
  }

  async function submitCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!/^[A-Za-z0-9\s-]{4,16}$/.test(code.trim())) {
      setFieldErrors({ code: "Enter the code from your email." });
      return;
    }

    if (view.step === "verify") {
      await send("code-submit", "/api/workspace/verify", {
        code: code.trim(),
        // A new sign-up agreed to creation: this click verifies and creates.
        createWorkspace: view.createsWorkspace,
      });
    } else {
      await send("code-submit", "/api/workspace/sign-in", {
        code: code.trim(),
        createWorkspace: view.step === "sign-in-code" && view.createsWorkspace,
      });
    }
  }

  async function resend() {
    const answer =
      view.step === "verify"
        ? await send("resend", "/api/workspace/verify/resend", {})
        : await send("resend", "/api/workspace/sign-in/code", { email });

    if (answer) {
      setResendAt(Date.now() + RESEND_WAIT_SECONDS * 1000);
      setNow(Date.now());
      setBanner({ text: "A new code is on its way.", tone: "success" });
    }
  }

  // Signing in with a one-time code also confirms the address, so a code
  // sent that way finishes the same step if the first email never shows.
  async function confirmWithSignInCode() {
    const target = email;

    const answer = await send("code", "/api/workspace/sign-in/code", {
      email: target,
    });

    if (answer) {
      setResendAt(Date.now() + RESEND_WAIT_SECONDS * 1000);
      setNow(Date.now());
    }
  }

  async function restart() {
    await send("restart", "/api/workspace/restart", {});
    setConsent(false);
    setResendAt(null);
  }

  async function submitOrganization(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (organizationName.trim().length < 2) {
      setFieldErrors({ organizationName: "Enter a workspace name." });
      return;
    }

    await send("organization", "/api/workspace/organization", {
      action: "create",
      confirm: true,
      organizationName,
    });
  }

  const inFlow = view.step !== "start";
  const locked = busy !== null;

  let content: ReactNode;

  if (view.step === "start" && mode === "create") {
    content = (
      <form className="space-y-5" noValidate onSubmit={submitCreate}>
        <StepHeading
          lede={
            mainnetIssuanceWorkspace
              ? "Name your workspace and verify your email to create it."
              : guidance.create
          }
          refObject={headingRef}
          title="Create a workspace"
        />
        <FieldShell
          autoComplete="organization"
          disabled={locked}
          error={fieldErrors.organizationName}
          helper="Usually your team or company. Teammates you invite see it."
          label="Workspace name"
          maxLength={80}
          name="workspace-organization"
          onChange={(event) => setOrganizationName(event.target.value)}
          placeholder="Acme Studio"
          readOnly={locked}
          value={organizationName}
        />
        <FieldShell
          autoComplete="email"
          disabled={locked}
          error={fieldErrors.email}
          helper="We'll email a code here to verify it. It's also how you sign in later."
          label="Work email"
          maxLength={320}
          name="workspace-email"
          onChange={(event) => setEmail(event.target.value)}
          placeholder="jane@acmestudio.com"
          readOnly={locked}
          type="email"
          value={email}
        />
        <details className="text-sm" ref={consoleOptions}>
          <summary className="cursor-pointer font-semibold text-(--secondary)">
            Dual Console password (optional)
          </summary>
          <div className="mt-3">
            <FieldShell
              autoComplete="new-password"
              disabled={locked}
              error={fieldErrors.consolePassword}
              helper="Leave blank to skip. This password is for console.dual.network. SignuDoc uses email codes."
              label="Dual Console password"
              maxLength={72}
              minLength={8}
              name="workspace-console-password"
              onChange={(event) => setConsolePassword(event.target.value)}
              passwordRules="minlength: 8; maxlength: 72;"
              readOnly={locked}
              type="password"
              value={consolePassword}
            />
          </div>
        </details>
        <ConsentField
          checked={consent}
          disabled={locked}
          error={fieldErrors.consent}
          onChange={setConsent}
        />
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "signup"}
          type="submit"
        >
          {busy === "signup" ? "Sending your code…" : "Email me a code"}
        </ShellButton>
      </form>
    );
  } else if (view.step === "start" && mode === "join") {
    content = (
      <form className="space-y-5" noValidate onSubmit={submitJoin}>
        <StepHeading
          lede="Copy the link from your invitation email to open your team’s workspace."
          refObject={headingRef}
          title="Join a workspace"
        />
        <LinkField
          disabled={locked}
          error={fieldErrors.link}
          onChange={setInvitationLink}
          value={invitationLink}
        />
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "join"}
          type="submit"
        >
          {busy === "join" ? "Joining…" : "Join workspace"}
        </ShellButton>
        {busy === "join" ? (
          <p
            aria-live="polite"
            className="text-sm leading-6 text-(--secondary)"
          >
            Accepting your invitation once and checking your place in the
            workspace. This takes a few seconds.
          </p>
        ) : null}
        <p className="border-t border-(--border) pt-4 text-sm leading-6 text-(--secondary)">
          Already joined?{" "}
          <button
            className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
            disabled={locked}
            onClick={() => switchMode("sign-in")}
            type="button"
          >
            Sign in with your email
          </button>
          . If your invitation has expired, ask the workspace owner for help.
        </p>
      </form>
    );
  } else if (view.step === "start") {
    content = (
      <form className="space-y-5" noValidate onSubmit={submitSignInEmail}>
        <StepHeading
          lede={privatePilot
            ? "Enter the email you use for your workspace. We’ll send you a one-time code, then show the workspaces you can open."
            : "We'll email you a one-time code. No password to remember. This opens the workspace you created or joined."}
          refObject={headingRef}
          title="Sign in to your workspace"
        />
        <FieldShell
          autoComplete="email"
          disabled={locked}
          error={fieldErrors.email}
          label="Email"
          maxLength={320}
          name="workspace-sign-in-email"
          onChange={(event) => setEmail(event.target.value)}
          placeholder="jane@acmestudio.com"
          readOnly={locked}
          type="email"
          value={email}
        />
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "code"}
          type="submit"
        >
          {busy === "code" ? "Sending your code…" : "Email me a code"}
        </ShellButton>
      </form>
    );
  } else if (view.step === "verify" || view.step === "sign-in-code") {
    const verifying = view.step === "verify";
    const creates = view.createsWorkspace;

    content = (
      <form className="space-y-5" noValidate onSubmit={submitCode}>
        <StepHeading
          lede={
            creates && view.organizationName
              ? `We sent a ${verifying ? "code" : "sign-in code"} to the address below. Enter it to verify your email, and your workspace ${view.organizationName} is created in the same step.`
              : verifying
                ? "We sent a code to the address below. It proves the email is yours before your workspace is created."
                : "If this email has an account, a sign-in code is on its way. Enter the case-sensitive one-time password from your latest sign-in email. It works once and expires soon."
          }
          refObject={headingRef}
          title="Check your email"
        />
        <p className="flex items-center gap-2.5 rounded-2xl bg-(--surface) px-4 py-3 text-sm text-(--fg)">
          <MailCheck
            aria-hidden="true"
            className="size-4 shrink-0 text-(--accent)"
          />
          <span className="min-w-0 truncate font-semibold">{view.email}</span>
        </p>
        <CodeField
          disabled={locked}
          error={fieldErrors.code}
          onChange={setCode}
          value={code}
        />
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "code-submit"}
          type="submit"
        >
          {busy === "code-submit"
            ? creates
              ? "Verifying and creating…"
              : "Verifying your code…"
            : creates
              ? "Verify and create workspace"
              : verifying
                ? "Confirm email"
                : "Sign in"}
        </ShellButton>
        {busy === "code-submit" && creates ? (
          <p
            aria-live="polite"
            className="text-sm leading-6 text-(--secondary)"
          >
            Checking your code and creating your workspace once. This takes a
            few seconds.
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 text-sm">
          <button
            className="font-bold text-(--accent-ink) underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:text-(--tertiary) disabled:no-underline"
            disabled={locked || resendWait > 0}
            onClick={() => void resend()}
            type="button"
          >
            {resendWait > 0
              ? `Send a new code in ${String(resendWait)}s`
              : "Send a new code"}
          </button>
          <button
            className="font-semibold text-(--secondary) underline-offset-4 hover:text-(--fg) hover:underline"
            disabled={locked}
            onClick={() => void restart()}
            type="button"
          >
            Use a different email
          </button>
        </div>
        {verifying ? (
          <p className="border-t border-(--border) pt-4 text-sm leading-6 text-(--secondary)">
            No code in the email?{" "}
            <button
              className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
              disabled={locked}
              onClick={() => void confirmWithSignInCode()}
              type="button"
            >
              Confirm with a sign-in code instead
            </button>
          </p>
        ) : null}
      </form>
    );
  } else if (view.step === "choose") {
    content = (
      <div className="space-y-5">
        <StepHeading
          lede="You belong to more than one workspace here. Choose the one to open; you can sign out and pick another later."
          refObject={headingRef}
          title="Choose a workspace"
        />
        <ul className="space-y-2.5">
          {view.choices.map((choice, index) => (
            <li key={`${String(index)}:${choice.organizationId}`}>
              <ShellButton
                className="w-full"
                disabled={locked}
                loading={busy === `choose-${String(index)}`}
                onClick={() =>
                  void send(
                    `choose-${String(index)}`,
                    "/api/workspace/sign-in/choose",
                    { choice: choice.position ?? index },
                  )
                }
                variant="secondary"
              >
                <span className="flex min-w-0 flex-col items-start gap-0.5 text-left">
                  <span className="truncate">{choice.name}</span>
                  <span className="font-mono text-[0.6875rem] font-medium text-(--tertiary)">
                    {choice.organizationId}
                  </span>
                </span>
              </ShellButton>
            </li>
          ))}
        </ul>
        <SecondaryActions locked={locked} onRestart={restart} />
      </div>
    );
  } else if (view.step === "create") {
    content = (
      <form className="space-y-5" noValidate onSubmit={submitOrganization}>
        <StepHeading
          lede="Your email is verified. Your workspace is only created when you press the button."
          refObject={headingRef}
          title="Create your workspace"
        />
        {view.problem ? (
          <p className="notice notice-warning" role="status">
            {view.problem}
          </p>
        ) : null}
        <FieldShell
          autoComplete="organization"
          disabled={locked}
          error={fieldErrors.organizationName}
          label="Workspace name"
          maxLength={80}
          name="workspace-create-organization"
          onChange={(event) => setOrganizationName(event.target.value)}
          placeholder="Acme Studio"
          readOnly={locked}
          value={organizationName}
        />
        <dl className="divide-y divide-(--border) rounded-2xl bg-(--surface) px-4 text-sm">
          <SummaryRow label="Owner">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Check
                aria-hidden="true"
                className="size-4 shrink-0 text-(--success)"
              />
              <span className="truncate">{view.email}</span>
            </span>
          </SummaryRow>
          <SummaryRow label="Runs on">
            <span className="inline-flex items-center gap-2">
              <DualText>{isMainnet ? "Dual Mainnet" : "Dual Sandbox"}</DualText>
            </span>
          </SummaryRow>
        </dl>
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "organization"}
          type="submit"
        >
          {busy === "organization" ? "Creating and checking…" : "Create workspace"}
        </ShellButton>
        {busy === "organization" ? (
          <p
            aria-live="polite"
            className="text-sm leading-6 text-(--secondary)"
          >
            Creating and checking your workspace. This takes a few seconds.
          </p>
        ) : null}
        <p className="text-sm leading-6 text-(--secondary)">
          Invited to a teammate&apos;s workspace instead?{" "}
          <button
            className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
            disabled={locked}
            onClick={() => void restart().then(() => switchMode("join"))}
            type="button"
          >
            Join with your invitation link
          </button>
        </p>
        <SecondaryActions locked={locked} onRestart={restart} />
      </form>
    );
  } else if (view.step === "checking") {
    content = (
      <div className="space-y-5">
        <StepHeading
          lede={`We’re checking whether ${view.organizationName} was created. We’ll check the result before trying again to avoid creating a duplicate.`}
          refObject={headingRef}
          title="Checking your workspace"
        />
        {view.problem ? (
          <p className="notice notice-warning" role="status">
            {view.problem}
          </p>
        ) : null}
        <ShellButton
          className="w-full"
          disabled={locked}
          loading={busy === "check"}
          onClick={() =>
            void send("check", "/api/workspace/organization", {
              action: "check",
            })
          }
        >
          {busy === "check" ? "Checking…" : "Check again"}
        </ShellButton>
        <SecondaryActions locked={locked} onRestart={restart} />
      </div>
    );
  } else if (view.step === "connect-organization") {
    const canConnect = view.organizations.some((org) => org.connection === "available");
    const only = view.organizations.length === 1 ? view.organizations[0] : undefined;
    const needsList = canConnect || view.organizations.length > 1;
    let title = "No workspace available";
    let lede = "Sign in with the email you use for your workspace.";
    if (canConnect) {
      title = "Connect your organization";
      lede = app && app !== "agreements"
        ? `Choose the organization you want to use in ${productTitle(app)}.`
        : "Choose the organization you want to use for SignuDoc agreements.";
    } else if (only?.connection === "not-invited") {
      title = "Workspace access required";
      lede = `${only.name} doesn’t have access here. Use the email for a workspace you can open.`;
    } else if (only) {
      lede = `SignuDoc can’t connect ${only.name} to this workspace. Check that you’re signed in with the organization’s owner account.`;
    } else if (privatePilot) {
      lede = "This account has no workspace it can open. Use the email for a workspace you can access.";
    }
    content = (
      <div className="space-y-5">
        <StepHeading title={title} refObject={headingRef} lede={lede} />
        {needsList && <ul className="space-y-3">
          {view.organizations.map((organization) => (
            <li
              key={organization.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-(--surface) p-4"
            >
              <div className="min-w-0">
                <p className="font-bold text-(--fg)">{organization.name}</p>
                <p className="break-all font-mono text-xs text-(--secondary)">{organization.id}</p>
              </div>
              {organization.connection === "available" ? (
                <Button
                  type="button"
                  aria-label={`Connect ${organization.name}`}
                  disabled={locked}
                  onClick={() =>
                    void send(
                      `connect-${organization.id}`,
                      "/api/workspace/sign-in/connect",
                      { organizationId: organization.id, confirm: true },
                    )
                  }
                >
                  {busy === `connect-${organization.id}` ? "Connecting…" : "Connect organization"}
                </Button>
              ) : (
                <span className="text-sm text-(--secondary)">
                  {organization.connection === "not-invited" ? "Workspace access required" : "Unavailable to connect"}
                </span>
              )}
            </li>
          ))}
        </ul>}
        <ShellButton
          disabled={locked}
          onClick={() => void send("restart", "/api/workspace/sign-out", {})}
          variant={canConnect ? "secondary" : "primary"}
        >
          Use a different email
        </ShellButton>
      </div>
    );
  } else if (view.step === "owned-elsewhere") {
    content = (
      <div className="space-y-5">
        <StepHeading
          lede={
            view.ownedName
              ? `Your Dual account already owns ${view.ownedName}, which wasn't created here. SignuDoc never takes over an organization made elsewhere, and Dual allows one per account.`
              : "Your Dual account already owns an organization that wasn't created here. SignuDoc never takes over an organization made elsewhere, and Dual allows one per account."
          }
          refObject={headingRef}
          title="This account already has an organization"
        />
        <ul className="space-y-2 text-sm leading-6 text-(--secondary)">
          <li><DualText>Manage that organization in Dual Console, where it was made.</DualText></li>
          <li>Or start a SignuDoc workspace with a different email address.</li>
        </ul>
        <div className="flex flex-col gap-3 sm:flex-row">
          <a
            className="inline-flex min-h-12 flex-1 items-center justify-center gap-2 rounded-[0.875rem] border border-(--border-strong) bg-(--paper) px-5 text-[0.9375rem] font-bold text-(--fg) transition hover:border-(--secondary) hover:bg-(--surface)"
            href="https://console.dual.network"
            rel="noopener noreferrer"
            target="_blank"
          ><DualText>
            Open Dual Console
            </DualText><ExternalLink aria-hidden="true" className="size-4" />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
          <ShellButton
            className="flex-1"
            disabled={locked}
            onClick={() => void restart()}
            variant="primary"
          >
            Use a different email
          </ShellButton>
        </div>
        <p className="text-sm leading-6 text-(--secondary)"><DualText>
          Removed that organization in Dual Console?</DualText>{" "}
          <button
            className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
            disabled={locked}
            onClick={() =>
              void send("check", "/api/workspace/organization", {
                action: "check",
              })
            }
            type="button"
          >
            {busy === "check" ? "Checking…" : "Check again"}
          </button>
        </p>
      </div>
    );
  } else {
    content = (
      <div className="space-y-4" aria-live="polite">
        <StepHeading
          lede="Your workspace is ready."
          refObject={headingRef}
          title="Opening your workspace"
        />
        <ShellButton className="w-full" href={destination}>
          Open your workspace
        </ShellButton>
      </div>
    );
  }

  return (
    <div className="grid w-full max-w-[64rem] gap-6 lg:grid-cols-[minmax(0,30rem)_minmax(0,1fr)] lg:items-start lg:gap-10">
      <section className="panel w-full p-6 sm:p-9">
        {!inFlow && (
          <div
            aria-label="Workspace access options"
            className="segmented mb-7 w-full"
            role="group"
          >
            {MODES.filter(([value]) => !privatePilot || value !== "create").map(([value, label]) => (
              <button
                aria-pressed={mode === value}
                className="segmented-item flex-1"
                disabled={locked}
                key={value}
                onClick={() => switchMode(value)}
                type="button"
              >
                {dualLabel(label)}
              </button>
            ))}
          </div>
        )}

        {banner ? (
          <div
            className={cn(
              "notice mb-6 flex flex-col gap-3",
              banner.tone === "danger" && "notice-danger",
              banner.tone === "warning" && "notice-warning",
              banner.tone === "success" && "notice-success",
            )}
            role={banner.tone === "danger" ? "alert" : "status"}
          >
            <p>{dualLabel(banner.text)}</p>
            {banner.action ? (
              <button
                className="w-fit rounded-xl bg-(--paper) px-3.5 py-2 text-sm font-bold text-(--fg) shadow-(--shadow-xs) transition hover:bg-(--surface)"
                disabled={locked}
                onClick={banner.action.run}
                type="button"
              >
                {dualLabel(banner.action.label)}
              </button>
            ) : null}
          </div>
        ) : null}

        {content}
      </section>

      <aside
        aria-label="Workspace network and sign-in help"
        className="space-y-4 lg:pt-2"
      >
        <div className="rounded-2xl border border-(--border) bg-(--surface) p-4 text-sm leading-6 text-(--secondary)">
          <p className="flex items-center gap-2 font-bold">
            {isMainnet ? (
              <Globe2 aria-hidden="true" className="size-4" />
            ) : (
              <FlaskConical aria-hidden="true" className="size-4" />
            )}
            {isMainnet ? "Mainnet workspace" : "Sandbox workspace"}
          </p>
          <p className="mt-1.5">
            {dualLabel(networkGuidance)}
          </p>
        </div>

        <p className="text-sm leading-6 text-(--secondary)">
          {mode === "join"
            ? "Look for an invitation email from Dual, SignuDoc’s sign-in provider."
            : "Look for your code in an email from Dual, SignuDoc’s sign-in provider."}
        </p>
        {mainnetIssuanceWorkspace ? (
          <ul className="space-y-1 text-sm font-semibold text-(--accent-ink)">
            {[mainnetIssuance.publicLink, mainnetIssuance.issuedFileLink].map(
              ({ href, label }) => (
                <li key={href}>
                  <a className="underline underline-offset-4" href={href}>{label}</a>
                </li>
              ),
            )}
          </ul>
        ) : (
          <p className="text-sm leading-6 text-(--secondary)">
            {guidance.recipient}
          </p>
        )}
        {operatorSignInHref && (
          <p className="text-sm leading-6 text-(--secondary)">
            Running this installation?{" "}
            <Link
              className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
              href={operatorSignInHref}
            >
              Operator sign-in
            </Link>
          </p>
        )}
      </aside>
    </div>
  );
}

function StepHeading({
  lede,
  refObject,
  title,
}: {
  lede: string;
  refObject: React.RefObject<HTMLHeadingElement | null>;
  title: string;
}) {
  return (
    <div className="space-y-2">
      <h1
        className="text-[clamp(1.75rem,4.5vw,2.25rem)] font-extrabold leading-[1.1] tracking-[-0.035em] text-(--fg) outline-none"
        ref={refObject}
        tabIndex={-1}
      >
        {dualLabel(title)}
      </h1>
      <p className="text-[0.9375rem] leading-6 text-(--secondary)">{dualLabel(lede)}</p>
    </div>
  );
}

function SummaryRow({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <dt className="shrink-0 font-semibold text-(--secondary)">{dualLabel(label)}</dt>
      <dd className="min-w-0 text-right font-semibold text-(--fg)">
        {children}
      </dd>
    </div>
  );
}

function SecondaryActions({
  locked,
  onRestart,
}: {
  locked: boolean;
  onRestart: () => Promise<void>;
}) {
  return (
    <p className="text-sm text-(--secondary)">
      Not the right account?{" "}
      <button
        className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
        disabled={locked}
        onClick={() => void onRestart()}
        type="button"
      >
        Use a different email
      </button>
    </p>
  );
}

function ConsentField({
  checked,
  disabled,
  error,
  onChange,
}: {
  checked: boolean;
  disabled: boolean;
  error?: string;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-3 rounded-2xl bg-(--surface) p-4">
        <Checkbox
          aria-describedby={error ? `${id}-error` : undefined}
          aria-invalid={error ? true : undefined}
          checked={checked}
          className="mt-0.5"
          disabled={disabled}
          id={id}
          onCheckedChange={(value) => onChange(value === true)}
        />
        <label className="text-sm leading-6 text-(--fg)" htmlFor={id}>
          <span className="block font-semibold">
            Create my workspace after I verify my email.
          </span>
          <span className="block text-(--secondary)"><DualText>
            Dual provides your sign-in and creates the organisation you own.
            Dual&apos;s terms apply.
          </DualText></span>
        </label>
      </div>
      {error ? (
        <p className="text-xs font-semibold text-(--danger)" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function LinkField({
  disabled,
  error,
  onChange,
  value,
}: {
  disabled: boolean;
  error?: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const id = useId();

  return (
    <div className="space-y-2">
      <label
        className="block text-[0.8125rem] font-semibold text-(--secondary)"
        htmlFor={id}
      >
        Invitation link
      </label>
      <textarea
        aria-describedby={`${id}-help${error ? ` ${id}-error` : ""}`}
        aria-invalid={error ? true : undefined}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        className="field-input min-h-24 resize-none break-all font-mono text-[0.8125rem] leading-5"
        disabled={disabled}
        id={id}
        inputMode="url"
        maxLength={2048}
        onChange={(event) => onChange(event.target.value)}
        placeholder="Paste the link from your invitation email"
        rows={3}
        spellCheck={false}
        value={value}
      />
      <p className="text-xs leading-5 text-(--tertiary)" id={`${id}-help`}>
        Your invitation link works once and is valid for seven days.
      </p>
      {error ? (
        <p className="text-xs font-semibold text-(--danger)" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CodeField({
  disabled,
  error,
  onChange,
  value,
}: {
  disabled: boolean;
  error?: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const id = useId();

  return (
    <div className="space-y-2">
      <label
        className="block text-[0.8125rem] font-semibold text-(--secondary)"
        htmlFor={id}
      >
        Email code
      </label>
      <input
        aria-describedby={error ? `${id}-error` : undefined}
        aria-invalid={error ? true : undefined}
        autoCapitalize="none"
        autoComplete="one-time-code"
        autoCorrect="off"
        className="field-input text-center text-2xl font-extrabold tracking-[0.3em] tabular-nums"
        disabled={disabled}
        id={id}
        inputMode="text"
        maxLength={16}
        onChange={(event) => onChange(event.target.value)}
        placeholder="••••••"
        spellCheck={false}
        value={value}
      />
      {error ? (
        <p className="text-xs font-semibold text-(--danger)" id={`${id}-error`}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
