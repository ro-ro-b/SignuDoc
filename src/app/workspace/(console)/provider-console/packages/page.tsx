import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { readProviderConsole } from "@/lib/managed-provider/access";
import { PACKAGE_KIND_LABELS } from "@/lib/managed-provider/protocol";
import { listPackages } from "@/lib/managed-provider/services";

import { Panel, ProviderConsoleFrame } from "../_components/frame";
import { PackageForm } from "../_components/package-form";

export const metadata: Metadata = {
  title: "Service packages · Provider console",
};

export default async function ProviderPackagesPage() {
  const state = await readProviderConsole();

  if (state.state !== "ready") notFound();

  const { access, actor, context } = state;
  const owner = actor.role === "owner";
  const packages = await listPackages(context.database, actor);

  return (
    <ProviderConsoleFrame
      current="packages"
      description="A package is a reusable service: the signing roles and approval it needs, the brand line and title clients see, and when to follow up. Map it to each client’s own template, then prepare drafts for their owners."
      network={access.network}
      providerName={access.provider.displayName}
      role={actor.role}
      title="Service packages"
    >
      <Panel title="Your packages">
        {packages.length === 0 ? (
          <p className="text-sm text-(--secondary)">No packages yet.</p>
        ) : (
          <ul className="grid gap-3 md:grid-cols-2">
            {packages.map((pkg) => (
              <li key={pkg.id}>
                <Link
                  className="well flex h-full flex-col gap-2 p-4 transition hover:bg-(--surface)"
                  href={`/workspace/provider-console/packages/${pkg.id}`}
                  style={
                    pkg.accent
                      ? { borderInlineStart: `4px solid ${pkg.accent}` }
                      : undefined
                  }
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-[0.9375rem] font-bold text-(--fg)">
                      {pkg.name}
                    </span>
                    <span className="pill pill-neutral">
                      {PACKAGE_KIND_LABELS[pkg.kind]}
                    </span>
                    {pkg.archivedAt !== null && (
                      <span className="pill pill-neutral">Archived</span>
                    )}
                  </span>
                  <span className="text-xs text-(--secondary)">
                    {pkg.brandLabel}
                  </span>
                  <span className="text-sm text-(--secondary)">
                    {pkg.signingRoles.map((role) => role.label).join(" → ")}
                    {pkg.approval === "required"
                      ? " · needs the client’s approval"
                      : ""}
                  </span>
                  <span className="text-xs text-(--tertiary)">
                    Mapped for {pkg.mappedClients}{" "}
                    {pkg.mappedClients === 1 ? "client" : "clients"} ·{" "}
                    {pkg.waitingHandoffs} waiting · follow up after{" "}
                    {pkg.reminder.followUpAfterDays}d, expires after{" "}
                    {pkg.reminder.expireAfterDays}d
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      {owner && (
        <Panel
          description="Start from the quote-variation defaults and change what you need."
          title="Create a package"
        >
          <PackageForm providerName={access.provider.displayName} />
        </Panel>
      )}
    </ProviderConsoleFrame>
  );
}
