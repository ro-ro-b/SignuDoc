"use client";

import {
  ArrowDownIcon,
  ArrowUpIcon,
  CircleAlertIcon,
  FileTextIcon,
  GripVerticalIcon,
  LayersIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import {
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import { cn } from "@/lib/cn";
import { formatUploadLimit } from "@/lib/pdf-import-rules";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";
import type { PacketDocumentView, PdfPacketState } from "./use-pdf-packet";

// The list of PDFs that become one document: choose or drop several, put
// them in order, name them, pick pages, see what will be made. Used by the
// New envelope page and the public Combine PDFs tool.

const ROW_DRAG_TYPE = "application/x-signudoc-packet-document";

export function formatFileSize(sizeInBytes: number): string {
  const sizeInMegabytes = sizeInBytes / (1024 * 1024);

  if (sizeInMegabytes >= 1) {
    return `${sizeInMegabytes.toFixed(1)} MB`;
  }

  return `${String(Math.max(1, Math.round(sizeInBytes / 1024)))} KB`;
}

function pageWord(count: number): string {
  return count === 1 ? "1 page" : `${String(count)} pages`;
}

/** "7-page", as in "a 7-page PDF". */
function pageAdjective(count: number): string {
  return `${String(count)}-page`;
}

/** True for a drag that carries files from the computer. */
export function isFileDrag(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

type PdfPacketComposerProps = {
  /** Shown over the drop area while the packet is being made or sent. */
  busy?: { detail: string; label: string } | null;
  /** Nothing may change: the packet is being sent. */
  locked?: boolean;
  packet: PdfPacketState;
  /** Envelope: signers will see it. Tool: it is only downloaded. */
  purpose: "download" | "envelope";
};

export function PdfPacketComposer({
  busy = null,
  locked = false,
  packet,
  purpose,
}: PdfPacketComposerProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [isDragActive, setIsDragActive] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const limitsId = useId();
  const listHeadingId = useId();
  const { documents, summary } = packet;
  const hasDocuments = documents.length > 0;

  function openPicker() {
    if (!locked) {
      inputRef.current?.click();
    }
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    // Copied before the input is cleared: clearing empties its FileList.
    const files = Array.from(event.target.files ?? []);

    // Cleared so that choosing the same file again still counts as a change.
    event.target.value = "";
    packet.addFiles(files);
  }

  function handleDropzoneKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openPicker();
    }
  }

  function handleDropzoneDrop(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    setIsDragActive(false);

    if (!locked) {
      packet.addFiles(Array.from(event.dataTransfer.files));
    }
  }

  function focusControl(id: string) {
    window.requestAnimationFrame(() => {
      document.getElementById(id)?.focus();
    });
  }

  function handleMove(document: PacketDocumentView, offset: -1 | 1) {
    const index = documents.findIndex((entry) => entry.id === document.id);
    const target = index + offset;

    packet.move(document.id, offset);

    // Keeps the keyboard where it was: on the same button, or on the other
    // one when the document has reached an end of the list.
    const atStart = target === 0;
    const atEnd = target === documents.length - 1;

    focusControl(
      offset === -1
        ? atStart
          ? `${document.id}-down`
          : `${document.id}-up`
        : atEnd
          ? `${document.id}-up`
          : `${document.id}-down`,
    );
  }

  function handleRemove(document: PacketDocumentView) {
    const index = documents.findIndex((entry) => entry.id === document.id);
    const neighbour = documents[index + 1] ?? documents[index - 1];

    packet.remove(document.id);
    focusControl(neighbour ? `${neighbour.id}-remove` : `${limitsId}-zone`);
  }

  function handleRowDragStart(event: DragEvent<HTMLLIElement>, id: string) {
    if (locked) {
      event.preventDefault();
      return;
    }

    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(ROW_DRAG_TYPE, id);
    setDraggedId(id);
  }

  function handleRowDragOver(event: DragEvent<HTMLLIElement>, index: number) {
    if (!draggedId || isFileDrag(event)) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDropIndex(index);
  }

  function handleRowDrop(event: DragEvent<HTMLLIElement>, index: number) {
    const id = event.dataTransfer.getData(ROW_DRAG_TYPE) || draggedId;

    if (!id || isFileDrag(event)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    packet.moveTo(id, index);
    setDraggedId(null);
    setDropIndex(null);
  }

  const dropzoneTone = busy
    ? "border-(--accent) bg-(--accent-softer)"
    : isDragActive
      ? "border-(--accent) bg-(--accent-softer)"
      : "border-(--border-strong) bg-(--surface) hover:border-(--accent) hover:bg-(--accent-softer)";

  return (
    <div className="space-y-4">
      <input
        accept=".pdf,application/pdf"
        aria-label="Upload PDF"
        className="sr-only"
        disabled={locked}
        multiple
        onChange={handleInputChange}
        ref={inputRef}
        tabIndex={-1}
        type="file"
      />

      <div
        aria-busy={busy ? true : undefined}
        aria-describedby={limitsId}
        aria-disabled={locked || undefined}
        aria-label="Document upload dropzone"
        className={cn(
          "cursor-pointer rounded-[1.25rem] border-2 border-dashed text-center transition",
          hasDocuments && !busy
            ? "px-4 py-4 sm:px-6"
            : "px-6 py-10 sm:px-10 sm:py-12",
          dropzoneTone,
          locked && !busy ? "cursor-not-allowed opacity-60" : "",
        )}
        id={`${limitsId}-zone`}
        onClick={openPicker}
        onDragEnter={(event) => {
          if (isFileDrag(event) && !locked) {
            setIsDragActive(true);
          }
        }}
        onDragLeave={() => setIsDragActive(false)}
        onDragOver={(event) => {
          if (isFileDrag(event)) {
            event.preventDefault();
          }
        }}
        onDrop={handleDropzoneDrop}
        onKeyDown={handleDropzoneKeyDown}
        role="button"
        tabIndex={0}
      >
        {busy ? (
          <div className="mx-auto flex max-w-xl flex-col items-center gap-4">
            <div
              aria-label="Upload progress"
              className="h-2 w-full max-w-sm overflow-hidden rounded-full bg-white"
              role="progressbar"
            >
              <div className="h-full w-2/3 animate-pulse rounded-full bg-(--accent)" />
            </div>
            <div className="space-y-1.5">
              <p className="text-lg font-bold tracking-[-0.02em] text-(--fg)">
                {busy.label}
              </p>
              <p className="text-sm leading-6 text-(--secondary)">
                {busy.detail}
              </p>
            </div>
          </div>
        ) : hasDocuments ? (
          <div className="flex flex-col items-center justify-center gap-1 sm:flex-row sm:gap-3">
            <span className="inline-flex items-center gap-2 text-sm font-bold text-(--accent-ink)">
              <PlusIcon
                aria-hidden="true"
                className="size-4"
                strokeWidth={2.4}
              />
              Add more PDFs
            </span>
            <span className="text-[0.8125rem] text-(--tertiary)" id={limitsId}>
              Drop them here or click to browse · PDF only,{" "}
              {formatUploadLimit(MAX_UPLOAD_SIZE_BYTES)} max in total
            </span>
          </div>
        ) : (
          <div className="mx-auto flex max-w-xl flex-col items-center gap-4">
            <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-(--accent-soft) text-(--accent)">
              <UploadIcon
                aria-hidden="true"
                className="size-5"
                strokeWidth={2.2}
              />
            </span>
            <div className="space-y-1.5">
              <p className="text-lg font-bold tracking-[-0.02em] text-(--fg)">
                Drag and drop your PDF here
              </p>
              <p className="text-sm text-(--secondary)">
                or{" "}
                <span className="font-bold text-(--accent-ink) underline decoration-[rgb(var(--accent-rgb)/0.35)] underline-offset-4">
                  click to browse
                </span>
              </p>
            </div>
            <p
              className="max-w-sm text-[0.8125rem] font-medium leading-5 text-(--tertiary)"
              id={limitsId}
            >
              PDF only - {formatUploadLimit(MAX_UPLOAD_SIZE_BYTES)} max.{" "}
              {purpose === "envelope"
                ? "Add an agreement and its appendices together to combine them into one document."
                : "Choose two or more to combine them, in the order you set."}
            </p>
          </div>
        )}
      </div>

      {packet.notices.length > 0 ? (
        <ul className="space-y-2" role="alert">
          {packet.notices.map((notice) => (
            <li
              className={cn(
                "flex items-start justify-between gap-3 rounded-2xl px-5 py-3.5",
                notice.tone === "warning"
                  ? "bg-(--warning-soft) text-(--warning)"
                  : "bg-(--danger-soft) text-(--danger)",
              )}
              key={notice.id}
            >
              <p className="text-sm font-semibold leading-6">
                {notice.message}
              </p>
              <button
                aria-label="Dismiss this message"
                className="-mr-2 inline-flex size-8 shrink-0 items-center justify-center rounded-lg transition hover:bg-[rgba(28,29,43,0.06)]"
                onClick={() => packet.dismissNotice(notice.id)}
                type="button"
              >
                <XIcon aria-hidden="true" className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      {hasDocuments ? (
        <section aria-labelledby={listHeadingId} className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1">
            <h2
              className="text-[0.9375rem] font-extrabold text-(--fg)"
              id={listHeadingId}
            >
              {documents.length === 1
                ? "Document"
                : `Documents, in order (${String(documents.length)})`}
            </h2>
            <p className="text-[0.8125rem] font-semibold text-(--secondary)">
              {pageWord(summary.pageCount)}
              {" · "}
              {formatFileSize(summary.sizeBytes)} chosen
              {summary.checkingCount > 0
                ? ` · checking ${String(summary.checkingCount)}…`
                : ""}
            </p>
          </div>

          <ol className="space-y-2.5" onDragEnd={() => setDraggedId(null)}>
            {documents.map((document, index) => (
              <PacketDocumentRow
                canMoveDown={index < documents.length - 1}
                canMoveUp={index > 0}
                document={document}
                dragEnabled={!locked && documents.length > 1}
                isDragged={draggedId === document.id}
                isDropTarget={
                  draggedId !== null &&
                  dropIndex === index &&
                  draggedId !== document.id
                }
                key={document.id}
                locked={locked}
                onDragOver={(event) => handleRowDragOver(event, index)}
                onDragStart={(event) => handleRowDragStart(event, document.id)}
                onDrop={(event) => handleRowDrop(event, index)}
                onMove={(offset) => handleMove(document, offset)}
                onRemove={() => handleRemove(document)}
                onRename={(name) => packet.rename(document.id, name)}
                onRetry={() => packet.retry(document.id)}
                onSetPages={(text) => packet.setPagesText(document.id, text)}
                position={index + 1}
                total={documents.length}
              />
            ))}
          </ol>

          {summary.output === "combined" ? (
            <CombinedOutputNotice
              documentCount={documents.length}
              pageCount={summary.pageCount}
              purpose={purpose}
            />
          ) : null}
        </section>
      ) : null}

      <p aria-live="polite" className="sr-only">
        {packet.announcement}
      </p>
    </div>
  );
}

function CombinedOutputNotice({
  documentCount,
  pageCount,
  purpose,
}: {
  documentCount: number;
  pageCount: number;
  purpose: PdfPacketComposerProps["purpose"];
}) {
  const what =
    documentCount === 1
      ? "The pages you chose are copied, in that order,"
      : `These ${String(documentCount)} PDFs are joined, in this order,`;

  return (
    <div
      className="flex gap-3 rounded-2xl bg-(--accent-softer) px-4 py-3.5 sm:px-5"
      data-packet-output="combined"
    >
      <LayersIcon
        aria-hidden="true"
        className="mt-0.5 size-5 shrink-0 text-(--accent)"
        strokeWidth={2.2}
      />
      <div className="space-y-1 text-sm leading-6">
        <p className="font-bold text-(--accent-ink)">
          {purpose === "envelope"
            ? "One combined PDF, signed and sealed as one"
            : "One combined PDF, made on this device"}
        </p>
        <p className="text-(--secondary)">
          {purpose === "envelope"
            ? `${what} into a single ${pageAdjective(pageCount)} PDF in your browser before anything is uploaded. Every signer sees every page, and signing seals the whole PDF once, with one audit certificate. Bookmarks mark where each document starts. It is not a set of separate documents with different viewers: to keep a document from some signers, send it in an envelope of its own.`
            : `${what} into a single ${pageAdjective(pageCount)} PDF right here in your browser. Nothing is uploaded, and no account is needed. Bookmarks mark where each document starts.`}
        </p>
      </div>
    </div>
  );
}

type PacketDocumentRowProps = {
  canMoveDown: boolean;
  canMoveUp: boolean;
  document: PacketDocumentView;
  dragEnabled: boolean;
  isDragged: boolean;
  isDropTarget: boolean;
  locked: boolean;
  onDragOver: (event: DragEvent<HTMLLIElement>) => void;
  onDragStart: (event: DragEvent<HTMLLIElement>) => void;
  onDrop: (event: DragEvent<HTMLLIElement>) => void;
  onMove: (offset: -1 | 1) => void;
  onRemove: () => void;
  onRename: (name: string) => void;
  onRetry: () => void;
  onSetPages: (text: string) => void;
  position: number;
  total: number;
};

function PacketDocumentRow({
  canMoveDown,
  canMoveUp,
  document,
  dragEnabled,
  isDragged,
  isDropTarget,
  locked,
  onDragOver,
  onDragStart,
  onDrop,
  onMove,
  onRemove,
  onRename,
  onRetry,
  onSetPages,
  position,
  total,
}: PacketDocumentRowProps) {
  const [showPages, setShowPages] = useState(document.pagesText.length > 0);
  const nameId = useId();
  const pagesId = useId();
  const statusId = useId();
  const label = document.name.trim() || document.filename;
  const ready = document.status === "ready";
  const pagesChosen = document.pages?.length ?? null;

  return (
    <li
      aria-describedby={statusId}
      className={cn(
        "well relative flex flex-col gap-3 p-3 transition sm:flex-row sm:items-start sm:gap-4 sm:p-4",
        isDragged ? "opacity-50" : "",
        isDropTarget ? "ring-2 ring-(--accent)" : "",
        document.blocker ? "ring-1 ring-[rgba(180,35,24,0.35)]" : "",
      )}
      data-packet-document={document.filename}
      draggable={dragEnabled}
      onDragOver={onDragOver}
      onDragStart={onDragStart}
      onDrop={onDrop}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        {dragEnabled ? (
          <GripVerticalIcon
            aria-hidden="true"
            className="mt-6 hidden size-4 shrink-0 cursor-grab text-(--placeholder) sm:block"
          />
        ) : null}

        <span className="relative flex h-[4.25rem] w-[3.25rem] shrink-0 items-center justify-center">
          {document.thumbnailUrl ? (
            // A blob: URL drawn in this browser from the chosen file.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              alt=""
              className="max-h-full max-w-full rounded-[0.375rem] bg-white shadow-[0_1px_2px_rgba(28,29,43,0.08),0_4px_10px_rgba(28,29,43,0.10)] ring-1 ring-[rgba(28,29,43,0.06)]"
              src={document.thumbnailUrl}
            />
          ) : (
            <span className="inline-flex size-11 items-center justify-center rounded-xl bg-white text-(--accent)">
              {document.status === "checking" ? (
                <LoaderCircleIcon
                  aria-hidden="true"
                  className="size-5 animate-spin motion-reduce:animate-none"
                />
              ) : document.status === "problem" ? (
                <CircleAlertIcon
                  aria-hidden="true"
                  className="size-5 text-(--danger)"
                />
              ) : (
                <FileTextIcon aria-hidden="true" className="size-5" />
              )}
            </span>
          )}
          <span
            aria-label={`Position ${String(position)} of ${String(total)}`}
            className="absolute -left-1.5 -top-1.5 inline-flex size-6 items-center justify-center rounded-full bg-(--fg) text-[0.6875rem] font-bold text-white shadow-(--shadow-sm)"
          >
            {position}
          </span>
        </span>

        <div className="min-w-0 flex-1 space-y-1.5">
          <label className="sr-only" htmlFor={nameId}>
            Name for document {position}
          </label>
          <input
            className="min-h-10 w-full min-w-0 rounded-[0.625rem] border-[1.5px] border-transparent bg-white px-3 text-sm font-bold text-(--fg) outline-none transition hover:border-(--border-strong) focus-visible:border-(--accent) focus-visible:shadow-[0_0_0_3px_rgb(var(--accent-rgb)/0.16)] disabled:cursor-not-allowed disabled:text-(--secondary)"
            disabled={locked}
            id={nameId}
            maxLength={120}
            onChange={(event) => onRename(event.target.value)}
            value={document.name}
          />
          <p className="px-1 text-[0.8125rem] leading-5 text-(--tertiary)">
            <span className="block truncate">{document.filename}</span>
            <span className="block">
              {formatFileSize(document.sizeBytes)}
              {document.pageCount ? ` · ${pageWord(document.pageCount)}` : ""}
            </span>
          </p>

          <div className="px-1" id={statusId}>
            {document.status === "checking" ? (
              <p className="text-[0.8125rem] font-semibold text-(--secondary)">
                Checking this PDF…
              </p>
            ) : document.status === "problem" ? (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-[0.8125rem] font-semibold leading-5 text-(--danger)">
                  {document.problem}
                </p>
                {document.canRetry ? (
                  <button
                    className="btn-quiet min-h-8 px-2.5"
                    disabled={locked}
                    onClick={onRetry}
                    type="button"
                  >
                    <RefreshCwIcon aria-hidden="true" className="size-3.5" />
                    Try again
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="space-y-1.5">
                {document.blocker && !document.pagesError ? (
                  <p className="text-[0.8125rem] font-semibold leading-5 text-(--danger)">
                    {document.blocker}
                  </p>
                ) : null}
                {showPages ? (
                  <div className="grid gap-1 sm:max-w-xs">
                    <label
                      className="text-[0.8125rem] font-semibold text-(--secondary)"
                      htmlFor={pagesId}
                    >
                      Pages to include
                    </label>
                    <input
                      aria-describedby={`${pagesId}-help`}
                      aria-invalid={document.pagesError ? true : undefined}
                      autoComplete="off"
                      className="field-input min-h-10 py-2"
                      disabled={locked || !ready}
                      id={pagesId}
                      inputMode="text"
                      maxLength={500}
                      onChange={(event) => onSetPages(event.target.value)}
                      placeholder={`All ${String(document.pageCount ?? "")}, or e.g. 1-${String(document.pageCount ?? 1)}`}
                      value={document.pagesText}
                    />
                    <p
                      className={cn(
                        "text-xs leading-5",
                        document.pagesError
                          ? "font-semibold text-(--danger)"
                          : "text-(--tertiary)",
                      )}
                      id={`${pagesId}-help`}
                    >
                      {document.pagesError ??
                        (pagesChosen !== null &&
                        document.pageCount &&
                        pagesChosen !== document.pageCount
                          ? `${pageWord(pagesChosen)} of ${String(document.pageCount)}, in the order written.`
                          : "Leave empty for every page. Write pages in the order you want, like 3, 1-2.")}
                    </p>
                  </div>
                ) : (
                  <p className="flex flex-wrap items-center gap-x-2 text-[0.8125rem] text-(--secondary)">
                    <span>
                      {document.pageCount
                        ? `All ${pageWord(document.pageCount)} included`
                        : ""}
                    </span>
                    <button
                      className="font-bold text-(--accent-ink) underline decoration-[rgb(var(--accent-rgb)/0.35)] underline-offset-4 disabled:cursor-not-allowed disabled:opacity-50"
                      disabled={locked}
                      onClick={() => setShowPages(true)}
                      type="button"
                    >
                      Choose pages
                      <span className="sr-only"> of {label}</span>
                    </button>
                  </p>
                )}
                {document.signed && !document.blocker ? (
                  <p className="text-[0.8125rem] leading-5 text-(--secondary)">
                    Already digitally signed. Sent on its own it goes up
                    unchanged.
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-[rgba(28,29,43,0.06)] pt-3 sm:border-0 sm:pt-1.5">
        <button
          aria-label={`Move ${label} up`}
          className="btn-quiet min-h-10 flex-1 sm:flex-none"
          disabled={locked || !canMoveUp}
          id={`${document.id}-up`}
          onClick={() => onMove(-1)}
          type="button"
        >
          <ArrowUpIcon aria-hidden="true" className="size-4" />
          <span className="sm:sr-only">Up</span>
        </button>
        <button
          aria-label={`Move ${label} down`}
          className="btn-quiet min-h-10 flex-1 sm:flex-none"
          disabled={locked || !canMoveDown}
          id={`${document.id}-down`}
          onClick={() => onMove(1)}
          type="button"
        >
          <ArrowDownIcon aria-hidden="true" className="size-4" />
          <span className="sm:sr-only">Down</span>
        </button>
        <button
          aria-label={`Remove ${label}`}
          className="btn-quiet btn-quiet-danger min-h-10 flex-1 sm:flex-none"
          disabled={locked}
          id={`${document.id}-remove`}
          onClick={onRemove}
          type="button"
        >
          Remove
        </button>
      </div>
    </li>
  );
}
