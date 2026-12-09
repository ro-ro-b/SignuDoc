import type { TextContent } from "pdfjs-dist/types/src/display/api";
import type { VerifiedDeliveryFile } from "./browser.ts";

const imageSignatures = {
  png: { type: "image/png", magic: [137, 80, 78, 71, 13, 10, 26, 10] },
  jpg: { type: "image/jpeg", magic: [255, 216, 255] },
  jpeg: { type: "image/jpeg", magic: [255, 216, 255] },
  gif: { type: "image/gif", magic: [71, 73, 70, 56] },
} as const;
const textExtensions = ["txt", "md", "csv", "tsv", "json", "log"];

function fileExtension(filename: string) {
  return filename.toLowerCase().match(/\.([^.]+)$/)?.[1] ?? "";
}

export function canPreviewDelivery(filename: string) {
  const extension = fileExtension(filename);
  return (
    extension === "pdf" ||
    Object.hasOwn(imageSignatures, extension) ||
    textExtensions.includes(extension)
  );
}

export function deliveryPreviewContent({
  filename,
  bytes,
}: VerifiedDeliveryFile) {
  const extension = fileExtension(filename);
  if (
    extension === "pdf" &&
    /^%PDF-[12]\.\d[\r\n]/.test(new TextDecoder().decode(bytes.subarray(0, 10)))
  )
    return { kind: "pdf" } as const;
  if (Object.hasOwn(imageSignatures, extension)) {
    const image = imageSignatures[extension as keyof typeof imageSignatures];
    if (image.magic.every((byte, index) => bytes[index] === byte))
      return { kind: "image", type: image.type } as const;
  }
  if (textExtensions.includes(extension)) {
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // Text previews use textContent and can display spaces, tabs and newlines.
      const printable = text.replaceAll(/[\r\n\t]/g, "");
      if (!/\p{Cc}/u.test(printable)) return { kind: "text", text } as const;
    } catch {
      // Download other encodings as their original bytes.
    }
  }
  return null;
}

async function renderPdf(
  content: HTMLElement,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
) {
  const { loadPdfJsModule, PDF_JS_STANDARD_FONT_DATA_URL } =
    await import("../pdfjs-client.ts");
  const pdf = await loadPdfJsModule();
  if (signal.aborted) return;
  const task = pdf.getDocument({
    // PDF.js owns the buffer it receives. Retain the original for download.
    data: bytes.slice(),
    standardFontDataUrl: PDF_JS_STANDARD_FONT_DATA_URL,
    enableXfa: false,
    isEvalSupported: false,
    maxImageSize: 16_000_000,
    stopAtErrors: true,
  });
  const destroy = () => void task.destroy().catch(() => {});
  signal.addEventListener("abort", destroy, { once: true });
  try {
    const file = await task.promise;
    if (signal.aborted) return;
    const view = document.createElement("div");
    const controls = document.createElement("nav");
    controls.setAttribute("aria-label", "PDF pages");
    controls.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-block-end:12px";
    const previous = dialogButton("Previous page");
    const next = dialogButton("Next page");
    const position = document.createElement("span");
    position.setAttribute("aria-live", "polite");
    controls.append(previous, position, next);
    const transcript = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Read page text";
    summary.style.cssText = "cursor:pointer;min-height:32px";
    const text = document.createElement("pre");
    text.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
    transcript.append(summary, text);

    let currentPage = 1;
    async function page(number: number) {
      const pdfPage = await file.getPage(number);
      try {
        if (signal.aborted) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const scale = Math.min(2, 1280 / base.width, 1920 / base.height);
        const viewport = pdfPage.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        canvas.style.cssText =
          "display:block;max-width:100%;height:auto;margin:auto;background:white";
        canvas.setAttribute("role", "img");
        canvas.setAttribute(
          "aria-label",
          `PDF page ${number} of ${file.numPages}`,
        );

        // The canvas shows page appearance without a link, form or script layer.
        const readPageText: Promise<TextContent | null> = pdfPage
          .getTextContent()
          .catch(() => null);
        const [, pageText] = await Promise.all([
          pdfPage.render({ canvas, viewport }).promise,
          readPageText,
        ] as const);
        if (signal.aborted) return;
        const selectableText = pageText?.items
          .map((item) =>
            "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
          )
          .join("")
          .trim();
        text.textContent =
          selectableText || "This page has no selectable text.";
        view.replaceChildren(canvas);
        currentPage = number;
        position.textContent = `Page ${number} of ${file.numPages}`;
      } finally {
        pdfPage.cleanup();
      }
    }

    async function turnTo(number: number) {
      previous.disabled = next.disabled = true;
      try {
        await page(number);
      } catch {
        if (!signal.aborted)
          position.textContent = `Page ${number} could not be shown. Download the original to read it.`;
      } finally {
        previous.disabled = currentPage === 1;
        next.disabled = currentPage === file.numPages;
      }
    }

    await page(1);
    if (signal.aborted) return;
    previous.disabled = true;
    next.disabled = file.numPages === 1;
    previous.addEventListener("click", () => void turnTo(currentPage - 1));
    next.addEventListener("click", () => void turnTo(currentPage + 1));
    content.replaceChildren(
      ...(file.numPages > 1 ? [controls] : []),
      transcript,
      view,
    );
  } catch (error) {
    if (signal.aborted) return;
    signal.removeEventListener("abort", destroy);
    destroy();
    throw error;
  }
}

