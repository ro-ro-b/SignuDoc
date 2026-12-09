
import Link from "next/link";
import type { LucideIcon } from "lucide-react";
import {
  Copy,
  FileSignature,
  Link2,
  MailCheck,
  Plus,
  ShieldCheck,
  Users,
} from "lucide-react";

import { Brand } from "@/components/layout/brand";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { buttonVariants } from "@/components/ui/button";
import { SandboxChip } from "@/components/workspace/workspace-ui";
import { cn } from "@/lib/cn";

// The front door of an installed pilot. Two ways in, side by side and of
// equal weight: create a workspace for a new team, or join the one a
// teammate invited you to. Signing back in is for people who already have
// one. The install's own operator still signs in where they always did,
// and signers still need nothing but the link they were sent.

type Choice = { body: string; href: string; icon: LucideIcon; title: string };

const CHOICES: readonly Choice[] = [
  {
    body: "For a new team. Name your workspace, verify your email, and you're in, ready to send your first agreement.",
    href: "/workspace/start?mode=create",
    icon: Plus,
    title: "Create a workspace",
  },
  {
    body: "Invited by a teammate? Paste the link from your invitation email and press Join to land in their workspace.",
    href: "/workspace/start?mode=join",
    icon: Link2,
    title: "Join a workspace",
  },
];

type Feature = { body: string; icon: LucideIcon; title: string };

const FEATURES: readonly Feature[] = [
  {
    body: "Upload a PDF, place the fields, and send it to up to ten people to sign in order or all at once.",
    icon: FileSignature,
    title: "Send for signature",
  },
  {
    body: "Signers open the link in their email and confirm it with a one-time code. They never need an account.",
    icon: MailCheck,
    title: "Sign in a browser",
  },
  {
    body: "Save an agreement with its roles and fields, and start the next one from it in a minute.",
    icon: Copy,
    title: "Templates you reuse",
  },
  {
    body: "Invite teammates by email so they can track agreements and download signed copies.",
    icon: Users,
    title: "One workspace for the team",
  },
  {
    body: "Each finished agreement is sealed, comes with its certificate, and can be checked on a public verification page.",
    icon: ShieldCheck,
    title: "Verify the sealed PDF",
  },
];

