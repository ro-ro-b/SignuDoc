"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  ExternalLink,
  FlaskConical,
  Globe2,
  KeyRound,
  LogOut,
  Wallet,
} from "lucide-react";

import { Brand } from "@/components/layout/brand";
import { ProductBrand } from "@/components/products/product-brand";
import { WorkspaceAppSwitcher } from "@/components/products/workspace-app-switcher";
import type { ProductDestination } from "@/components/products/product-content";
import { ProductAccessContext } from "@/components/products/workspace-product-home";
import { productWorkspaceNav } from "@/components/products/workspace-product-nav";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  postWorkspace,
  WorkspaceRoleProvider,
} from "@/components/workspace/workspace-ui";
import type { WorkspaceIdentity } from "@/lib/dual-workspace/console";
import type { SignuDocApp } from "@/lib/signudoc-app";
import { cn } from "@/lib/cn";

import styles from "./workspace-console-shell.module.css";

const MAIN_NAV = [
  { href: "/workspace", label: "Dashboard" },
  { href: "/workspace/agreements", label: "Prepare & send" },
  { href: "/workspace/contracts", label: "Signed agreements" },
];
const ISSUE_DOCUMENT_NAV = {
  href: "/workspace/issue",
  label: "Issue a file",
};

const ownerNavGroups = (agentAccess: boolean) => [
  {
    label: "Workspace",
    items: [
      { href: "/workspace/overview", label: "Overview" },
      { href: "/workspace/team", label: "Team" },
      { href: "/workspace/retention", label: "Retention" },
      { href: "/workspace/funding", label: "Funding" },
      { href: "/workspace/console-access", label: "Dual Console access" },
    ],
  },
  {
    label: "Network records",
    items: [
      { href: "/workspace/activity", label: "Activity" },
      { href: "/workspace/objects", label: "Objects" },
      { href: "/workspace/templates", label: "Templates" },
    ],
  },
  {
    label: "Integrations",
    items: [
      ...(agentAccess
        ? [{ href: "/workspace/agent-access", label: "Agent access" }]
        : []),
      { href: "/workspace/verified-events", label: "Verified events" },
      { href: "/workspace/integrations", label: "API and embedded signing" },
      { href: "/workspace/hubspot", label: "HubSpot deals" },
    ],
  },
];

function isCurrent(pathname: string, href: string): boolean {
  return href === "/workspace"
    ? pathname === "/workspace"
    : pathname === href || pathname.startsWith(`${href}/`);
}

function navItemClass(current: boolean) {
  return cn(
    "inline-flex min-h-11 items-center justify-center gap-1 rounded-[0.625rem] px-1 text-center text-[0.8125rem] leading-tight transition min-[480px]:whitespace-nowrap min-[480px]:px-2.5 min-[480px]:text-sm sm:px-3.5",
    current
      ? "bg-white font-bold text-(--fg) shadow-(--shadow-xs)"
      : "font-semibold text-(--secondary) hover:bg-white/60 hover:text-(--fg)",
  );
}

function initialsOf(name: string): string {
  const letters = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

  return letters || "W";
}