function dialogButton(label: string) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.style.cssText =
    "min-height:44px;padding:4px 12px;border:1px solid var(--border-strong);border-radius:8px;background:var(--paper);color:inherit";
  return button;
}

export function showDeliveryPreview(
  file: VerifiedDeliveryFile,
  trigger: HTMLElement | null,
) {
  const kind = deliveryPreviewContent(file);
  if (!kind || typeof HTMLDialogElement === "undefined") return false;

  const dialog = document.createElement("dialog");
  const header = document.createElement("header");
  const title = document.createElement("h2");
  const actions = document.createElement("div");
  const download = document.createElement("a");
  const close = dialogButton("Close");
  const content = document.createElement("div");
  const controller = new AbortController();
  const { signal } = controller;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const urls: string[] = [];
  const createUrl = (type: string) => {
    const url = URL.createObjectURL(new Blob([file.bytes], { type }));
    urls.push(url);
    return url;
  };
  const release = () => {
    controller.abort();
    urls.forEach((url) => URL.revokeObjectURL(url));
    dialog.remove();
  };
  const showFallback = () => {
    if (!signal.aborted) {
      status.textContent =
        "This file could not be previewed. Download the verified original to open it.";
      content.replaceChildren(status);
    }
  };

  try {
    title.id = "accepted-delivery-" + crypto.randomUUID();
    title.textContent = file.filename;
    title.style.cssText =
      "font-size:1.125rem;font-weight:600;margin:0;overflow-wrap:anywhere";
    dialog.setAttribute("aria-labelledby", title.id);
    dialog.style.cssText =
      "inset:0;margin:auto;width:min(960px,calc(100% - 24px));max-width:none;max-height:calc(100dvh - 24px);padding:0;overflow:auto;overscroll-behavior:contain;border:1px solid var(--border);border-radius:12px;box-shadow:var(--shadow-lift);background:var(--paper);color:var(--fg)";
    header.style.cssText =
      "position:sticky;top:0;z-index:1;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;background:var(--paper);border-bottom:1px solid var(--border);padding:12px 16px";
    actions.style.cssText =
      "display:flex;flex-wrap:wrap;align-items:center;gap:4px 16px";
    download.textContent = "Download original";
    download.download = file.filename;
    download.href = createUrl("application/octet-stream");
    download.style.cssText =
      "padding:6px 0;color:var(--accent-ink);text-decoration:underline";
    close.autofocus = true;
    close.addEventListener("click", () => dialog.close());
    actions.append(download, close);
    header.append(title, actions);
    content.style.cssText = "padding:16px;background:var(--surface)";
    dialog.append(header, content);
    dialog.addEventListener(
      "close",
      () => {
        release();
        if (trigger?.isConnected) trigger.focus();
      },
      { once: true },
    );
    window.addEventListener("popstate", () => dialog.close(), { signal });
    document.body.append(dialog);
    dialog.showModal();

    if (kind.kind === "pdf") {
      status.textContent = "Loading PDF preview…";
      content.append(status);
      void renderPdf(content, file.bytes, signal).catch(showFallback);
    } else if (kind.kind === "image") {
      const image = document.createElement("img");
      image.alt = file.filename;
      image.style.cssText =
        "display:block;max-width:100%;height:auto;margin:auto";
      image.src = createUrl(kind.type);
      status.textContent = "Loading image preview…";
      content.append(status);
      void image
        .decode()
        .then(() => {
          if (!signal.aborted) content.replaceChildren(image);
        })
        .catch(showFallback);
    } else {
      const text = document.createElement("pre");
      text.textContent = kind.text;
      text.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere";
      content.append(text);
    }
    return true;
  } catch (error) {
    release();
    throw error;
  }
}
