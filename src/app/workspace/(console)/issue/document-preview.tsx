import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  loadPdfJsModule,
  PDF_JS_STANDARD_FONT_DATA_URL,
} from "@/lib/pdfjs-client";

type PdfModule = Awaited<ReturnType<typeof loadPdfJsModule>>;
type Pdf = Awaited<ReturnType<PdfModule["getDocument"]>["promise"]>;
type PdfPage = Awaited<ReturnType<Pdf["getPage"]>>;

function PreviewPage({
  pdf,
  pageNumber,
  onReady,
}: {
  pdf: Pdf;
  pageNumber: number;
  onReady: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const reportReady = useEffectEvent(onReady);

  useEffect(() => {
    let active = true;
    let page: PdfPage | undefined;
    let task: ReturnType<PdfPage["render"]> | undefined;

    async function render() {
      try {
        page = await pdf.getPage(pageNumber);
        if (!active) {
          page.cleanup();
          return;
        }
        const canvas = canvasRef.current;
        if (!canvas) return;
        const original = page.getViewport({ scale: 1 });
        if (!(original.width > 0 && original.height > 0)) {
          throw new Error("Invalid page dimensions");
        }
        const scale = Math.min(
          2,
          1400 / original.width,
          1600 / original.height,
        );
        const viewport = page.getViewport({ scale });
        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        // Render the PDF into a static canvas with no PDF-controlled UI.
        task = page.render({ canvas, viewport });
        await task.promise;
        if (active) {
          setState("ready");
          reportReady();
        }
      } catch {
        if (active) setState("error");
      }
    }

    void render();
    return () => {
      active = false;
      task?.cancel();
      page?.cleanup();
    };
  }, [pageNumber, pdf]);

  return (
    <div className="rounded-md border border-(--border) bg-(--surface) p-2">
      {state !== "ready" && (
        <p className="p-3 text-sm text-(--secondary)" role="status">
          {state === "loading"
            ? "Rendering page…"
            : "SignuDoc couldn’t preview this page."}
        </p>
      )}
      <canvas
        aria-label={`Preview of PDF page ${pageNumber}`}
        className="mx-auto block h-auto max-h-[34rem] max-w-full object-contain"
        hidden={state !== "ready"}
        ref={canvasRef}
        role="img"
      />
    </div>
  );
}

function PdfPreview({
  file,
  onPageChange,
  onReady,
}: {
  file: File;
  onPageChange: () => void;
  onReady: () => void;
}) {
  const [pdf, setPdf] = useState<Pdf | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);

  useEffect(() => {
    let active = true;
    let loadingTask: ReturnType<PdfModule["getDocument"]> | undefined;
    async function load() {
      try {
        const [pdfjs, buffer] = await Promise.all([
          loadPdfJsModule(),
          file.arrayBuffer(),
        ]);
        if (!active) return;
        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(buffer),
          enableXfa: false,
          isEvalSupported: false,
          standardFontDataUrl: PDF_JS_STANDARD_FONT_DATA_URL,
        });
        const loaded = await loadingTask.promise;
        if (active) setPdf(loaded);
      } catch {
        if (active) setUnavailable(true);
      }
    }
    void load();
    return () => {
      active = false;
      void loadingTask?.destroy().catch(() => undefined);
    };
  }, [file]);

  function showPage(next: number) {
    onPageChange();
    setPageNumber(next);
  }

  return (
    <section aria-label="PDF preview" className="space-y-2">
      <h3 className="text-sm font-semibold">Preview source PDF</h3>
      {pdf ? (
        <>
          {pdf.numPages > 1 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                aria-label="Previous PDF page"
                disabled={pageNumber === 1}
                onClick={() => showPage(pageNumber - 1)}
                size="sm"
                type="button"
                variant="outline"
              >
                <ChevronLeft aria-hidden="true" />
              </Button>
              <span className="text-sm text-(--secondary)" role="status">
                Page {pageNumber} of {pdf.numPages}
              </span>
              <Button
                aria-label="Next PDF page"
                disabled={pageNumber === pdf.numPages}
                onClick={() => showPage(pageNumber + 1)}
                size="sm"
                type="button"
                variant="outline"
              >
                <ChevronRight aria-hidden="true" />
              </Button>
            </div>
          )}
          <PreviewPage
            key={pageNumber}
            onReady={onReady}
            pageNumber={pageNumber}
            pdf={pdf}
          />
        </>
      ) : (
        <p className="text-sm text-(--secondary)" role="status">
          {unavailable
            ? "SignuDoc couldn’t preview this file. Choose a readable PDF."
            : "Preparing the PDF preview…"}
        </p>
      )}
    </section>
  );
}

function ImagePreview({ file, onReady }: { file: File; onReady: () => void }) {
  const image = useRef<HTMLImageElement>(null);
  const original = useRef<HTMLAnchorElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    const preview = image.current;
    const link = original.current;
    if (!preview || !link) return;
    const url = URL.createObjectURL(file);
    preview.src = url;
    link.href = url;
    return () => {
      preview.removeAttribute("src");
      link.removeAttribute("href");
      URL.revokeObjectURL(url);
    };
  }, [file]);

  return (
    <section aria-label="Image preview" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Preview original image</h3>
        <a
          ref={original}
          className="text-sm font-medium underline"
          target="_blank"
          rel="noopener noreferrer"
          hidden={state !== "ready"}
        >
          View full size <span className="sr-only">(opens in a new tab)</span>
        </a>
      </div>
      <div className="rounded-md border border-(--border) bg-(--surface) p-2">
        {state !== "ready" && (
          <p className="p-3 text-sm text-(--secondary)" role="status">
            {state === "loading"
              ? "Preparing the image preview…"
              : "SignuDoc couldn’t preview this image. Choose a readable PNG or JPEG."}
          </p>
        )}
        {/* A local blob URL keeps the original file private and bypasses server image processing. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={image}
          alt="Selected image"
          className="mx-auto h-auto max-h-[34rem] max-w-full object-contain"
          hidden={state !== "ready"}
          onError={() => setState("error")}
          onLoad={() => {
            setState("ready");
            onReady();
          }}
        />
      </div>
    </section>
  );
}

export function DocumentPreview({
  file,
  onPageChange,
  onReady,
}: {
  file: File;
  onPageChange: () => void;
  onReady: () => void;
}) {
  return file.type === "application/pdf" ? (
    <PdfPreview file={file} onPageChange={onPageChange} onReady={onReady} />
  ) : (
    <ImagePreview file={file} onReady={onReady} />
  );
}
