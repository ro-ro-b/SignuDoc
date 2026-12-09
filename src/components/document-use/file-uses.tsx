"use client";

import { useContext, useEffect, useState } from "react";
import { ProductAccessContext } from "@/components/products/workspace-product-home";
import type { DocumentUse } from "@/lib/document-usage/contracts";
import { browserSha256 } from "@/lib/dual-archive/browser-crypto";
import { documentRequest } from "./quote-files";

const labels = {
  quote: "Supplier quote",
  comparison: "Accepted comparison",
  review: "Signed desk review",
} as const;

type FileSource =
  | { sha256: string; issuedReference?: never }
  | { sha256?: never; issuedReference: string };

export function WorkspaceFileUses(source: FileSource) {
  const access = useContext(ProductAccessContext);
  if (!access?.owner || access.mainnet || !access.workspaceId) return null;
  return (
    <FileUses
      key={access.workspaceId + (source.sha256 ?? source.issuedReference)}
      workspaceId={access.workspaceId}
      {...source}
      receivingDesk={access.receivingDesk}
    />
  );
}

export function FileUses({
  sha256,
  issuedReference,
  workspaceId,
  receivingDesk,
}: FileSource & {
  workspaceId: string;
  receivingDesk?: string;
}) {
  const [open, setOpen] = useState(false),
    [uses, setUses] = useState<DocumentUse[] | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    const c = new AbortController();
    async function lookup() {
      let digest = sha256;
      if (!digest && issuedReference) {
        const file = await fetch(
          `/api/workspace/documents/${encodeURIComponent(issuedReference)}`,
          {
            credentials: "same-origin",
            cache: "no-store",
            signal: c.signal,
          },
        );
        if (
          !file.ok ||
          file.headers.get("content-type")?.split(";")[0] !== "application/pdf"
        ) {
          throw new Error(
            "The issued PDF could not be read in this workspace.",
          );
        }
        digest = await browserSha256(new Uint8Array(await file.arrayBuffer()));
      }
      if (!digest) throw new Error("The file fingerprint is unavailable.");
      return documentRequest<{ uses: DocumentUse[] }>(
        workspaceId,
        { sha256: digest },
        undefined,
        c.signal,
      );
    }
    void lookup()
      .then((data) => {
        if (!c.signal.aborted) setUses(data.uses);
      })
      .catch((e: Error) => {
        if (!c.signal.aborted) setError(e.message);
      });
    return () => c.abort();
  }, [open, sha256, issuedReference, workspaceId]);
  return (
    <details
      className="my-2 text-sm"
      onToggle={(e) => {
        const next = e.currentTarget.open;
        setOpen(next);
        if (!next) {
          setUses(null);
          setError("");
        }
      }}
    >
      <summary className="cursor-pointer font-semibold">
        Where is this document used?
      </summary>
      {open && (
        <div className="my-2 space-y-2">
          {error && (
            <p role="alert" className="notice notice-warning">
              {error}
            </p>
          )}
          {!error && !uses && (
            <p role="status">Checking uses of this exact file…</p>
          )}
          {uses?.length === 0 && (
            <p>
              No linked purchase requests were found for this file in your
              workspace.
            </p>
          )}
          {uses && uses.length > 0 && (
            <ul className="space-y-2">
              {uses.map((use) => (
                <li
                  key={JSON.stringify([
                    use.requestId,
                    use.reference,
                    use.kind,
                    use.version,
                  ])}
                >
                  {receivingDesk ? (
                    <a
                      className="font-semibold underline"
                      href={`${receivingDesk}?request=${encodeURIComponent(use.requestId)}`}
                    >
                      {use.number}
                    </a>
                  ) : (
                    <strong>{use.number}</strong>
                  )}
                  {" · "}
                  {use.reference} · {labels[use.kind]} · Version {use.version}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </details>
  );
}
