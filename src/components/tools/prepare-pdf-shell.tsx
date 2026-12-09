"use client";

import { DownloadIcon, LockIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import {
  formatFileSize,
  PdfPacketComposer,
} from "@/components/pdf-packet/pdf-packet-composer";
import {
  PacketBuildError,
  usePdfPacket,
  type PacketDocumentView,
} from "@/components/pdf-packet/use-pdf-packet";
import { ShellButton } from "@/components/shared/form-shell";
import { buildPacketFileName } from "@/lib/pdf-packet-text";

// The Combine PDFs tool: the same composer as the New envelope page, with a
// download at the end instead of an upload. Everything happens in this
// browser. Nothing is sent anywhere and nobody needs an account.

type Result = {
  fileName: string;
  pageCount: number;
  sha256: string | null;
  /** Which choices it was made from, so a later change is noticed. */
  signature: string;
  sizeBytes: number;
  url: string;
};

function choicesSignature(
  documents: readonly PacketDocumentView[],
  fileName: string,
): string {
  return JSON.stringify([
    fileName,
    documents.map((document) => [document.key, document.name, document.pages]),
  ]);
}

function withPdfExtension(name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-");

  if (trimmed.length === 0) {
    return "";
  }

  return /\.pdf$/i.test(trimmed) ? trimmed : `${trimmed}.pdf`;
}

/** Saves a file the page made, without waiting for React to draw a link. */
function startDownload(url: string, fileName: string) {
  const link = document.createElement("a");

  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
}

export function PreparePdfShell() {
  const [isCombining, setIsCombining] = useState(false);
  const packet = usePdfPacket({ locked: isCombining });
  const [typedName, setTypedName] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const resultUrlRef = useRef<string | null>(null);
  const suggestedName = buildPacketFileName(
    packet.documents.map((document) => document.name),
  );
  const fileName =
    withPdfExtension(typedName ?? suggestedName) || suggestedName;
  const signature = choicesSignature(packet.documents, fileName);
  const current = result && result.signature === signature ? result : null;
  const needsMore =
    packet.summary.documentCount > 0 && packet.summary.output === "original";
  const canCombine =
    !isCombining &&
    packet.summary.canBuild &&
    packet.summary.output === "combined";

  useEffect(() => {
    return () => {
      if (resultUrlRef.current) {
        URL.revokeObjectURL(resultUrlRef.current);
      }
    };
  }, []);

  async function handleCombine() {
    if (!canCombine) {
      return;
    }

    setIsCombining(true);
    setErrorMessage(null);

    try {
      const built = await packet.build(fileName.replace(/\.pdf$/i, ""));
      const file = new File([built.file], fileName, {
        type: "application/pdf",
      });
      const url = URL.createObjectURL(file);

      if (resultUrlRef.current) {
        URL.revokeObjectURL(resultUrlRef.current);
      }

      resultUrlRef.current = url;
      setResult({
        fileName,
        pageCount: built.pageCount,
        sha256: built.sha256,
        signature,
        sizeBytes: file.size,
        url,
      });
      // Started for them once; the link on the page stays for another copy.
      startDownload(url, fileName);
    } catch (error) {
      setErrorMessage(
        error instanceof PacketBuildError
          ? error.message
          : "These PDFs could not be combined. Please try again.",
      );
    } finally {
      setIsCombining(false);
    }
  }

  function handleStartOver() {
    packet.clear();
    setTypedName(null);
    setErrorMessage(null);
    setResult(null);

    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = null;
    }
  }

  return (
    <div className="space-y-6 text-(--fg)">
      <p className="flex items-start gap-3 rounded-2xl bg-(--success-soft) px-4 py-3.5 text-sm font-semibold leading-6 text-(--success) sm:px-5">
        <LockIcon aria-hidden="true" className="mt-1 size-4 shrink-0" />
        <span>
          Your files stay on this device. The PDF is put together by your
          browser; nothing is uploaded, and closing the tab leaves nothing
          behind.
        </span>
      </p>

      <PdfPacketComposer
        busy={
          isCombining
            ? {
                detail: `Joining ${String(packet.documents.length)} PDFs into one, on this device.`,
                label: "Combining...",
              }
            : null
        }
        locked={isCombining}
        packet={packet}
        purpose="download"
      />

      {packet.summary.documentCount > 0 ? (
        <div className="grid gap-1.5 sm:max-w-md">
          <label
            className="text-[0.8125rem] font-semibold text-(--secondary)"
            htmlFor="prepare-pdf-file-name"
          >
            File name
          </label>
          <input
            className="field-input"
            disabled={isCombining}
            id="prepare-pdf-file-name"
            maxLength={130}
            onChange={(event) => setTypedName(event.target.value)}
            placeholder={suggestedName}
            value={typedName ?? suggestedName}
          />
        </div>
      ) : null}

      {errorMessage ? (
        <div className="notice notice-danger" role="alert">
          <p>{errorMessage}</p>
        </div>
      ) : null}

      {current ? (
        <section
          aria-live="polite"
          className="space-y-3 rounded-2xl bg-(--surface) p-4 sm:p-5"
        >
          <div className="space-y-1">
            <h2 className="text-base font-extrabold text-(--fg)">
              Your combined PDF is ready
            </h2>
            <p className="text-sm leading-6 text-(--secondary)">
              {current.fileName} · {current.pageCount} pages ·{" "}
              {formatFileSize(current.sizeBytes)}
            </p>
            {current.sha256 ? (
              <p className="break-all font-mono text-xs leading-5 text-(--tertiary)">
                SHA-256 {current.sha256}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <a
              className="inline-flex min-h-12 items-center justify-center gap-2 rounded-[0.875rem] bg-(--accent) px-5.5 text-[0.9375rem] font-bold text-white transition hover:bg-(--accent-hover)"
              download={current.fileName}
              href={current.url}
            >
              <DownloadIcon aria-hidden="true" className="size-4" />
              Download PDF
            </a>
            <ShellButton onClick={handleStartOver} variant="secondary">
              Start over
            </ShellButton>
          </div>
        </section>
      ) : null}

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-[0.8125rem] leading-5 text-(--tertiary)">
          {needsMore
            ? "Add another PDF, or choose pages, to make a new file."
            : packet.summary.checkingCount > 0
              ? "Checking your PDFs…"
              : packet.summary.blockers.length > 0
                ? "Fix or remove the documents marked in red to continue."
                : null}
        </p>
        {current ? null : (
          <ShellButton
            disabled={!canCombine}
            loading={isCombining}
            onClick={handleCombine}
          >
            <DownloadIcon aria-hidden="true" className="size-4" />
            Combine and download
          </ShellButton>
        )}
      </div>

      <p className="text-sm leading-6 text-(--secondary)">
        Sending it for signature?{" "}
        <Link
          className="font-bold text-(--accent-ink) underline decoration-[rgb(var(--accent-rgb)/0.35)] underline-offset-4"
          href="/envelopes/new"
        >
          Start a new envelope
        </Link>{" "}
        and add the same files: they are combined there in exactly the same way,
        then signed and sealed as one document.
      </p>
    </div>
  );
}
