// Which workspaces may run a provider console: only those whose Dual
// organization the operator lists, by id, in SIGNUDOC_MANAGED_PROVIDERS
// (comma or space separated). Unset or empty, no workspace is a provider and
// the console is not there. Owning a workspace is never enough on its own:
// a business admin sees no other tenant without this listing AND a client's
// explicit grant.
//
// Being listed changes nothing for anyone else. A client's own page of
// service providers stays available to that client while it has any grant,
// so access can always be reviewed and revoked.

const ORGANIZATION_ID = /^[0-9a-f]{24}$/;

export function managedProviderOrganizations(
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<string> {
  const listed = env.SIGNUDOC_MANAGED_PROVIDERS ?? "";
  const ids = new Set<string>();

  for (const part of listed.split(/[\s,]+/)) {
    const id = part.trim().toLowerCase();

    if (ORGANIZATION_ID.test(id)) ids.add(id);
  }

  return ids;
}

/** Whether this organization may run a provider console here. */
export function providerConsoleAllowed(
  organizationId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    typeof organizationId === "string" &&
    managedProviderOrganizations(env).has(organizationId)
  );
}

/** Whether any provider is configured on this installation. */
export function managedProvidersConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return managedProviderOrganizations(env).size > 0;
}
