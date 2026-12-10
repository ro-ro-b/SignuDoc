"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useEffect, useRef, useState } from "react";
import { Archive, Download, RefreshCw } from "lucide-react";
import type { ArchiveView, ArchiveFeeReview } from "@/lib/dual-archive/service";
import type { ArchiveRecoveryKit } from "@/lib/dual-archive/proof";
import {
  MAX_BROWSER_ASSET_BYTES,
  browserSha256,
  pdfByteLimit,
  prepareOwnerArchive,
  readBoundedBytes,
  readOwnerKey,
  recoverLegacyPdf,
  recoverOwnerPdf,
  verifiedOwnerKit,
  type OwnerEncryption,
  type OwnerKey,
} from "@/lib/dual-archive/browser-crypto";
import { formatBaseUnits, formatRoundedAmount } from "@/lib/dual-workspace/amount";
import { Button } from "@/components/ui/button";
import {
  formatDateTime,
  postWorkspace,
} from "@/components/workspace/workspace-ui";

type AgreementProps = { id: string; reference: string };
const privateRead = {
  cache: "no-store",
  credentials: "same-origin",
  mode: "same-origin",
  redirect: "error",
} as const;

async function readArchive(
  path: string,
  signal?: AbortSignal,
): Promise<ArchiveView> {
  const response = await fetch(path, { ...privateRead, signal });
  const reply = await response.json();
  if (!response.ok || !reply.archive)
    throw new Error(reply.error || "The archive status could not be read.");
  return reply.archive;
}

async function readRecoveryExport(
  path: string,
  signal?: AbortSignal,
): Promise<{
  kit?: ArchiveRecoveryKit;
  manifest?: Omit<ArchiveRecoveryKit, "recoveryKey">;
}> {
  const response = await fetch(`${path}?file=recovery`, {
    ...privateRead,
    signal,
  });
  const result = await response.json();
  if (!response.ok)
    throw new Error(
      result.error || "The archive recovery record could not be read.",
    );
  return result;
}

type Action = "archive" | "renew" | "check";

function downloadFile(filename: string, file: Blob) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadJson(filename: string, value: unknown) {
  downloadFile(
    filename,
    new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }),
  );
}

type RecoverySource = "gcs" | "ipfs" | "filebase";
const recoverySourceLabels: Record<RecoverySource, string> = {
  gcs: "Google Cloud Storage",
  ipfs: "IPFS",
  filebase: "Filebase",
};

type RecoveryResult =
  | { status: "idle" }
  | { status: "choosing" | "recovering"; source: RecoverySource }
  | { status: "failed"; message: string }
  | { status: "ready"; source: RecoverySource; pdf: Blob };

