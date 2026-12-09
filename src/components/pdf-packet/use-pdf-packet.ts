"use client";

import { useEffect, useRef, useState } from "react";

import {
  findImportRequestProblem,
  getPdfImportErrorMessage,
} from "@/lib/pdf-import-rules";
import type { PdfPacketManifestInput } from "@/lib/pdf-packet-manifest";
import {
  formatPageSelection,
  isEveryPageInOrder,
  parsePageSelection,
} from "@/lib/pdf-page-selection";
import {
  MAX_PACKET_DOCUMENTS,
  MAX_UPLOAD_SIZE_BYTES,
} from "@/lib/types/domain";

// The state behind the PDF packet composer: the files a sender has chosen,
// what checking each one found, the order, the names and the pages, and
// the one combined file made from them. The New envelope page and the
// public Combine PDFs tool both use it, so both make the same file.
//
// The PDF work itself (pdf-lib, pdf.js) is loaded only once a file is
// chosen, so neither page carries it until it is needed.

export type PacketDocumentStatus = "checking" | "problem" | "ready";

export type PacketDocument = {
  /** Can be read again: the file could not be read, not that it is bad. */
  canRetry: boolean;
  file: File;
  filename: string;
  id: string;
  /** Name, size and date: the same file chosen twice has the same key. */
  key: string;
  /** What the sender calls it. Becomes its bookmark. */
  name: string;
  pageCount: number | null;
  /** What the sender typed for its pages. Empty is every page. */
  pagesText: string;
  problem: string | null;
  signed: boolean;
  sizeBytes: number;
  status: PacketDocumentStatus;
  thumbnailUrl: string | null;
};

export type PacketNotice = {
  id: number;
  message: string;
  /** Danger: a file was refused. Warning: nothing wrong, nothing added. */
  tone: "danger" | "warning";
};

export type PacketDocumentView = PacketDocument & {
  /** Why this document stops the packet being made, if it does. */
  blocker: string | null;
  /** The pages chosen, when what was typed reads. */
  pages: number[] | null;
  pagesError: string | null;
};

export type PacketSummary = {
  /** Reasons the packet cannot be made yet, for the person to act on. */
  blockers: string[];
  canBuild: boolean;
  checkingCount: number;
  documentCount: number;
  /** One whole file goes up as it is; anything else is combined. */
  output: "combined" | "original" | null;
  /** Pages in the result, counting only documents that are ready. */
  pageCount: number;
  sizeBytes: number;
};

export type BuiltPacket =
  | {
      file: File;
      kind: "original";
      manifest: null;
      pageCount: number;
      sha256: null;
    }
  | {
      documents: { firstPage: number; lastPage: number; name: string }[];
      file: File;
      kind: "combined";
      manifest: PdfPacketManifestInput;
      pageCount: number;
      sha256: string | null;
    };

export class PacketBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PacketBuildError";
  }
}

const SIGNED_IN_COMBINATION_MESSAGE =
  "Already digitally signed. Combining would break its signature: send it in an envelope of its own.";

