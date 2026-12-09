import type { QuoteVersion } from "./quote-version.ts";

export function quoteVersionName(version: QuoteVersion): string {
  return `${version.quoteId} · ${version.label}`;
}

/** The short title used in a guest's inbox. */
export function quoteInboxTitle(
  title: string,
  version?: QuoteVersion | null,
): string {
  if (!version) return title;
  return [quoteVersionName(version), version.total].filter(Boolean).join(" · ");
}

export function quoteVersionAmounts(
  version: QuoteVersion,
  previousTotalLabel = version.label === "Revision 2" ? "Original" : "Previous",
): string | null {
  if (!version.total) return null;
  if (version.label === "Original") return `Original total ${version.total}`;
  if (!version.label.startsWith("Revision ")) return `Total ${version.total}`;
  if (!version.previousTotal) return `Revised total ${version.total}`;
  return `${previousTotalLabel} total ${version.previousTotal} → Revised total ${version.total}`;
}

export function quoteVersionDetails(version: QuoteVersion, previousTotalLabel?: string): string[] {
  return [
    quoteVersionAmounts(version, previousTotalLabel),
    version.businessRef ? `Agreement reference ${version.businessRef}` : null,
  ].filter((line): line is string => line !== null);
}