function ArchiveRecovery({
  id,
  reference,
  path,
  actionId,
  busy,
  ownerHeld,
  sources,
  onKeyChange,
}: AgreementProps & {
  path: string;
  actionId: string;
  busy: boolean;
  ownerHeld: boolean;
  sources: RecoverySource[];
  onKeyChange: (file: File | null) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<RecoveryResult>({ status: "idle" });
  useEffect(() => {
    const input = picker.current;
    const cancelSelection = () =>
      setResult((current) =>
        current.status === "choosing" ? { status: "idle" } : current,
      );
    input?.addEventListener("cancel", cancelSelection);
    return () => {
      input?.removeEventListener("cancel", cancelSelection);
      request.current?.abort();
    };
  }, []);

  async function recover(source: RecoverySource, file?: File) {
    if (ownerHeld && !file) {
      setResult({ status: "choosing", source });
      picker.current?.click();
      return;
    }
    request.current?.abort();
    const abort = new AbortController();
    request.current = abort;
    setResult({ status: "recovering", source });
    const label = recoverySourceLabels[source];
    try {
      const identity = { agreementId: id, reference };
      const key = file ? await readOwnerKey(file, identity) : undefined;
      abort.signal.throwIfAborted();
      const { kit, manifest } = await readRecoveryExport(path, abort.signal);
      let decrypt: (
        asset: Uint8Array<ArrayBuffer>,
      ) => Promise<Uint8Array<ArrayBuffer>>;
      if (ownerHeld && key && manifest?.receipt?.actionId === actionId) {
        decrypt = (asset) => recoverOwnerPdf(manifest, identity, key, asset);
      } else if (!ownerHeld && kit?.receipt?.actionId === actionId) {
        decrypt = (asset) => recoverLegacyPdf(kit, reference, asset);
      } else {
        throw new Error(
          "The current archive receipt could not be matched. Reload the agreement and try again.",
        );
      }
      const response = await fetch(`${path}?file=${source}`, {
        ...privateRead,
        signal: abort.signal,
      });
      if (!response.ok)
        throw new Error(
          `The encrypted copy could not be read from ${label}. Try again.`,
        );
      const asset = await readBoundedBytes(response, MAX_BROWSER_ASSET_BYTES);
      abort.signal.throwIfAborted();
      const pdf = await decrypt(asset);
      try {
        if (!abort.signal.aborted)
          setResult({
            status: "ready",
            source,
            pdf: new Blob([pdf], { type: "application/pdf" }),
          });
      } finally {
        pdf.fill(0);
      }
    } catch (cause) {
      if (!abort.signal.aborted)
        setResult({
          status: "failed",
          message:
            cause instanceof Error && cause.message
              ? cause.message
              : `Recovery from ${label} failed. Try again.`,
        });
    } finally {
      if (request.current === abort) request.current = null;
    }
  }

  return (
    <div className="space-y-3" role="group" aria-label="Recover the sealed PDF">
      {ownerHeld && (
        <div className="space-y-1 text-sm">
          <label
            className="block font-semibold"
            htmlFor={`archive-owner-key-${id}`}
          >
            Archive owner key
          </label>
          <p
            id={`archive-owner-key-help-${id}`}
            className="break-words text-(--secondary)"
          >
            Choose{" "}
            <span className="break-all font-medium">
              {reference}-archive-owner-key.json
            </span>{" "}
            to recover the sealed PDF or download its recovery kit. Your key stays
            in this browser.
          </p>
          <input
            type="file"
            id={`archive-owner-key-${id}`}
            aria-describedby={`archive-owner-key-help-${id}`}
            ref={picker}
            accept=".json,application/json"
            disabled={busy}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0] ?? null;
              request.current?.abort();
              onKeyChange(file);
              if (file && result.status === "choosing")
                void recover(result.source, file);
              else setResult({ status: "idle" });
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {sources.map((source) => (
          <Button
            key={source}
            type="button"
            variant="outline"
            disabled={busy || result.status === "recovering"}
            onClick={() => void recover(source, picker.current?.files?.[0])}
          >
            Recover from {recoverySourceLabels[source]}
          </Button>
        ))}
      </div>
      {result.status === "choosing" && (
        <p className="text-sm" role="status">
          Choose your saved owner key to recover from{" "}
          {recoverySourceLabels[result.source]}.
        </p>
      )}
      {result.status === "recovering" && (
        <p className="text-sm" role="status">
          Reading the encrypted {recoverySourceLabels[result.source]} copy and
          checking the PDF…
        </p>
      )}
      {result.status === "failed" && (
        <p className="text-sm text-(--danger)" role="alert">
          {dualLabel(result.message)}
        </p>
      )}
      {result.status === "ready" && (
        <div className="space-y-2">
          <p className="text-sm" role="status">
            PDF recovered from {recoverySourceLabels[result.source]}. Its
            fingerprint matches the sealed PDF.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              onClick={() =>
                downloadFile(
                  `${reference}-${result.source}-recovered.pdf`,
                  result.pdf,
                )
              }
            >
              <Download aria-hidden="true" className="size-4" /> Download
              recovered PDF
            </Button>
            <a
              className="btn-quiet"
              href={`/verify/tenant?ref=${encodeURIComponent(reference)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open public verifier
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </div>
        </div>
      )}
    </div>
  );
}

type ArchivePanelProps = AgreementProps & { sandbox: boolean };

export function AgreementArchive(props: ArchivePanelProps) {
  return <ArchivePanel key={props.id} {...props} />;
}

function ArchivePanel({ id, reference, sandbox }: ArchivePanelProps) {
  const path = `/api/workspace/agreements/${encodeURIComponent(id)}/archive`;
  const [archive, setArchive] = useState<ArchiveView | null>(null);
  const [ownerFile, setOwnerFile] = useState<File | null>(null);
  const [downloadedKey, setDownloadedKey] = useState<OwnerKey | null>(null);
  const [attemptedAsset, setAttemptedAsset] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<"archive" | "renew" | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [feeReview, setFeeReview] = useState<ArchiveFeeReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [evidenceSha256, setEvidenceSha256] = useState<string | null>(null);
  const [readVersion, setReadVersion] = useState(0);
  const [storageConfirmations, setStorageConfirmations] = useState<unknown[]>(
    [],
  );

  useEffect(() => {
    const abort = new AbortController();
    async function read() {
      try {
        const current = await readArchive(path, abort.signal);
        if (!abort.signal.aborted) {
          setArchive(current);
          setError(null);
        }
      } catch (cause) {
        if (!abort.signal.aborted) {
          setError(
            cause instanceof Error && cause.message
              ? cause.message
              : "The archive status could not be read.",
          );
        }
      }
    }
    void read();
    return () => abort.abort();
  }, [path, readVersion]);

  async function reviewFees(
    action: "archive" | "renew",
    revision: number,
    encryptedUpload?: {
      uploadKey: string;
      assetSha256: string;
      sealedPdfSha256: string;
    },
  ) {
    if (archive?.network !== "mainnet" || feeReview) return true;
    const result = await postWorkspace<{ review: ArchiveFeeReview }>(path, {
      action: "review_fees",
      requestedAction: action,
      revision,
      ...(encryptedUpload ? { encryptedUpload } : {}),
      ...(action === "renew" ? { storageConfirmations } : {}),
    });
    if (!result.ok || !result.data?.review)
      throw new Error(
        result.data?.error ?? "The fee review could not be prepared.",
      );
    setFeeReview(result.data.review);
    return false;
  }

  const consent = feeReview
    ? {
        retainedUntil: feeReview.intent.retainedUntil,
        mainnetReviewSha256: feeReview.digest,
      }
    : {};

  async function send(action: Action) {
    if (!archive || busy) return;
    const revision =
      archive.state === "confirmed"
        ? archive.receipt.snapshot.revision
        : archive.state === "pending"
          ? archive.revision
          : 0;
    setBusy(true);
    setError(null);
    if (action !== "check") {
      try {
        if (!(await reviewFees(action, revision))) {
          setBusy(false);
          return;
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Fee review failed.");
        setBusy(false);
        return;
      }
    }
    setConfirmation(null);
    const result = await postWorkspace<{ archive: ArchiveView }>(path, {
      ...consent,
      action,
      revision,
      ...(action === "check" ? {} : { confirm: true }),
      ...(action === "renew" ? { storageConfirmations } : {}),
    });
    if (result.ok && result.data?.archive) {
      setArchive(result.data.archive);
      setStorageConfirmations([]);
      setFeeReview(null);
    } else {
      setError(
        result.data?.error ?? "The archive action did not return an answer.",
      );
      setArchive(null);
      setFeeReview(null);
    }
    setBusy(false);
  }

  function showExistingArchive(
    current: Exclude<ArchiveView, { state: "available" }>,
    expectedAsset?: string,
  ) {
    setArchive(current);
    setFeeReview(null);
    setConfirmation(null);
    setDownloadedKey(null);
    setOwnerFile(null);
    if (
      expectedAsset &&
      current.state === "confirmed" &&
      current.receipt.snapshot.asset_sha256 !== expectedAsset
    )
      throw new Error("The confirmed archive uses a different owner key file.");
  }

  // Always reconcile first, including after an interrupted upload or response.
  // An existing row owns this agreement. Never stage another archive over it.
  async function readAvailable(expectedAsset?: string) {
    const current = await readArchive(path);
    if (current.state !== "available") {
      showExistingArchive(current, expectedAsset);
      return null;
    }
    if (!current.ownerEncryption) {
      setConfirmation(null);
      throw new Error(
        "Workspace-held encryption is unavailable. Reload the archive status.",
      );
    }
    setArchive(current);
    return current.ownerEncryption;
  }

  async function preparePdf(options: OwnerEncryption, saved?: OwnerKey) {
    const response = await fetch(
      `/api/workspace/agreements/${encodeURIComponent(id)}/download?file=signed`,
      privateRead,
    );
    const pdf = await readBoundedBytes(response, pdfByteLimit(options));
    try {
      return await prepareOwnerArchive(
        pdf,
        options,
        { agreementId: id, reference },
        saved,
      );
    } finally {
      pdf.fill(0);
    }
  }

  async function saveOwnerKey() {
    setBusy(true);
    setError(null);
    try {
      const options = await readAvailable(downloadedKey?.assetSha256);
      if (!options) return;
      const key = downloadedKey ?? (await preparePdf(options)).ownerKey;
      setDownloadedKey(key);
      downloadJson(`${reference}-archive-owner-key.json`, key);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The owner key could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function submitOwnerArchive() {
    if (!ownerFile || busy) return;
    setBusy(true);
    setError(null);
    try {
      const key = await readOwnerKey(ownerFile, { agreementId: id, reference });
      const assetSha256 = key.assetSha256;
      if (
        (attemptedAsset ?? downloadedKey?.assetSha256 ?? assetSha256) !==
        assetSha256
      )
        throw new Error("Choose the owner key saved for this archive attempt.");
      const options = await readAvailable(assetSha256);
      if (!options) return;
      const { asset } = await preparePdf(options, key);
      const uploadKey = options.uploadPrefix + assetSha256 + ".json";
      const encryptedUpload = {
        uploadKey,
        assetSha256,
        sealedPdfSha256: key.sealedPdfSha256,
      };
      if (!(await reviewFees("archive", 0, encryptedUpload))) return;
      setAttemptedAsset(assetSha256);
      const { uploadPresigned } = await import("@vercel/blob/client");
      try {
        await uploadPresigned(
          uploadKey,
          new Blob([asset], { type: "application/json" }),
          {
            access: "private",
            contentType: "application/json",
            handleUploadUrl:
              path +
              "?upload=encrypted" +
              (feeReview
                ? `&review=${feeReview.digest}&retainedUntil=${feeReview.intent.retainedUntil}&assetSha256=${assetSha256}`
                : ""),
          },
        );
      } catch {
        // A lost response or duplicate path can mean the private upload exists.
        // Let the archive service verify the exact named bytes before any write.
        if (!(await readAvailable(assetSha256))) return;
      }
      const result = await postWorkspace<{ archive: ArchiveView }>(path, {
        action: "archive",
        ...consent,
        revision: 0,
        confirm: true,
        encryptedUpload: {
          uploadKey,
          assetSha256,
          sealedPdfSha256: key.sealedPdfSha256,
        },
      });
      if (!result.ok || !result.data?.archive) {
        if (!(await readAvailable(assetSha256))) return;
        throw new Error(
          result.data?.error ||
            "The archive could not be confirmed. Retry with the same owner key.",
        );
      }
      const current = result.data.archive;
      if (current.state === "available")
        throw new Error(
          "The archive was not recorded. Retry with the same owner key.",
        );
      showExistingArchive(current, assetSha256);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "The archive could not be confirmed. Retry with the same owner key.",
      );
      setFeeReview(null);
    } finally {
      setBusy(false);
    }
  }

  async function loadConfirmations(files: File[], expectedCount: number) {
    setFeeReview(null);
    setStorageConfirmations([]);
    setError(null);
    if (!files.length) return;
    if (
      files.length !== expectedCount ||
      files.some(({ size }) => size > 8192)
    ) {
      setError(
        "Choose one small confirmation file from each storage operator.",
      );
      return;
    }
    try {
      setStorageConfirmations(
        await Promise.all(
          files.map(async (file) => JSON.parse(await file.text())),
        ),
      );
    } catch {
      setError("The storage confirmations must be valid JSON files.");
    }
  }

  async function downloadKit() {
    setBusy(true);
    setError(null);
    try {
      const result = await readRecoveryExport(path);
      let kit = result.kit;
      if (confirmed?.keyCustody === "workspace" || result.manifest) {
        if (!result.manifest || !ownerFile)
          throw new Error("Choose the owner key saved for this archive.");
        const identity = { agreementId: id, reference };
        const key = await readOwnerKey(ownerFile, identity);
        const encrypted = await readBoundedBytes(
          await fetch(`${path}?file=encrypted`, privateRead),
          MAX_BROWSER_ASSET_BYTES,
        );
        kit = await verifiedOwnerKit(result.manifest, identity, key, encrypted);
      }
      if (!kit) throw new Error("The recovery kit could not be read.");
      downloadJson(`${reference}-archive-recovery.json`, kit);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : "The recovery kit could not be downloaded.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function downloadEvidence() {
    setBusy(true);
    setError(null);
    setEvidenceSha256(null);
    try {
      const response = await fetch(`${path}?file=evidence`, {
        cache: "no-store",
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error);
      }
      const bytes = await response.arrayBuffer();
      const sha256 = await browserSha256(new Uint8Array(bytes));
      if (sha256 !== response.headers.get("x-signudoc-evidence-sha256"))
        throw new Error("The evidence download did not match its fingerprint.");
      downloadFile(
        `${reference}-archive-evidence.json`,
        new Blob([bytes], { type: "application/json" }),
      );
      setEvidenceSha256(sha256);
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : "The verification evidence could not be downloaded.",
      );
    } finally {
      setBusy(false);
    }
  }

  const confirmed = archive?.state === "confirmed" ? archive : null;
  const ownerEncryption =
    archive?.state === "available" ? archive.ownerEncryption : undefined;
  const recoverySources: RecoverySource[] = sandbox ? ["gcs", "ipfs"] : [];
  if (confirmed?.filebaseRecovery) recoverySources.push("filebase");
  const renewal = confirmed?.renewal;
  const operatorCount = renewal?.operatorIds.length ?? 0;
  return (
    <section
      aria-labelledby={`archive-heading-${id}`}
      className="well scroll-mt-24 space-y-4 p-5"
      id={sandbox ? "archive-and-recover" : undefined}
      tabIndex={sandbox ? -1 : undefined}
    >
      <div className="flex items-start gap-3">
        <Archive aria-hidden="true" className="mt-1 size-4 shrink-0" />
        <div className="space-y-1">
          <h2
            id={`archive-heading-${id}`}
            className="text-[0.9375rem] font-bold"
          >
            {sandbox ? "Archive and recover" : "Sealed PDF archive"}
          </h2>
          <p className="text-sm text-(--secondary)">
            {sandbox ? (
              <DualText>
                Dual Storage keeps encrypted copies of the sealed PDF in private
                Google Cloud Storage and on IPFS. The IPFS copy is publicly
                accessible as ciphertext. Recover the PDF from either copy with
                its archive key.
              </DualText>
            ) : (
              <DualText>
                Keep an encrypted copy in Dual Storage and on IPFS. Your recovery
                kit opens the PDF independently of SignuDoc.
              </DualText>
            )}
          </p>
        </div>
      </div>

      {error && (
        <p className="text-sm text-(--danger)" role="alert">
          {error}
        </p>
      )}
      {!archive &&
        (error ? (
          <Button
            variant="outline"
            type="button"
            onClick={() => setReadVersion((value) => value + 1)}
          >
            Reload archive
          </Button>
        ) : (
          <p className="text-sm text-(--secondary)" role="status">
            Reading archive status…
          </p>
        ))}
      {archive?.state === "available" && !confirmation && (
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            setFeeReview(null);
            setConfirmation("archive");
          }}
        >
          Archive sealed PDF
        </Button>
      )}
      {archive?.state === "pending" && (
        <div className="space-y-2">
          <p className="text-sm text-(--secondary)" role="status"><DualText>
            Archive confirmation is pending on Dual.
          </DualText></p>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void send("check")}
          >
            <RefreshCw aria-hidden="true" className="size-4" /> Continue archive
          </Button>
        </div>
      )}
      {confirmed && (
        <div className="space-y-3">
          <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-(--secondary)">
                {confirmed.storageOperators?.length
                  ? "Storage confirmed through"
                  : "Term recorded through"}
              </dt>
              <dd className="font-semibold">
                {formatDateTime(confirmed.receipt.snapshot.retained_until)}
              </dd>
            </div>
            <div>
              <dt className="text-(--secondary)">Latest network fee</dt>
              <dd className="font-semibold" title={confirmed.receipt.feeWei === null ? undefined : formatBaseUnits(confirmed.receipt.feeWei)}>
                {dualLabel(confirmed.receipt.feeWei === null
                  ? "Fee unavailable"
                  : `${formatRoundedAmount(confirmed.receipt.feeWei)} ${archive?.network === "mainnet" ? "Dual" : "test Dual"}`)}
              </dd>
            </div>
          </dl>
          <p className="break-all text-xs text-(--secondary)"><DualText>
            Dual action </DualText>{confirmed.receipt.actionId}
          </p>
          {!!confirmed.storageOperators?.length && (
            <p className="break-words text-xs text-(--secondary)">
              Confirmed by {confirmed.storageOperators.join(", ")}.
            </p>
          )}
          {confirmed.funding?.matched && (
            <p className="text-xs text-(--secondary)">
              Fee matched the workspace balance change.
            </p>
          )}
          {recoverySources.length ? (
            <ArchiveRecovery
              key={`${reference}:${confirmed.receipt.actionId}`}
              id={id}
              reference={reference}
              path={path}
              actionId={confirmed.receipt.actionId}
              busy={busy}
              ownerHeld={confirmed.keyCustody === "workspace"}
              sources={recoverySources}
              onKeyChange={(file) => {
                setOwnerFile(file);
                setFeeReview(null);
              }}
            />
          ) : confirmed.keyCustody === "workspace" ? (
            <label className="block space-y-1 text-sm">
              <span className="block font-semibold">
                Owner key for recovery kit
              </span>
              <span className="block text-(--secondary)">
                Choose the saved key file. Your browser checks that it opens
                this exact PDF.
              </span>
              <input
                type="file"
                accept=".json,application/json"
                disabled={busy}
                onChange={(event) => {
                  setOwnerFile(event.currentTarget.files?.[0] ?? null);
                  setFeeReview(null);
                }}
              />
            </label>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              type="button"
              disabled={
                busy || (confirmed.keyCustody === "workspace" && !ownerFile)
              }
              onClick={() => void downloadKit()}
            >
              <Download aria-hidden="true" className="size-4" /> Download
              recovery kit
            </Button>
            <a className="btn-quiet" href={`${path}?file=encrypted`}>
              <Download aria-hidden="true" className="size-4" /> Download
              encrypted copy
            </a>
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => void downloadEvidence()}
            >
              <Download aria-hidden="true" className="size-4" /> Download
              verification evidence
            </Button>
            {renewal && !confirmation && (
              <Button
                variant="outline"
                type="button"
                disabled={busy}
                onClick={() => {
                  setStorageConfirmations([]);
                  setFeeReview(null);
                  setConfirmation("renew");
                }}
              >
                Prepare renewal
              </Button>
            )}
          </div>
          <p className="text-xs text-(--secondary)">
            Keep the recovery kit private. It contains the key to this PDF.
          </p>
          {evidenceSha256 && (
            <div className="space-y-1 text-xs" role="status">
              <p className="text-(--secondary)">
                Save this fingerprint separately to verify the archive offline.
              </p>
              <code className="break-all">{evidenceSha256}</code>
            </div>
          )}
        </div>
      )}
      {confirmation && (
        <div
          className="space-y-2"
          role="group"
          aria-label="Confirm archive action"
        >
          <p className="text-sm">
            {confirmation === "archive"
              ? "Archive this PDF for one year."
              : `Request storage through ${formatDateTime(renewal?.target.retainedUntil ?? null)}.`}{" "}
            {archive?.network === "mainnet"
              ? "This operation uses real Mainnet funds and may incur storage provider charges."
              : <DualText>The Dual action uses this workspace’s test balance.</DualText>}
          </p>
          {confirmation === "archive" && ownerEncryption && (
            <div className="space-y-3">
              <div className="space-y-1">
                <p className="text-sm font-semibold">1. Save your owner key</p>
                <p className="text-sm text-(--secondary)">
                  Keep the key file private. If you lose it, SignuDoc cannot
                  recover the PDF from this archive. If you already saved it,
                  continue to step 2.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || (!!attemptedAsset && !downloadedKey)}
                  onClick={() => void saveOwnerKey()}
                >
                  <Download aria-hidden="true" className="size-4" />
                  {downloadedKey
                    ? "Download same owner key again"
                    : "Save owner key"}
                </Button>
              </div>
              <label className="block space-y-1 text-sm">
                <span className="block font-semibold">
                  2. Choose the saved owner key and confirm
                </span>
                <span className="block text-(--secondary)">
                  Your browser uses the key locally. Only the encrypted copy is
                  uploaded.
                </span>
                <input
                  type="file"
                  disabled={busy}
                  accept=".json,application/json"
                  onChange={(event) => {
                    setOwnerFile(event.currentTarget.files?.[0] ?? null);
                    setFeeReview(null);
                  }}
                />
              </label>
            </div>
          )}
          {confirmation === "renew" && renewal && (
            <div className="space-y-2">
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  downloadJson(
                    `${reference}-archive-renewal.json`,
                    renewal.target,
                  )
                }
              >
                <Download aria-hidden="true" className="size-4" /> Download
                renewal request
              </Button>
              {operatorCount > 0 ? (
                <label className="block space-y-1 text-sm">
                  <span className="block font-semibold">
                    Storage confirmations
                  </span>
                  <span className="block break-words text-(--secondary)">
                    Choose a signed JSON file from each operator.{" "}
                    {renewal.operatorIds.join(", ")}
                  </span>
                  <input
                    type="file"
                    accept=".json,application/json"
                    multiple
                    disabled={busy}
                    onChange={(event) =>
                      void loadConfirmations(
                        Array.from(event.currentTarget.files ?? []),
                        operatorCount,
                      )
                    }
                  />
                </label>
              ) : (
                <p className="text-sm text-(--secondary)" role="status">
                  Storage operators must be configured before renewal.
                </p>
              )}
            </div>
          )}
          {feeReview && (
            <div className="space-y-1 rounded border p-3 text-sm" role="status">
              <p className="font-semibold">Review Mainnet archive fees</p>
              <p>{feeReview.notice}</p>
              <p>
                Revision {feeReview.intent.revision + 1}; key custody:{" "}
                {feeReview.intent.keyCustody}; retained through{" "}
                {formatDateTime(feeReview.intent.retainedUntil)}.
              </p>
              <p>
                {feeReview.intent.maximumStorageUploads} encrypted storage
                copies, {feeReview.intent.maximumStagingUploads} staging upload;
                up to {feeReview.intent.maximumNativeTemplates} template and{" "}
                {feeReview.intent.maximumNativeActions} native action.
              </p>
              <p className="break-all">
                Sealed PDF SHA-256: {feeReview.intent.sealedPdfSha256}
              </p>
              {feeReview.intent.assetSha256 && (
                <p className="break-all">
                  Encrypted copy SHA-256: {feeReview.intent.assetSha256}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={
                busy ||
                (confirmation === "archive" &&
                  !!ownerEncryption &&
                  !ownerFile) ||
                (confirmation === "renew" &&
                  (!operatorCount ||
                    storageConfirmations.length !== operatorCount))
              }
              onClick={() =>
                void (confirmation === "archive" && ownerEncryption
                  ? submitOwnerArchive()
                  : send(confirmation))
              }
            >
              {archive?.network === "mainnet"
                ? feeReview
                  ? "Authorize Mainnet fees and continue"
                  : "Review Mainnet fees"
                : confirmation === "archive"
                  ? "Confirm archive"
                  : "Confirm renewal"}
            </Button>
            <Button
              variant="outline"
              type="button"
              disabled={busy}
              onClick={() => {
                setFeeReview(null);
                setConfirmation(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      {busy && (
        <p className="text-sm text-(--secondary)" role="status">
          Working on the archive…
        </p>
      )}
    </section>
  );
}