/** An id for a row in the list. crypto.randomUUID needs HTTPS or localhost. */
function newId(): string {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function fileKey(file: File): string {
  return `${file.name}\u0000${String(file.size)}\u0000${String(file.lastModified)}`;
}

/** "agreement_final-v2.pdf" reads as "agreement final v2". */
export function nameFromFilename(filename: string): string {
  const name = filename
    .replace(/\.pdf$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return name
    ? `${name.charAt(0).toUpperCase()}${name.slice(1, 120)}`
    : "Document";
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * What the list shows for each document and whether the packet can be made,
 * worked out from the documents alone.
 */
export function describePacket(documents: readonly PacketDocument[]): {
  summary: PacketSummary;
  views: PacketDocumentView[];
} {
  const selections = documents.map((document) =>
    document.status === "ready" && document.pageCount
      ? parsePageSelection(document.pagesText, document.pageCount)
      : null,
  );
  const allReadable =
    documents.length > 0 &&
    documents.every(
      (document, index) =>
        document.status === "ready" && selections[index]?.ok === true,
    );
  const firstSelection = selections[0];
  const output: PacketSummary["output"] =
    documents.length === 0
      ? null
      : documents.length === 1 &&
          documents[0]!.pageCount &&
          firstSelection?.ok &&
          isEveryPageInOrder(firstSelection.pages, documents[0]!.pageCount)
        ? "original"
        : "combined";
  const views = documents.map((document, index): PacketDocumentView => {
    const selection = selections[index];
    const pages = selection?.ok ? selection.pages : null;
    const pagesError = selection && !selection.ok ? selection.message : null;
    const blocker =
      document.status === "problem"
        ? document.problem
        : pagesError
          ? pagesError
          : document.status === "ready" &&
              document.signed &&
              output === "combined"
            ? SIGNED_IN_COMBINATION_MESSAGE
            : null;

    return { ...document, blocker, pages, pagesError };
  });
  const checkingCount = documents.filter(
    (document) => document.status === "checking",
  ).length;
  const blockers = views
    .filter((view) => view.blocker)
    .map((view) => `${view.name}: ${view.blocker!}`);
  const pageCount = views.reduce(
    (total, view) => total + (view.pages?.length ?? 0),
    0,
  );
  const sizeBytes = documents.reduce(
    (total, document) => total + document.sizeBytes,
    0,
  );

  return {
    summary: {
      blockers,
      canBuild: allReadable && blockers.length === 0 && checkingCount === 0,
      checkingCount,
      documentCount: documents.length,
      output,
      pageCount,
      sizeBytes,
    },
    views,
  };
}

type UsePdfPacketOptions = {
  /** Nothing may change while the packet is being sent. */
  locked?: boolean;
};

export function usePdfPacket({ locked = false }: UsePdfPacketOptions = {}) {
  const [documents, setDocuments] = useState<PacketDocument[]>([]);
  const [notices, setNotices] = useState<PacketNotice[]>([]);
  const [announcement, setAnnouncement] = useState("");
  // Written only by event handlers and the work they start, never read
  // while rendering.
  const liveIdsRef = useRef(new Set<string>());
  const keysRef = useRef(new Map<string, string>());
  // The SHA-256 of each file's content, once read: the same file chosen
  // again, under another name or date, is still the same file.
  const hashesRef = useRef(new Map<string, string>());
  const thumbnailsRef = useRef(
    new Map<string, { blob: Promise<Blob | null>; url: string | null }>(),
  );
  const workQueueRef = useRef<Promise<void>>(Promise.resolve());
  const builtRef = useRef<{ key: string; packet: BuiltPacket } | null>(null);
  const noticeIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const thumbnails = thumbnailsRef.current;

    return () => {
      mountedRef.current = false;

      for (const thumbnail of thumbnails.values()) {
        if (thumbnail.url) {
          URL.revokeObjectURL(thumbnail.url);
        }
      }

      thumbnails.clear();
    };
  }, []);

  const { summary, views } = describePacket(documents);

  function patchDocument(id: string, patch: Partial<PacketDocument>) {
    if (!mountedRef.current || !liveIdsRef.current.has(id)) {
      return;
    }

    setDocuments((current) =>
      current.map((document) =>
        document.id === id ? { ...document, ...patch } : document,
      ),
    );
  }

  function addNotice(message: string, tone: PacketNotice["tone"] = "danger") {
    noticeIdRef.current += 1;
    const notice = { id: noticeIdRef.current, message, tone };

    setNotices((current) => [...current.slice(-3), notice]);
  }

  function dismissNotice(id: number) {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }

  // Files are checked one at a time, in the order they were added: a
  // dozen large PDFs parsed at once would stall the page.
  function enqueue(task: () => Promise<void>) {
    workQueueRef.current = workQueueRef.current
      .then(task, task)
      .catch(() => undefined);
  }

  async function inspectNow(document: PacketDocument) {
    if (!liveIdsRef.current.has(document.id)) {
      return;
    }

    let bytes: Uint8Array;

    try {
      bytes = new Uint8Array(await document.file.arrayBuffer());
    } catch {
      patchDocument(document.id, {
        canRetry: true,
        problem:
          "This file could not be read. It may have been moved or changed; choose it again.",
        status: "problem",
      });
      return;
    }

    const { inspectPacketSource, sha256Hex } = await import("@/lib/pdf-packet");
    const hash = await sha256Hex(bytes);

    if (!liveIdsRef.current.has(document.id)) {
      return;
    }

    if (hash && [...hashesRef.current.values()].includes(hash)) {
      forget(document.id);
      setDocuments((current) =>
        current.filter((entry) => entry.id !== document.id),
      );
      addNotice(
        `“${document.filename}” is already in the list. To use other pages of it, choose them on that row.`,
        "warning",
      );
      setAnnouncement(`${document.name} was already in the list.`);
      return;
    }

    if (hash) {
      hashesRef.current.set(document.id, hash);
    }

    const inspection = await inspectPacketSource({
      bytes,
      contentType: document.file.type,
      filename: document.filename,
    }).catch(() => null);

    if (!inspection || !inspection.ok) {
      patchDocument(document.id, {
        canRetry: false,
        problem:
          inspection?.problem.message ??
          getPdfImportErrorMessage("unreadable_pdf"),
        status: "problem",
      });
      setAnnouncement(`${document.name} can't be used.`);
      return;
    }

    if (!liveIdsRef.current.has(document.id)) {
      return;
    }

    // The editor draws pages with pdf.js. The first page drawn small is
    // the row's picture and, later, the dashboard's.
    const [{ renderPdfThumbnail }, { assertPdfPreviewRenderable }] =
      await Promise.all([
        import("@/lib/pdf-thumbnail"),
        import("@/lib/pdfjs-client"),
      ]);
    const thumbnail = renderPdfThumbnail(bytes).catch(() => null);

    thumbnailsRef.current.set(document.id, { blob: thumbnail, url: null });

    const blob = await thumbnail;

    if (!liveIdsRef.current.has(document.id)) {
      return;
    }

    // No picture is not in itself a problem, as it never was for a single
    // upload. A file pdf.js cannot draw at all is refused, as the single
    // upload refused it before sending.
    if (!blob) {
      const renderable = await assertPdfPreviewRenderable(bytes).then(
        () => true,
        () => false,
      );

      if (!renderable) {
        patchDocument(document.id, {
          canRetry: false,
          problem:
            "We couldn't render this PDF in the editor. Please export it as a standard PDF and try again.",
          status: "problem",
        });
        return;
      }
    }

    const url = blob ? URL.createObjectURL(blob) : null;
    const entry = thumbnailsRef.current.get(document.id);

    if (entry && liveIdsRef.current.has(document.id)) {
      entry.url = url;
    } else if (url) {
      URL.revokeObjectURL(url);
    }

    patchDocument(document.id, {
      canRetry: false,
      pageCount: inspection.pageCount,
      problem: null,
      signed: inspection.signed,
      status: "ready",
      thumbnailUrl: url,
    });
    setAnnouncement(
      `${document.name} is ready, ${plural(inspection.pageCount, "page")}.`,
    );
  }

  function inspect(document: PacketDocument) {
    enqueue(async () => {
      try {
        await inspectNow(document);
      } catch {
        // A part of the page that failed to load, most likely: the file
        // may be fine, so it can be checked again.
        patchDocument(document.id, {
          canRetry: true,
          problem: "This file could not be checked. Try again.",
          status: "problem",
        });
      }
    });
  }

  function addFiles(files: Iterable<File>) {
    if (locked) {
      return;
    }

    const added: PacketDocument[] = [];
    let count = liveIdsRef.current.size;

    for (const file of files) {
      const key = fileKey(file);

      if ([...keysRef.current.values()].includes(key)) {
        addNotice(`“${file.name}” is already in the list.`, "warning");
        continue;
      }

      const requestProblem = findImportRequestProblem({
        contentType: file.type,
        filename: file.name,
        maxSizeBytes: MAX_UPLOAD_SIZE_BYTES,
        sizeBytes: file.size,
      });

      if (requestProblem) {
        addNotice(
          `“${file.name}” was not added. ${getPdfImportErrorMessage(requestProblem)}`,
        );
        continue;
      }

      if (count >= MAX_PACKET_DOCUMENTS) {
        addNotice(
          `“${file.name}” was not added: one envelope can combine up to ${String(MAX_PACKET_DOCUMENTS)} PDFs.`,
        );
        continue;
      }

      const document: PacketDocument = {
        canRetry: false,
        file,
        filename: file.name,
        id: newId(),
        key,
        name: nameFromFilename(file.name),
        pageCount: null,
        pagesText: "",
        problem: null,
        signed: false,
        sizeBytes: file.size,
        status: "checking",
        thumbnailUrl: null,
      };

      count += 1;
      liveIdsRef.current.add(document.id);
      keysRef.current.set(document.id, key);
      added.push(document);
    }

    if (added.length === 0) {
      return;
    }

    setDocuments((current) => [...current, ...added]);
    setAnnouncement(
      added.length === 1
        ? `Added ${added[0]!.name}. Checking it.`
        : `Added ${plural(added.length, "file")}. Checking them.`,
    );

    for (const document of added) {
      inspect(document);
    }
  }

  function forget(id: string) {
    liveIdsRef.current.delete(id);
    keysRef.current.delete(id);
    hashesRef.current.delete(id);

    const thumbnail = thumbnailsRef.current.get(id);

    if (thumbnail?.url) {
      URL.revokeObjectURL(thumbnail.url);
    }

    thumbnailsRef.current.delete(id);
  }

  function remove(id: string) {
    if (locked) {
      return;
    }

    const document = documents.find((entry) => entry.id === id);

    forget(id);
    setDocuments((current) => current.filter((entry) => entry.id !== id));

    if (document) {
      setAnnouncement(`Removed ${document.name}.`);
    }
  }

  function clear() {
    for (const id of [...liveIdsRef.current]) {
      forget(id);
    }

    setDocuments([]);
    setNotices([]);
  }

  function moveTo(id: string, targetIndex: number) {
    if (locked) {
      return;
    }

    const index = documents.findIndex((document) => document.id === id);

    if (index === -1 || targetIndex < 0 || targetIndex >= documents.length) {
      return;
    }

    const document = documents[index]!;

    setDocuments((current) => {
      const from = current.findIndex((entry) => entry.id === id);

      if (from === -1 || targetIndex >= current.length) {
        return current;
      }

      const next = [...current];
      const [moved] = next.splice(from, 1);

      next.splice(targetIndex, 0, moved!);

      return next;
    });
    setAnnouncement(
      `${document.name} moved to position ${String(targetIndex + 1)} of ${String(documents.length)}.`,
    );
  }

  function move(id: string, offset: -1 | 1) {
    const index = documents.findIndex((document) => document.id === id);

    if (index !== -1) {
      moveTo(id, index + offset);
    }
  }

  function rename(id: string, name: string) {
    if (!locked) {
      patchDocument(id, { name: name.slice(0, 120) });
    }
  }

  function setPagesText(id: string, pagesText: string) {
    if (!locked) {
      patchDocument(id, { pagesText: pagesText.slice(0, 500) });
    }
  }

  function retry(id: string) {
    const document = documents.find((entry) => entry.id === id);

    if (locked || !document || !document.canRetry) {
      return;
    }

    patchDocument(id, { canRetry: false, problem: null, status: "checking" });
    inspect(document);
  }

  /**
   * The file to send: the one PDF exactly as chosen, or the documents
   * combined. Combining happens once for a given set of choices; asking
   * again, after a failed upload say, returns the same file.
   */
  async function build(title: string): Promise<BuiltPacket> {
    const { summary: current, views: currentViews } = describePacket(documents);

    if (!current.canBuild || !current.output) {
      throw new PacketBuildError(
        current.blockers[0] ??
          (current.checkingCount > 0
            ? "Still checking the files. Try again in a moment."
            : "Add a PDF first."),
      );
    }

    const buildKey = JSON.stringify([
      title.trim(),
      currentViews.map((view) => [view.key, view.name.trim(), view.pages]),
    ]);

    if (builtRef.current?.key === buildKey) {
      return builtRef.current.packet;
    }

    let packet: BuiltPacket;

    if (current.output === "original") {
      const only = currentViews[0]!;

      packet = {
        file: only.file,
        kind: "original",
        manifest: null,
        pageCount: only.pageCount ?? 0,
        sha256: null,
      };
    } else {
      const { buildPacketFileName, combinePdfPacket, sha256Hex } =
        await import("@/lib/pdf-packet");
      const parts: { bytes: Uint8Array; name: string; pages: number[] }[] = [];
      const manifestDocuments: PdfPacketManifestInput["documents"] = [];

      for (const view of currentViews) {
        let bytes: Uint8Array;

        try {
          bytes = new Uint8Array(await view.file.arrayBuffer());
        } catch {
          throw new PacketBuildError(
            `${view.name} can no longer be read. Remove it and add it again.`,
          );
        }

        const name = view.name.trim() || nameFromFilename(view.filename);

        parts.push({ bytes, name, pages: view.pages ?? [] });
        manifestDocuments.push({
          filename: view.filename,
          name,
          pages: formatPageSelection(view.pages ?? []),
          sha256: await sha256Hex(bytes),
          sourcePageCount: view.pageCount ?? 0,
        });
      }

      const combined = await combinePdfPacket(parts, {
        title: title.trim() || parts.map((part) => part.name).join(" + "),
      }).catch((error: unknown) => {
        throw new PacketBuildError(
          error instanceof Error
            ? error.message
            : "These PDFs could not be combined.",
        );
      });
      const file = new File(
        [combined.bytes as Uint8Array<ArrayBuffer>],
        buildPacketFileName(parts.map((part) => part.name)),
        { lastModified: Date.now(), type: "application/pdf" },
      );

      packet = {
        documents: combined.documents,
        file,
        kind: "combined",
        manifest: { documents: manifestDocuments, version: 1 },
        pageCount: combined.pageCount,
        sha256: await sha256Hex(combined.bytes),
      };
    }

    builtRef.current = { key: buildKey, packet };

    return packet;
  }

  /** The first page as a small picture, for the dashboard card. */
  async function thumbnailFor(packet: BuiltPacket): Promise<Blob | null> {
    const [first] = describePacket(documents).views;

    if (first && first.pages?.[0] === 1) {
      return (await thumbnailsRef.current.get(first.id)?.blob) ?? null;
    }

    try {
      const { renderPdfThumbnail } = await import("@/lib/pdf-thumbnail");

      return await renderPdfThumbnail(
        new Uint8Array(await packet.file.arrayBuffer()),
      );
    } catch {
      return null;
    }
  }

  return {
    addFiles,
    announcement,
    build,
    clear,
    dismissNotice,
    documents: views,
    move,
    moveTo,
    notices,
    remove,
    rename,
    retry,
    setPagesText,
    summary,
    thumbnailFor,
  };
}

export type PdfPacketState = ReturnType<typeof usePdfPacket>;
