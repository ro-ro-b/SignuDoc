import {
  findReviewedIssuer,
  findWorkspaceIssuer,
  isReviewedIssuer,
  mainnetNetwork,
  sameIssuerWallet,
  type ReviewedIssuer,
} from "../../../public/verify/statement/issuer-directory.mjs";

/** Enrollment is operator-reviewed configuration bound to an exact Dual workspace. */
export function mainnetIssuers(): ReviewedIssuer[] {
  const configured = process.env.SIGNUDOC_MAINNET_ISSUERS;
  if (!configured) return [];
  try {
    const entries: unknown = JSON.parse(configured);
    if (
      !Array.isArray(entries) ||
      entries.some(
        (entry) =>
          entry?.network !== mainnetNetwork || !isReviewedIssuer(entry),
      )
    ) {
      return [];
    }
    // Only these fields can leave the deployment in a public receipt.
    return entries.map((entry: ReviewedIssuer) => {
      const {
        kind,
        status,
        name,
        network,
        organizationId,
        wallet,
        domain,
        validFrom,
        validUntil,
      } = entry;
      return {
        kind,
        status,
        name,
        network,
        organizationId,
        wallet,
        domain,
        validFrom,
        validUntil,
        ...(kind === "organisation" && {
          reviewedAt: entry.reviewedAt,
          register: {
            name: entry.register!.name,
            id: entry.register!.id,
            url: entry.register!.url,
          },
          domainEvidenceUrl: entry.domainEvidenceUrl,
        }),
      };
    });
  } catch {
    return [];
  }
}

export function findMainnetWorkspaceIssuer(
  workspace: { organizationId: string; wallet: string },
  now = Date.now(),
) {
  return findWorkspaceIssuer(
    { ...workspace, network: mainnetNetwork },
    mainnetIssuers(),
    now,
  );
}

/** Historical proofs keep the binding even when the registration expires or is revoked. */
export function findMainnetReceiptIssuer(
  name: string,
  anchor: {
    network?: string;
    organizationId?: string;
    owner: string;
    actor: string;
  },
) {
  if (anchor.network !== mainnetNetwork) return null;
  const entries = mainnetIssuers();
  const issuer = findReviewedIssuer(name, mainnetNetwork, entries);
  return issuer &&
    entries.filter((entry) => entry.organizationId === anchor.organizationId)
      .length === 1 &&
    issuer.organizationId === anchor.organizationId &&
    sameIssuerWallet(anchor.actor, issuer.wallet) &&
    sameIssuerWallet(anchor.owner, issuer.wallet)
    ? issuer
    : null;
}
