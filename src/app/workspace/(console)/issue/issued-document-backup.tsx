import { issuanceFileExtensions } from "../../../../../public/verify/statement/file-type.mjs";
import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { DOCUMENT_MAX_PDF_BYTES } from "@/lib/demo-statement/policy";
import {
  archiveBase64,
  readBoundedBytes,
} from "@/lib/dual-archive/browser-crypto";
import {
  encryptIssuedDocument,
  readDocumentRecoveryKit,
  recoverIssuedDocument,
} from "@/lib/demo-statement/document-backup-browser";
import {
  DOCUMENT_BACKUP_MAX_BYTES,
  documentBackupHealthResponse,
  documentBackupIdentity,
  sameDocumentBackup,
  type DocumentBackupHealth,
  type DocumentBackupKit,
} from "@/lib/demo-statement/document-backup-contract";

import { supportedIssuanceFiles } from "./document-input";

const recoveredExtensions: Readonly<Record<string, string>> =
  issuanceFileExtensions;

type Props = {
  reference: string;
  fileSha256: string;
  file?: File;
  available: boolean;
  historyDisclosure?: {
    actionClassName: string;
    renderActions: (backupAction: ReactNode, backupOpen: boolean) => ReactNode;
  };
};

type PreparedBackup = {
  kit: DocumentBackupKit;
  ciphertext: Uint8Array<ArrayBuffer>;
};

const copyStatus = {
  verified: "Verified",
  unavailable: "Unavailable",
  unchecked: "Unchecked",
};

const checkTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

async function readBackupHealth(response: Response) {
  const result = documentBackupHealthResponse.safeParse(await response.json());
  if (!result.success) {
    throw new Error("SignuDoc could not confirm the backup status. Try again.");
  }
  return result.data.backup;
}