export function WorkspaceLanding({
  resumeStep,
}: {
  /** Set when this browser is part-way through creating a workspace. */
  resumeStep: string | null;
}) {
  return (
    <div className="flex min-h-screen flex-col text-(--fg)">
      <header className="sticky top-0 z-30 bg-[rgba(243,244,248,0.86)] backdrop-blur-md">
        <div className="page-width flex items-center justify-between gap-3 py-3 sm:py-4">
          <Brand href="/" />
          <nav
            aria-label="Public navigation"
            className="flex items-center gap-1 sm:gap-2"
          >
            <Link
              className={cn(
                buttonVariants({ size: "sm", variant: "ghost" }),
                "px-3 sm:px-4",
              )}
              href="/workspace/start?mode=sign-in"
            >
              Sign in
            </Link>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <section className="page-width pb-14 pt-10 sm:pt-14 lg:pb-20 lg:pt-20">
          <div className="max-w-[44rem]" data-animate="enter">
            <h1 className="text-[clamp(2.25rem,5vw,3.5rem)] font-extrabold leading-[1.05] tracking-[-0.045em] text-(--fg)">
              Get agreements signed, together.
            </h1>
            <p className="mt-5 text-[1.0625rem] leading-relaxed text-(--secondary) sm:text-lg">
              A SignuDoc workspace is where your team prepares agreements,
              sends them to the people who sign, and keeps the signed copies.
              Start one for your team, or join the one you were invited to.
            </p>
          </div>

          <Link
            href="/quote"
            className={cn(buttonVariants({ size: "lg" }), "mt-6 inline-flex gap-2")}
          >
            <FileSignature aria-hidden="true" className="size-4" />
            Try a sample quote
          </Link>

          {resumeStep ? (
            <p className="notice notice-accent mt-6 max-w-[44rem]" role="status">
              You started setting up a workspace in this browser.{" "}
              <Link
                className="underline underline-offset-4"
                href="/workspace/start"
              >
                Pick up where you left off
              </Link>
            </p>
          ) : null}

          <ul
            aria-label="Ways in"
            className="mt-9 grid gap-4 md:grid-cols-2"
            data-animate="enter"
            data-animate-delay="1"
          >
            {CHOICES.map(({ body, href, icon: Icon, title }) => (
              <li className="panel flex flex-col gap-5 p-6 sm:p-8" key={href}>
                <div className="flex items-start gap-4">
                  <span
                    aria-hidden="true"
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-(--accent-soft) text-(--accent)"
                  >
                    <Icon className="size-5" strokeWidth={2} />
                  </span>
                  <div>
                    <h2 className="text-[1.375rem] font-extrabold leading-tight tracking-[-0.025em] text-(--fg)">
                      {title}
                    </h2>
                    <p className="mt-2 text-[0.9375rem] leading-relaxed text-(--secondary)">
                      {body}
                    </p>
                  </div>
                </div>
                <Link
                  className={cn(buttonVariants({ size: "lg" }), "mt-auto w-full")}
                  href={href}
                >
                  {title}
                </Link>
              </li>
            ))}
          </ul>

          <p className="mt-6 text-[0.9375rem] text-(--secondary)">
            Already have a workspace?{" "}
            <Link
              className="font-bold text-(--accent-ink) underline-offset-4 hover:underline"
              href="/workspace/start?mode=sign-in"
            >
              Sign in
            </Link>
          </p>
        </section>

        <section className="py-12 lg:py-16">
          <div className="page-width">
            <div className="max-w-[40rem]">
              <h2 className="text-[clamp(1.75rem,3.6vw,2.5rem)] font-extrabold leading-[1.1] tracking-[-0.035em] text-(--fg)">
                Everything a signing team needs
              </h2>
              <p className="mt-4 text-[1.0625rem] leading-relaxed text-(--secondary)">
                From the first upload to the sealed PDF, in one place your
                teammates can see.
              </p>
            </div>

            <ul className="mt-9 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {FEATURES.map(({ body, icon: Icon, title }) => (
                <li className="panel flex gap-4 p-6" key={title}>
                  <span
                    aria-hidden="true"
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl bg-(--accent-soft) text-(--accent)"
                  >
                    <Icon className="size-5" strokeWidth={2} />
                  </span>
                  <div>
                    <h3 className="text-[1.0625rem] font-extrabold leading-tight tracking-[-0.02em] text-(--fg)">
                      {title}
                    </h3>
                    <p className="mt-1.5 text-[0.9375rem] leading-relaxed text-(--secondary)">
                      {body}
                    </p>
                  </div>
                </li>
              ))}
            </ul>

            <div className="mt-6 flex max-w-[46rem] flex-wrap items-center gap-x-3 gap-y-2 text-sm leading-6 text-(--secondary)">
              <SandboxChip />
              <p className="min-w-0 flex-1">
                Practice with test credits that have no monetary value.
              </p>
            </div>
          </div>
        </section>

        <section className="page-width grid gap-4 pb-14 md:grid-cols-2 lg:pb-20">
          <div className="well p-6 sm:p-7">
            <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
              Sent a document to sign?
            </h2>
            <p className="mt-2 text-[0.9375rem] leading-relaxed text-(--secondary)">
              Open the link in the email you received. Signers never need an
              account or a workspace.
            </p>
          </div>
          <div className="well p-6 sm:p-7">
            <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
              Running this installation?
            </h2>
            <p className="mt-2 text-[0.9375rem] leading-relaxed text-(--secondary)">
              The operator signs in with their existing account.
            </p>
            <Link
              className="mt-4 inline-flex text-sm font-bold text-(--accent-ink) underline-offset-4 hover:underline"
              href="/login"
            >
              Operator sign-in
            </Link>
          </div>
        </section>
      </main>

      <PublicLegalFooter />
    </div>
  );
}