export function WorkspaceConsoleShell({
  children,
  identity,
  product = null,
  receivingDesk,
  documentationHref,
  appDestinations = [],
  showAgentAccess = false,
  showFairfax = false,
  showAgentJobs = false,
  showProviderConsole = false,
  showServiceProviders = false,
  showStatementIssuer = false,
}: {
  children: ReactNode;
  identity: WorkspaceIdentity;
  product?: SignuDocApp | null;
  receivingDesk?: string;
  documentationHref?: string;
  appDestinations?: ProductDestination[];
  showAgentAccess?: boolean;
  showFairfax?: boolean;
  showAgentJobs?: boolean;
  /** A listed provider's workspace: its console for clients. */
  showProviderConsole?: boolean;
  /** Who provides services to this workspace, and what they may do. */
  showServiceProviders?: boolean;
  showStatementIssuer?: boolean;
}) {
  const pathname = usePathname() ?? "/workspace";
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);
  const owner = identity.role === "owner";
  const mainnetPage = isCurrent(pathname, "/workspace/mainnet");
  const mainnetSigning = identity.network.name === "Dual Mainnet";
  const sandboxProduct = Boolean(product) && !mainnetSigning;
  const EnvironmentIcon = mainnetSigning ? Globe2 : FlaskConical;
  const productAccess = product
    ? {
        workspaceId: identity.workspace.id,
        receivingDesk,
        documentationHref,
        owner,
        mainnet: mainnetSigning,
        statementIssuer: showStatementIssuer,
        agentAccess: showAgentAccess,
        privateJobs: showAgentJobs,
        providerConsole: showProviderConsole,
        serviceProviders: showServiceProviders,
        fairfax: showFairfax,
      }
    : null;
  const productNav =
    product && productAccess
      ? productWorkspaceNav(product, productAccess)
      : null;
  const legacyIssuer = !product && showStatementIssuer;
  const primaryNav =
    productNav?.primary ??
    (legacyIssuer ? [...MAIN_NAV, ISSUE_DOCUMENT_NAV] : MAIN_NAV);
  const moreGroups = productNav?.more ?? [
    {
      label: "Guides",
      items: [
        { href: "/workspace/proof-and-recovery", label: "Proof and recovery" },
        { href: "/workspace/costs", label: "Costs" },
      ],
    },
    {
      label: "Agreement tools",
      items: [
        ...(owner && showAgentJobs
          ? [{ href: "/workspace/agent-jobs", label: "Private jobs" }]
          : []),
        {
          href: "/workspace/agreements/templates",
          label: "Agreement templates",
        },
        { href: "/workspace/negotiations", label: "Negotiations" },
        { href: "/workspace/jobs", label: "Dispatch and invoices" },
        ...(owner
          ? [{ href: "/workspace/intake", label: "Intake forms" }]
          : []),
        ...(owner && !mainnetSigning && showFairfax
          ? [{ href: "/workspace/notarization", label: "Test notarization" }]
          : []),
      ],
    },
    ...(showProviderConsole || showServiceProviders
      ? [
          {
            label: "Managed services",
            items: [
              ...(showProviderConsole
                ? [
                    {
                      href: "/workspace/provider-console",
                      label: "Provider console",
                    },
                  ]
                : []),
              ...(showServiceProviders
                ? [
                    {
                      href: "/workspace/service-providers",
                      label: "Service providers",
                    },
                  ]
                : []),
            ],
          },
        ]
      : []),
    ...(owner ? ownerNavGroups(true) : []),
  ];
  const currentMoreItem = moreGroups
    .flatMap((group) => group.items)
    .find((item) => isCurrent(pathname, item.href));

  async function signOut() {
    if (signingOut) {
      return;
    }

    setSigningOut(true);
    setSignOutFailed(false);
    const { ok } = await postWorkspace("/api/workspace/sign-out");
    if (!ok) {
      setSignOutFailed(true);
      setSigningOut(false);
      return;
    }
    router.replace("/");
    router.refresh();
  }

  return (
    <div className="flex min-h-screen flex-col">
      <a className="skip-to-content" href="#workspace-content">Skip to content</a>
      <header className="sticky top-0 z-30 bg-[rgba(243,244,248,0.9)] backdrop-blur-md">
        <div
          className={cn(
            "page-width",
            sandboxProduct
              ? styles.frame
              : "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2 lg:grid-cols-[minmax(0,1fr)_auto_auto] lg:gap-x-4 lg:py-3",
          )}
        >
          <div
            className={
              sandboxProduct
                ? styles.identity
                : cn(
                    "flex min-w-0 items-center gap-2.5 sm:gap-3",
                    product &&
                      "flex-col items-start gap-y-1 sm:flex-row sm:items-center",
                  )
            }
          >
            {product ? (
              <ProductBrand
                app={product}
                href="/workspace"
                mainnet={mainnetSigning}
              />
            ) : (
              <Brand className="shrink-0" compact href="/workspace" />
            )}
            <div className="min-w-0">
              <span
                className={cn(
                  "block text-[0.9375rem] font-extrabold tracking-[-0.02em] text-(--fg)",
                  sandboxProduct
                    ? "wrap-anywhere max-sm:leading-tight"
                    : "truncate",
                )}
                title={identity.workspace.name}
              >
                {identity.workspace.name}
              </span>
              {currentMoreItem && (
                <span
                  className={cn(
                    "block text-xs font-medium text-(--secondary)",
                    sandboxProduct ? "wrap-anywhere" : "truncate",
                  )}
                  id="workspace-current-section"
                  title={currentMoreItem.label}
                >
                  {dualLabel(currentMoreItem.label)}
                </span>
              )}
            </div>
            {!owner && (
              <span className="pill pill-neutral hidden shrink-0 sm:inline-flex">
                Member
              </span>
            )}
            {!product && (
              <dl
                className={cn(
                  "shrink-0 rounded-lg border px-2.5 py-1 leading-tight",
                  mainnetSigning
                    ? "border-(--accent-ink)/25 bg-(--accent-soft) text-(--accent-ink)"
                    : "border-(--warning)/30 bg-(--warning-soft) text-(--warning)",
                )}
              >
                <dt className="text-[0.6875rem] font-medium">
                  {showStatementIssuer
                    ? "Workspace environment"
                    : "Signing environment"}
                </dt>
                <dd className="flex items-center gap-1.5 text-sm font-extrabold">
                  <EnvironmentIcon aria-hidden="true" className="size-3.5" />
                  {mainnetSigning ? "Mainnet" : "Sandbox"}
                </dd>
              </dl>
            )}
          </div>

          <nav
            aria-label="Workspace"
            className={
              sandboxProduct
                ? styles.navigation
                : cn(
                    "col-span-2 row-start-2 grid min-w-0 items-center gap-0.5 min-[480px]:flex min-[480px]:gap-1 lg:col-span-1 lg:col-start-2 lg:row-start-1",
                    product
                      ? "flex flex-wrap"
                      : legacyIssuer
                        ? "grid-cols-6 min-[400px]:grid-cols-[auto_repeat(3,minmax(0,1fr))_auto]"
                        : "grid-cols-[auto_minmax(0,1fr)_minmax(0,1fr)_auto]",
                  )
            }
          >
            {primaryNav.map((item) => {
              const [path] = item.href.split("?", 1);
              const current = !currentMoreItem && isCurrent(pathname, path);
              // A fresh issuance must start a new form even when the address
              // was changed in place to protect the prior request on refresh.
              const NavLink = item.href === "/workspace/issue?new=1" ? "a" : Link;

              return (
                <NavLink
                  aria-current={
                    current
                      ? pathname === path
                        ? "page"
                        : "location"
                      : undefined
                  }
                  className={cn(
                    navItemClass(current),
                    product && "px-2",
                    sandboxProduct && "sm:px-2.5",
                    legacyIssuer && "min-[400px]:col-span-1",
                    legacyIssuer &&
                      (item === ISSUE_DOCUMENT_NAV
                        ? "col-span-3"
                        : "col-span-2"),
                  )}
                  href={item.href}
                  key={item.href}
                >
                  {dualLabel(item.label)}
                </NavLink>
              );
            })}
            {moreGroups.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    aria-describedby={
                      currentMoreItem ? "workspace-current-section" : undefined
                    }
                    className={cn(
                      navItemClass(Boolean(currentMoreItem)),
                      product && "px-2",
                      sandboxProduct && "sm:px-2.5",
                      legacyIssuer && "col-span-3 min-[400px]:col-span-1",
                    )}
                    type="button"
                  >
                    More
                    <ChevronDown aria-hidden="true" className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-64 divide-y divide-border"
                  collisionPadding={8}
                >
                  {moreGroups.map((group) => (
                    <DropdownMenuGroup
                      aria-label={group.label}
                      className="py-1"
                      key={group.label}
                    >
                      <DropdownMenuLabel aria-hidden="true">
                        {dualLabel(group.label)}
                      </DropdownMenuLabel>
                      {group.items.map((item) => {
                        const current = item === currentMoreItem;

                        return (
                          <DropdownMenuItem asChild key={item.href}>
                            <Link
                              aria-current={
                                current
                                  ? sandboxProduct && pathname !== item.href
                                    ? "location"
                                    : "page"
                                  : undefined
                              }
                              className="aria-[current=location]:font-bold aria-[current=page]:font-bold"
                              href={item.href}
                            >
                              {dualLabel(item.label)}
                              {current && (
                                <Check
                                  aria-hidden="true"
                                  className="ml-auto size-4"
                                />
                              )}
                            </Link>
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuGroup>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </nav>

          <div
            className={cn(
              "flex items-center justify-end gap-1",
              sandboxProduct
                ? styles.controls
                : "col-start-2 row-start-1 lg:col-start-3",
            )}
          >
            {appDestinations.length > 0 && (
              <WorkspaceAppSwitcher
                apps={appDestinations}
                compactOnSmallScreens={Boolean(product)}
                showDirectory={mainnetSigning}
              />
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  aria-label={`Account menu for ${identity.account.email}`}
                  className="inline-flex size-11 items-center justify-center rounded-full bg-(--accent-soft) text-[0.8125rem] font-bold text-(--accent-ink) transition hover:ring-4 hover:ring-[rgba(28,29,43,0.06)]"
                  type="button"
                >
                  {initialsOf(identity.workspace.name)}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                <DropdownMenuLabel className="px-3 py-2">
                  <p className="wrap-anywhere text-sm font-bold text-(--fg)">
                    {identity.workspace.name}
                  </p>
                  <p className="mt-0.5 truncate text-xs font-normal text-(--tertiary)">
                    {identity.account.email}
                    {owner ? " · Owner" : " · Member"}
                  </p>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {owner && (
                  <>
                    <DropdownMenuItem asChild>
                      <a
                        href={identity.consoleUrl}
                        rel="noopener noreferrer"
                        target="_blank"
                        title="Opens Dual Console in a new tab"
                      >
                        <ExternalLink aria-hidden="true" className="size-4" />
                        <DualText>Open Dual Console</DualText>
                      </a>
                    </DropdownMenuItem>
                    <DropdownMenuItem asChild>
                      <Link href="/workspace/console-access">
                        <KeyRound aria-hidden="true" className="size-4" />
                        Set up or recover Console password
                      </Link>
                    </DropdownMenuItem>
                  </>
                )}
                <DropdownMenuItem
                  disabled={signingOut}
                  onSelect={(event) => {
                    event.preventDefault();
                    void signOut();
                  }}
                  variant="destructive"
                >
                  <LogOut className="size-4" />
                  {signingOut ? "Signing out…" : "Sign out"}
                </DropdownMenuItem>
                {signOutFailed && (
                  <p className="px-3 py-2 text-sm text-(--danger)" role="alert">
                    We couldn’t sign you out. Try again.
                  </p>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      <aside
        aria-label={
          showStatementIssuer || (product && product !== "agreements")
            ? "Workspace network"
            : "Signing network"
        }
        className={cn(
          "page-width mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-xl border border-(--border) border-s-[3px] bg-(--paper) px-3 py-2.5 sm:px-4 md:grid-cols-[auto_minmax(0,1fr)_auto]",
          mainnetSigning ? "border-s-(--accent-ink)" : "border-s-(--warning)",
        )}
        role="note"
      >
        <span
          className={cn(
            "inline-flex size-9 items-center justify-center rounded-lg",
            mainnetSigning
              ? "bg-(--accent-soft) text-(--accent-ink)"
              : "bg-(--warning-soft) text-(--warning)",
          )}
        >
          <Wallet aria-hidden="true" className="size-[1.125rem]" />
        </span>
        <div className="min-w-0">
          <strong className="block text-sm font-bold text-(--fg)">
            {mainnetSigning
              ? product
                ? "Mainnet network fees"
                : "Live network fees"
              : "Sandbox test funds"}
          </strong>
          <p className="text-sm leading-5 text-(--secondary)">
            {mainnetSigning
              ? "Your organization pays network fees with real funds from its Mainnet balance."
              : mainnetPage
                ? "You’re viewing Mainnet data. Agreements in this workspace use Sandbox test funds."
                : "Test funds have no cash value and cannot be withdrawn or used on Mainnet."}
          </p>
        </div>
        {owner && (!product || product === "agreements") && (
          <Link
            aria-current={
              pathname === "/workspace/mainnet" ? "page" : undefined
            }
            className="btn-quiet col-start-2 justify-self-start md:col-start-3 md:justify-self-end"
            href="/workspace/mainnet"
          >
            View Mainnet records{" "}
            <ArrowRight aria-hidden="true" className="size-4" />
          </Link>
        )}
      </aside>

      <main
        className={cn(
          "flex-1 pb-14 pt-5 sm:pt-7",
          sandboxProduct && styles.content,
        )}
        id="workspace-content"
        tabIndex={-1}
      >
        <div className="page-width">
          <WorkspaceRoleProvider
            role={identity.role}
            mainnet={mainnetSigning}
            statementIssuer={showStatementIssuer}
          >
            <ProductAccessContext.Provider key={productAccess?.workspaceId} value={productAccess}>
              {children}
            </ProductAccessContext.Provider>
          </WorkspaceRoleProvider>
        </div>
      </main>
    </div>
  );
}