function downloadFile(filename: string, file: Blob) {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function BackupDisclosure({
  reference,
  historyDisclosure,
  onOpen,
  children,
}: Pick<Props, "reference" | "historyDisclosure"> & {
  onOpen: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();

  if (!historyDisclosure) {
    return (
      <details
        className="rounded-md border px-4 py-3 text-sm"
        onToggle={(event) => {
          if (event.currentTarget.open) onOpen();
        }}
      >
        <summary className="cursor-pointer font-medium">
          Encrypted IPFS backup
        </summary>
        {children}
      </details>
    );
  }

  return (
    <>
      {historyDisclosure.renderActions(
        <Button
          aria-controls={panelId}
          aria-expanded={open}
          aria-label={`Encrypted IPFS backup for ${reference}`}
          className={historyDisclosure.actionClassName}
          onClick={() => {
            setOpen(!open);
            if (!open) onOpen();
          }}
          size="sm"
          type="button"
          variant="ghost"
        >
          Encrypted IPFS backup
          <ChevronDown
            aria-hidden="true"
            className={`hidden size-4 @md:block ${open ? "rotate-180" : ""}`}
          />
        </Button>,
        open,
      )}
      <div
        id={panelId}
        hidden={!open}
        className="rounded-b-xl border-t border-(--border) px-3 pt-0 pb-3 text-sm @md:px-4"
      >
        {children}
      </div>
    </>
  );
}

export function IssuedDocumentBackup(props: Props) {
  return (
    <DocumentBackupPanel
      key={`${props.reference}:${props.fileSha256}`}
      {...props}
    />
  );
}

function DocumentBackupPanel({
  reference,
  fileSha256,
  file,
  available,
  historyDisclosure,
}: Props) {
  const [original, setOriginal] = useState<File>();
  const [kitFile, setKitFile] = useState<File>();
  const [prepared, setPrepared] = useState<PreparedBackup>();
  const [kitDownloaded, setKitDownloaded] = useState(false);
  const [savedThisSession, setSavedThisSession] = useState(false);
  const [recovered, setRecovered] = useState<Blob>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [backupHealth, setBackupHealth] =
    useState<DocumentBackupHealth | null>();
  const [healthLoading, setHealthLoading] = useState(false);
  const [healthError, setHealthError] = useState("");
  const active = useRef<AbortController | null>(null);
  const healthRead = useRef<AbortController | null>(null);
  const source = original ?? file;
  const sourceTooLarge = !!source && source.size > DOCUMENT_MAX_PDF_BYTES;

  useEffect(() => {
    const cancel = () => {
      active.current?.abort();
      healthRead.current?.abort();
    };
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, []);

  async function run(action: (signal: AbortSignal) => Promise<void>) {
    if (active.current || !available) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await action(controller.signal);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setError(
          failure instanceof Error
            ? failure.message
            : "The encrypted backup could not be checked.",
        );
      }
    } finally {
      active.current = null;
      setBusy(false);
    }
  }

  async function requestBackup(
    signal: AbortSignal,
    body?: Record<string, string>,
  ) {
    const response = await fetch(
      `/api/workspace/documents/${encodeURIComponent(reference)}/backup`,
      {
        ...(body && {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        cache: "no-store",
        credentials: "same-origin",
        signal,
      },
    );
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(
        typeof result.error === "string"
          ? result.error
          : "SignuDoc could not check the encrypted backup. Try again.",
      );
    }
    return response;
  }

  async function loadBackupHealth() {
    healthRead.current?.abort();
    const controller = new AbortController();
    healthRead.current = controller;
    setHealthLoading(true);
    setHealthError("");
    try {
      const health = await readBackupHealth(
        await requestBackup(controller.signal),
      );
      controller.signal.throwIfAborted();
      setBackupHealth(health);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setHealthError(
          failure instanceof Error
            ? failure.message
            : "SignuDoc could not load the backup status. Try again.",
        );
      }
    } finally {
      if (healthRead.current === controller) {
        healthRead.current = null;
        setHealthLoading(false);
      }
    }
  }

  function checkBackup() {
    void run(async (signal) => {
      healthRead.current?.abort();
      setHealthError("");
      const health = await readBackupHealth(
        await requestBackup(signal, { action: "check", fileSha256 }),
      );
      signal.throwIfAborted();
      setBackupHealth(health);
    });
  }

  function prepare(saved = false) {
    if (!source || (saved && !kitFile)) return;
    void run(async (signal) => {
      setPrepared(undefined);
      setSavedThisSession(false);
      setKitDownloaded(false);
      const previous =
        saved && kitFile
          ? await readDocumentRecoveryKit(kitFile, reference, fileSha256)
          : undefined;
      const encrypted = await encryptIssuedDocument(
        source,
        fileSha256,
        previous,
      );
      signal.throwIfAborted();
      const { ciphertext, recoveryKey, nonce, ciphertextSha256 } = encrypted;
      let kit = previous;
      if (!kit) {
        const response = await requestBackup(signal, {
          action: "prepare",
          ciphertext: archiveBase64(ciphertext),
          ciphertextSha256,
          fileSha256,
        });
        const result = documentBackupIdentity.safeParse(await response.json());
        if (
          !result.success ||
          result.data.ciphertextSha256 !== ciphertextSha256 ||
          result.data.fileSha256 !== fileSha256
        ) {
          throw new Error(
            "SignuDoc could not confirm this backup’s IPFS address.",
          );
        }
        kit = {
          ...result.data,
          schema: "signudoc-document-recovery-v1",
          reference,
          recoveryKey,
          nonce,
        };
      }
      signal.throwIfAborted();
      setPrepared({ kit, ciphertext });
      setKitDownloaded(Boolean(previous));
    });
  }

  function save() {
    if (!prepared || !kitDownloaded) return;
    void run(async (signal) => {
      const { kit, ciphertext } = prepared;
      const response = await requestBackup(signal, {
        action: "save",
        cid: kit.cid,
        ciphertext: archiveBase64(ciphertext),
        ciphertextSha256: kit.ciphertextSha256,
        fileSha256,
      });
      const result = documentBackupIdentity.safeParse(await response.json());
      if (!result.success || !sameDocumentBackup(result.data, kit)) {
        throw new Error("SignuDoc could not confirm this encrypted backup.");
      }
      signal.throwIfAborted();
      setSavedThisSession(true);
      setMessage("Encrypted backup saved and read back from IPFS.");
      void loadBackupHealth();
    });
  }

  function saveSignedReceipt() {
    void run(async (signal) => {
      const response = await fetch(
        `/api/verify/statement/${encodeURIComponent(reference)}`,
        { cache: "no-store", redirect: "error", signal },
      );
      if (!response.ok) throw new Error("The signed receipt is unavailable.");
      const bytes = await readBoundedBytes(response, 64 * 1024);
      const receipt = JSON.parse(new TextDecoder().decode(bytes));
      if (
        typeof receipt?.key !== "string" ||
        receipt.proof?.reference !== reference ||
        receipt.proof.fileSha256 !== fileSha256 ||
        !receipt.anchor
      ) {
        throw new Error(
          "The signed receipt could not be matched to this file.",
        );
      }
      signal.throwIfAborted();
      downloadFile(
        `${reference}-signed-receipt.json`,
        new Blob([bytes], { type: "application/json" }),
      );
      setMessage("Signed receipt downloaded.");
    });
  }

  function recover() {
    if (!kitFile && !prepared) return;
    void run(async (signal) => {
      setRecovered(undefined);
      const kit = kitFile
        ? await readDocumentRecoveryKit(kitFile, reference, fileSha256)
        : prepared?.kit;
      if (!kit) return;
      const response = await requestBackup(signal, {
        action: "recover",
        cid: kit.cid,
        ciphertextSha256: kit.ciphertextSha256,
        fileSha256,
      });
      const receiptSha256 = response.headers.get("x-signudoc-file-sha256");
      if (receiptSha256 !== fileSha256) {
        throw new Error(
          "SignuDoc could not confirm the issued receipt’s fingerprint.",
        );
      }
      const ciphertext = await readBoundedBytes(
        response,
        DOCUMENT_BACKUP_MAX_BYTES,
      );
      const recoveredFile = await recoverIssuedDocument(
        ciphertext,
        kit,
        receiptSha256,
      );
      signal.throwIfAborted();
      setRecovered(recoveredFile);
      setMessage(
        "The recovered file matches the issued document’s fingerprint.",
      );
    });
  }

  return (
    <BackupDisclosure
      reference={reference}
      historyDisclosure={historyDisclosure}
      onOpen={() => {
        if (available && !active.current) {
          void loadBackupHealth();
        }
      }}
    >
      {!available ? (
        <p className="mt-2 text-muted-foreground">
          Encrypted IPFS backup is unavailable in this workspace. Keep your
          original file.
        </p>
      ) : (
        <div className="mt-3 space-y-3">
          <p className="text-muted-foreground">
            Your browser encrypts files up to 2 MiB before sending them to IPFS.
            The recovery kit contains the key to open the backup. Keep the kit
            in an encrypted or password-protected place you control.
          </p>
          <section
            aria-label="Backup health"
            className="space-y-2 rounded-md border p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-medium">Backup health</h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || healthLoading || backupHealth === null}
                onClick={checkBackup}
              >
                Check backup
              </Button>
            </div>
            <div aria-live="polite" className="space-y-2">
              {healthLoading && (
                <p className="text-muted-foreground">Loading backup status…</p>
              )}
              {backupHealth === null && !healthLoading && !savedThisSession && (
                <p className="text-muted-foreground">
                  No encrypted backup saved yet.
                </p>
              )}
              {backupHealth && (
                <>
                  <p>
                    {backupHealth.verifiedCopies} of{" "}
                    {backupHealth.copies.length} configured{" "}
                    {backupHealth.copies.length === 1 ? "copy" : "copies"}{" "}
                    verified
                  </p>
                  <ul className="space-y-2">
                    {backupHealth.copies.map((copy) => (
                      <li
                        key={copy.role}
                        className="flex flex-wrap justify-between gap-x-3"
                      >
                        <span className="break-words">
                          {copy.role === "primary" ? "Primary" : "Replica"} (
                          {copy.provider})
                        </span>
                        <span>{copyStatus[copy.status]}</span>
                        <span className="w-full text-xs text-muted-foreground">
                          {copy.checkedAt ? (
                            <>
                              Last checked{" "}
                              <time dateTime={copy.checkedAt}>
                                {checkTime.format(new Date(copy.checkedAt))}
                              </time>
                            </>
                          ) : (
                            "Never checked"
                          )}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="break-words text-muted-foreground">
                    <span className="font-medium">Retention owner</span> ·{" "}
                    {backupHealth.retentionOwner}
                  </p>
                </>
              )}
              {healthError && (
                <p role="alert" className="text-destructive">
                  {healthError}
                </p>
              )}
            </div>
          </section>
          <fieldset
            disabled={busy}
            className="min-w-0 space-y-4"
            aria-busy={busy}
          >
            <div className="space-y-2">
              {!file && (
                <label className="block space-y-1">
                  <span className="block font-medium">Original file</span>
                  <input
                    className="block max-w-full"
                    type="file"
                    accept={supportedIssuanceFiles}
                    onChange={(event) => {
                      setOriginal(event.target.files?.[0]);
                      setPrepared(undefined);
                      setSavedThisSession(false);
                      setKitDownloaded(false);
                      setMessage("");
                      setError("");
                    }}
                  />
                </label>
              )}
              {sourceTooLarge && (
                <p role="status">
                  This file exceeds the 2 MiB backup limit. Keep the original
                  file in your own storage.
                </p>
              )}
              {!prepared && (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!source || sourceTooLarge || busy}
                  onClick={() => prepare()}
                >
                  Prepare backup
                </Button>
              )}
              {prepared && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      downloadFile(
                        `${reference}-recovery.json`,
                        new Blob([JSON.stringify(prepared.kit, null, 2)], {
                          type: "application/json",
                        }),
                      );
                      setKitDownloaded(true);
                    }}
                  >
                    Download recovery kit
                  </Button>
                  {!savedThisSession && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !kitDownloaded}
                      onClick={save}
                    >
                      Save encrypted backup
                    </Button>
                  )}
                </div>
              )}
              {prepared && !kitDownloaded && (
                <p className="text-muted-foreground">
                  Download and store the recovery kit before saving the backup.
                </p>
              )}
            </div>

            <div className="space-y-2 border-t pt-3">
              <label className="block space-y-1">
                <span className="block font-medium">Recovery kit</span>
                <input
                  className="block max-w-full"
                  type="file"
                  accept="application/json,.json"
                  onChange={(event) => {
                    setKitFile(event.target.files?.[0]);
                    setRecovered(undefined);
                    setMessage("");
                    setError("");
                  }}
                />
              </label>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={busy || (!kitFile && !savedThisSession)}
                  onClick={recover}
                >
                  Recover file
                </Button>
                {kitFile &&
                  source &&
                  !sourceTooLarge &&
                  !savedThisSession &&
                  !prepared && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => prepare(true)}
                    >
                      Resume backup
                    </Button>
                  )}
                {recovered && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() =>
                      downloadFile(
                        reference +
                          (recoveredExtensions[recovered.type] ?? ".bin"),
                        recovered,
                      )
                    }
                  >
                    Download recovered file
                  </Button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={saveSignedReceipt}
                >
                  Download signed receipt
                </Button>
                <p className="text-muted-foreground">
                  Keep the receipt with your recovery kit to verify the file
                  offline.
                </p>
              </div>
            </div>
          </fieldset>
          <div role="status">
            {busy ? "Checking encrypted backup…" : message}
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
      )}
    </BackupDisclosure>
  );
}
