import Link from "next/link";
import type { ReactNode } from "react";
import { Building2, FlaskConical, Globe2 } from "lucide-react";

import { cn } from "@/lib/cn";

// The provider console's own header and sections, drawn only after a page
// has checked access for this request.

const SECTIONS = [
  { href: "/workspace/provider-console", id: "overview", label: "Overview" },
  {
    href: "/workspace/provider-console/clients",
    id: "clients",
    label: "Clients",
  },
  {
    href: "/workspace/provider-console/packages",
    id: "packages",
    label: "Service packages",
  },
  {
    href: "/workspace/provider-console/operations",
    id: "operations",
    label: "Operations",
  },
] as const;

export type ConsoleSection = (typeof SECTIONS)[number]["id"];

export function ProviderConsoleFrame({
  actions,
  children,
  current,
  description,
  network,
  providerName,
  role,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  current: ConsoleSection;
  description: string;
  network: "mainnet" | "sandbox";
  providerName: string;
  role: "member" | "owner";
  title: string;
}) {
  const NetworkIcon = network === "mainnet" ? Globe2 : FlaskConical;

  return (
    <div className="space-y-5">
      <section className="panel space-y-5 px-6 py-6 sm:px-8 sm:py-7">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1.5">
            <p className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-[0.08em] text-(--tertiary)">
              <Building2 aria-hidden="true" className="size-3.5" />
              Provider console · {providerName}
              <span
                className={cn(
                  "pill normal-case tracking-normal",
                  network === "mainnet" ? "pill-accent" : "pill-warning",
                )}
              >
                <NetworkIcon aria-hidden="true" className="size-3.5" />
                {network === "mainnet" ? "Mainnet" : "Sandbox"}
              </span>
              {role === "member" && (
                <span className="pill pill-neutral normal-case tracking-normal">
                  Team member
                </span>
              )}
            </p>
            <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
              {title}
            </h1>
            <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
              {description}
            </p>
          </div>
          {actions && (
            <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>
          )}
        </div>
        <nav
          aria-label="Provider console"
          className="-mx-1 flex flex-wrap gap-1"
        >
          {SECTIONS.map((section) => {
            const active = section.id === current;

            return (
              <Link
                aria-current={active ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-10 items-center rounded-[0.625rem] px-3 text-sm transition",
                  active
                    ? "bg-(--accent-soft) font-bold text-(--accent-ink)"
                    : "font-semibold text-(--secondary) hover:bg-(--surface) hover:text-(--fg)",
                )}
                href={section.href}
                key={section.id}
              >
                {section.label}
              </Link>
            );
          })}
        </nav>
      </section>
      {children}
    </div>
  );
}

/** A small titled panel. */
export function Panel({
  actions,
  children,
  description,
  title,
}: {
  actions?: ReactNode;
  children: ReactNode;
  description?: string;
  title: string;
}) {
  return (
    <section className="panel space-y-4 p-6 sm:p-7">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
            {title}
          </h2>
          {description && (
            <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
              {description}
            </p>
          )}
        </div>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A number and what it counts, linking to where it is. */
export function Stat({
  href,
  hint,
  label,
  value,
}: {
  href: string;
  hint?: string;
  label: string;
  value: number;
}) {
  return (
    <Link
      className="well flex flex-col gap-1 p-4 transition hover:bg-(--surface)"
      href={href}
    >
      <span className="text-[1.75rem] font-extrabold leading-none tracking-[-0.03em] text-(--fg)">
        {value}
      </span>
      <span className="text-sm font-bold text-(--fg)">{label}</span>
      {hint && <span className="text-xs text-(--tertiary)">{hint}</span>}
    </Link>
  );
}
