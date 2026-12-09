"use client";

import { useEffect, useId, useState } from "react";
import {
  detectIssuanceFileType,
  issuanceFileExtensions,
} from "../../../public/verify/statement/file-type.mjs";
import { Button } from "@/components/ui/button";
import { ARCHIVE_MAX_PDF_BYTES } from "@/lib/dual-archive/limits";
import type {
  RetainedPdfArchiveView,
  RetainedPdfCopy,
} from "@/lib/retained-pdf-archive/service";

type Provider = "gcs" | "ipfs";
type View = Omit<RetainedPdfArchiveView, "byteLength"> & {
  byteLength: number | null;
};
type Props = {
  endpoint: string;
  filename: string;
  holderSuppliesPdf?: boolean;
  issuedFileAccept?: string;
};
const providers: Provider[] = ["gcs", "ipfs"];
const names = { gcs: "private Google Cloud Storage", ipfs: "encrypted IPFS" };
const copyLabel = {
  verified: "Verified",
  waiting: "Awaiting archive",
  pending: "Awaiting verification",
  refused: "Upload declined",
};
function copyStatus(copy: RetainedPdfCopy) {
  if (copy.state !== "pending") return copyLabel[copy.state];
  switch (copy.reconciliation) {
    case "no_match":
      return "Dual Storage has no matching entry yet. The encrypted upload is saved for reconciliation.";
    case "lookup_unavailable":
      return "Dual Storage could not be reached. Check again to look for the existing upload.";
    case "lookup_invalid":
      return "Dual Storage returned an unreadable listing. The encrypted upload is saved.";
    case "candidate_unverified":
      return "Dual Storage lists a possible copy. Its file and fingerprint still need verification.";
    default:
      return copy.uploadAcknowledged
        ? "Upload received. Awaiting verification."
        : "Awaiting an upload acknowledgement.";
  }
}
async function check(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      body.error || "The archive could not be reached. Try again.",
    );
  }
  return response;
}
async function sha256(buffer: ArrayBuffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function RetainedPdfArchive(props: Props) {
  const [opened, setOpened] = useState(false);
  return (
    <details
      className="my-3 rounded-xl border border-(--border) bg-(--paper) p-4"
      onToggle={(event) => setOpened(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">
        Archive and recover
      </summary>
      {opened && <ArchiveControls key={props.endpoint} {...props} />}
    </details>
  );
}

function ArchiveControls({
  endpoint,
  filename,
  holderSuppliesPdf,
  issuedFileAccept,
}: Props) {
  const id = useId();
  const [view, setView] = useState<View | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(check)
      .then((response) => response.json())
      .then((data) => {
        if (!controller.signal.aborted) setView(data.archive);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason.message);
      });
    return () => controller.abort();
  }, [endpoint, refresh]);
  const fileLabel = issuedFileAccept ? "file" : "PDF";
  const fileTooLarge =
    !!issuedFileAccept && !!file && file.size > ARCHIVE_MAX_PDF_BYTES;
  const needsFile =
    Boolean(holderSuppliesPdf || issuedFileAccept) &&
    view?.state === "available";
  async function act(provider?: Provider) {
    if (!view || busy) return;
    setBusy(provider ?? "archive");
    setError("");
    setNotice("");
    try {
      let body: FormData | string;
      if (!provider && needsFile) {
        if (!file)
          throw new Error("Choose the original issued " + fileLabel + ".");
        if ((await sha256(await file.arrayBuffer())) !== view.sha256)
          throw new Error(
            "This file differs from the issued " +
              fileLabel +
              ". Choose the original file.",
          );
        body = new FormData();
        body.set("file", file);
      } else
        body = JSON.stringify(
          provider ? { action: "recover", provider } : { action: "archive" },
        );
      const response = await check(
        await fetch(endpoint, {
          method: "POST",
          body,
          headers:
            typeof body === "string"
              ? { "content-type": "application/json" }
              : undefined,
          cache: "no-store",
        }),
      );
      if (provider) {
        const bytes = await response.arrayBuffer();
        if (
          response.headers.get("x-signudoc-recovery-provider") !== provider ||
          response.headers.get("x-signudoc-file-sha256") !== view.sha256 ||
          bytes.byteLength !== view.byteLength ||
          (await sha256(bytes)) !== view.sha256
        )
          throw new Error(
            "The recovered bytes differ from the recorded " +
              fileLabel +
              ". Download stopped.",
          );
        const type = issuedFileAccept
          ? detectIssuanceFileType(new Uint8Array(bytes))
          : "application/pdf";
        if (
          !type ||
          (issuedFileAccept && response.headers.get("content-type") !== type)
        ) {
          throw new Error(
            "SignuDoc could not confirm the recovered file type.",
          );
        }
        const url = URL.createObjectURL(new Blob([bytes], { type }));
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = issuedFileAccept
          ? filename + issuanceFileExtensions[type]
          : filename;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 30000);
        setNotice(
          "Recovered from " +
            names[provider] +
            ". The downloaded " +
            fileLabel +
            " matches the recorded SHA-256.",
        );
      } else {
        const result = await response.json();
        setView(result.archive);
        setFile(null);
        setNotice(
          result.archive.state === "verified"
            ? "Both copies were read back and verified."
            : "Check each copy’s status below. You can recover from any verified copy.",
        );
      }
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : "The archive request failed.",
      );
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="mt-3 space-y-3 text-sm" aria-busy={!!busy}>
      {error && <p role="alert">{error}</p>}
      {!view &&
        (error ? (
          <Button
            variant="outline"
            onClick={() => {
              setError("");
              setRefresh((value) => value + 1);
            }}
          >
            Retry
          </Button>
        ) : (
          <p role="status">Checking archive…</p>
        ))}
      {view && (
        <>
          <p>
            {view.state === "available"
              ? "Save two encrypted copies through Dual Storage. Only the workspace owner can recover the " +
                fileLabel +
                " here."
              : "Choose a copy to recover. SignuDoc checks it against its recorded fingerprint before downloading it."}
          </p>
          {needsFile && (
            <div>
              <label className="block font-semibold" htmlFor={id}>
                Choose the original issued {fileLabel}
              </label>
              {issuedFileAccept && (
                <p className="text-muted-foreground">
                  Archiving uploads the original file to SignuDoc for encryption
                  and storage. Files must be smaller than 7.5 MiB. Your
                  installation may have a lower upload limit.
                </p>
              )}
              <input
                id={id}
                type="file"
                accept={issuedFileAccept ?? "application/pdf,.pdf"}
                disabled={!!busy}
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              />
              {fileTooLarge && (
                <p role="status">
                  This file exceeds the archive size limit. Keep the original
                  file in your own storage.
                </p>
              )}
            </div>
          )}
          {view.state !== "verified" && (
            <Button
              type="button"
              disabled={!!busy || Boolean(needsFile && (!file || fileTooLarge))}
              onClick={() => act()}
            >
              {busy === "archive"
                ? "Checking copies…"
                : view.state === "available"
                  ? "Archive " + fileLabel
                  : "Check and resume archive"}
            </Button>
          )}
          {view.state !== "available" && (
            <ul className="space-y-2">
              {providers.map((provider) => (
                <li
                  key={provider}
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <span>
                    <strong className="capitalize">{names[provider]}</strong> ·{" "}
                    {copyStatus(view.copies[provider])}
                  </span>
                  {view.copies[provider].state === "verified" && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!!busy}
                      onClick={() => act(provider)}
                    >
                      {busy === provider
                        ? "Recovering…"
                        : "Recover from " +
                          (provider === "gcs"
                            ? "Google Cloud Storage"
                            : "IPFS")}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <p role="status">{notice}</p>
    </div>
  );
}
