import Link from "next/link";
import { Download, ShieldCheck } from "lucide-react";

import { cn } from "@/lib/cn";
import type {
  WorkspaceQuoteHistory,
  WorkspaceQuoteVersion,
} from "@/lib/dual-contracts/quote-history";
import { formatDateTime } from "./workspace-ui";

const STATUS = {
  completed: "Signatures complete",
  declined: "Declined",
  draft: "Draft",
  expired: "Expired",
  sent: "Awaiting signatures",
  voided: "Voided",
} satisfies Record<WorkspaceQuoteVersion["status"], string>;

export function WorkspaceQuoteVersions({
  history,
  viewingId,
  surface,
}: {
  history: WorkspaceQuoteHistory;
  viewingId: string;
  surface: "agreements" | "contracts";
}) {
  const { versions, branched, latestSignedId } = history;
  const byId = new Map(versions.map((version) => [version.id, version]));

  return (
    <section aria-labelledby="quote-versions" className="@container space-y-3">
      <h2
        id="quote-versions"
        className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
      >
        {history.quoteId} {versions.length > 1 ? "versions" : "version"}
      </h2>
      <ul className="grid gap-3 @lg:grid-cols-2">
        {versions.map((version) => {
          const viewing = version.id === viewingId;
          const parent = version.predecessorId
            ? byId.get(version.predecessorId)
            : null;
          const page =
            surface === "contracts" && version.verifyPath
              ? "contracts"
              : "agreements";
          const description = [
            history.quoteId,
            version.label,
            version.businessRef,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <li
              key={version.id}
              className={cn(
                "flex min-w-0 flex-col gap-3 rounded-2xl border p-4",
                viewing
                  ? "border-(--accent) bg-(--accent-softer)"
                  : "border-(--border)",
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <h3 className="min-w-0 break-words text-base font-bold text-(--fg)">
                  {version.label}
                </h3>
                {viewing ? (
                  <span
                    aria-current="page"
                    className="text-xs font-semibold text-(--accent-ink)"
                  >
                    Viewing
                  </span>
                ) : null}
              </div>
              <div className="space-y-1">
                <p className="text-xs font-semibold text-(--secondary)">
                  Quote total
                </p>
                <p className="text-2xl font-extrabold leading-tight tracking-tight text-(--fg)">
                  {version.total ?? "Unavailable"}
                </p>
              </div>
              <div className="grow space-y-1 text-sm text-(--secondary)">
                <p className="font-semibold text-(--fg)">
                  {version.id === latestSignedId
                    ? "Latest signed version"
                    : version.verifyPath
                      ? "Signed"
                      : STATUS[version.status]}
                </p>
                {version.completedAt !== null ? (
                  <p>{formatDateTime(version.completedAt)}</p>
                ) : null}
                {version.businessRef ? (
                  <p className="break-all font-mono text-xs">
                    {version.businessRef}
                  </p>
                ) : null}
                {branched && parent ? (
                  <p className="text-xs">
                    Based on {parent.label}
                    {parent.businessRef ? ` · ${parent.businessRef}` : ""}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {version.signedPdfPath ? (
                  <a
                    className="btn-quiet"
                    href={version.signedPdfPath}
                    aria-label={`Download signed PDF for ${description}`}
                  >
                    <Download aria-hidden="true" className="size-4" />
                    Signed PDF
                  </a>
                ) : null}
                {version.verifyPath ? (
                  <a
                    className="btn-quiet"
                    href={version.verifyPath}
                    aria-label={`Open public verifier for ${description}`}
                  >
                    <ShieldCheck aria-hidden="true" className="size-4" />
                    Open verifier
                  </a>
                ) : null}
                {!viewing ? (
                  <Link
                    className="btn-quiet"
                    href={`/workspace/${page}/${encodeURIComponent(version.id)}`}
                    aria-label={`Open details for ${description}`}
                  >
                    Open details
                  </Link>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
