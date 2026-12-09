"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { SupplierDocument } from "@/lib/document-usage/contracts";
import {
  amount,
  documentRequest,
  FileVersions,
  inclusions,
  quoteDate,
  QuoteForm,
} from "./quote-files";

export function SupplierQuotes({
  workspaceId,
  workspaceName,
}: {
  workspaceId: string;
  workspaceName: string;
}) {
  const [documents, setDocuments] = useState<SupplierDocument[] | null>(null),
    [error, setError] = useState(""),
    [status, setStatus] = useState(""),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void documentRequest<{ documents: SupplierDocument[] }>(
      workspaceId,
      {},
      undefined,
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setDocuments(result.documents);
      })
      .catch((e: Error) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [workspaceId, refresh]);
  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <header>
        <h1 className="text-3xl font-bold">Quote revisions</h1>
        <p className="mt-2 text-(--secondary)">
          Supply a revised quote to a buyer from {workspaceName}.
        </p>
      </header>
      <details className="rounded-xl border border-(--border) p-4 text-sm">
        <summary className="cursor-pointer font-semibold">
          Your supplier workspace ID
        </summary>
        <p className="mt-2">
          Give this ID to a buyer so they can link your original quote.
        </p>
        <code className="mt-2 block select-all break-all">{workspaceId}</code>
      </details>
      <section className="panel space-y-3 p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xl font-semibold">Your quotes</h2>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setDocuments(null);
              setError("");
              setRefresh((v) => v + 1);
            }}
          >
            Refresh quotes
          </Button>
        </div>
        {error && (
          <p role="alert" className="notice notice-warning">
            {error}
          </p>
        )}
        {status && <p role="status">{status}</p>}
        {!documents && !error && <p role="status">Loading your quotes…</p>}
        {documents?.length === 0 && (
          <p>
            No quotes have been linked to this workspace. Give the buyer your
            supplier workspace ID to get started.
          </p>
        )}
        {documents?.map((document) => {
          const current = document.versions.at(-1);
          if (!current) return null;
          return (
            <article
              key={document.id + ":" + current.version}
              className="space-y-3 rounded-xl border border-(--border) p-4"
            >
              <div>
                <h3 className="text-lg font-semibold">{document.reference}</h3>
                <p className="text-sm text-(--secondary)">
                  Buyer · {document.buyerName}
                </p>
              </div>
              <p>
                Version {current.version} ·{" "}
                <strong>{amount(current.terms)}</strong>{" "}
                {inclusions(current.terms)}. Guaranteed delivery by{" "}
                <strong>{quoteDate(current.terms.deliveryDate)}</strong>.
              </p>
              <FileVersions
                workspaceId={workspaceId}
                documentId={document.id}
                versions={document.versions}
              />
              <details className="border-t border-(--border) pt-3">
                <summary className="cursor-pointer font-semibold">
                  Supply a revised quote
                </summary>
                <p className="mt-2 text-sm text-(--secondary)">
                  Choose the revised file and enter its terms. The buyer can
                  compare it with the earlier version.
                </p>
                <QuoteForm
                  revision
                  onSave={async (quote, _form, operationId) => {
                    const result = await documentRequest<{
                      document: SupplierDocument;
                    }>(
                      workspaceId,
                      {},
                      {
                        action: "revise",
                        documentId: document.id,
                        expectedVersion: current.version,
                        operationId,
                        ...quote,
                      },
                    );
                    setDocuments(
                      (docs) =>
                        docs?.map((row) =>
                          row.id === document.id ? result.document : row,
                        ) ?? null,
                    );
                    setStatus(
                      `Supplied ${result.document.reference} version ${result.document.versions.at(-1)?.version} to ${result.document.buyerName}.`,
                    );
                  }}
                />
              </details>
            </article>
          );
        })}
      </section>
    </div>
  );
}
