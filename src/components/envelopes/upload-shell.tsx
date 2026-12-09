"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  startTransition,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";

import {
  isFileDrag,
  PdfPacketComposer,
} from "@/components/pdf-packet/pdf-packet-composer";
import {
  PacketBuildError,
  usePdfPacket,
  type BuiltPacket,
} from "@/components/pdf-packet/use-pdf-packet";
import { FieldShell, ShellButton } from "@/components/shared/form-shell";
import { PageHeader } from "@/components/shared/page-header";
import { StepIndicator } from "@/components/shared/step-indicator";
import { cacheDraftPdfBlob } from "@/lib/draft-pdf-cache";
import type { PdfPacketManifestInput } from "@/lib/pdf-packet-manifest";
import { uploadEnvelopeThumbnail } from "@/lib/pdf-thumbnail";
import { assertPdfPreviewRenderable } from "@/lib/pdfjs-client";
import { type CreateEnvelopeResponse } from "@/lib/schemas/envelope";

const envelopeSteps = ["Upload", "Signers", "Place fields", "Review"];

const PREVIEW_UNAVAILABLE_MESSAGE =
  "We couldn't render this PDF in the editor. Please export it as a standard PDF and try again.";
const GENERIC_ERROR_MESSAGE = "Something went wrong. Please try again.";

const knownTitleSuggestions: Record<string, string> = {
  "nda-clientbravo-2026.pdf": "NDA - Client Bravo",
  "nda-client-bravo-2026.pdf": "NDA - Client Bravo",
  "vendor-agreement-two-signer.pdf": "Vendor agreement - two signer flow",
};

function makeTitleSuggestion(fileName: string) {
  return fileName
    .replace(/\.pdf$/i, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTitleSuggestion(fileName: string): string {
  return (
    knownTitleSuggestions[fileName.toLowerCase()] ??
    makeTitleSuggestion(fileName)
  ).slice(0, 160);
}

type DraftInput = {
  file: File;
  packet: PdfPacketManifestInput | null;
  title: string;
};

// Sends the PDF straight to Vercel Blob with a signed URL from /api/uploads,
// then tells the app where it is. The Blob SDK is loaded only when used.
// Each attempt gets a new key: an upload is never written over.
async function createDraftFromDirectUpload(
  input: DraftInput & { uploadPrefix: string },
) {
  const { uploadPresigned } = await import("@vercel/blob/client");
  const uploadKey = `${input.uploadPrefix}${crypto.randomUUID()}.pdf`;

  await uploadPresigned(uploadKey, input.file, {
    access: "private",
    contentType: "application/pdf",
    handleUploadUrl: "/api/uploads",
  });

  return fetch("/api/envelopes", {
    body: JSON.stringify({
      filename: input.file.name,
      ...(input.packet ? { packet: input.packet } : {}),
      title: input.title,
      uploadKey,
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}

async function createDraftFromForm(input: DraftInput) {
  const formData = new FormData();

  formData.append("file", input.file);
  formData.append("title", input.title);

  if (input.packet) {
    formData.append("packet", JSON.stringify(input.packet));
  }

  return fetch("/api/envelopes", {
    body: formData,
    method: "POST",
  });
}

async function parseResponse<T>(
  response: Response,
): Promise<{ data: T | null; error: string | null }> {
  const payload = (await response.json().catch(() => null)) as
    { error?: string } | T | null;

  if (!response.ok) {
    return {
      data: null,
      error:
        payload && typeof payload === "object" && "error" in payload
          ? (payload.error ?? GENERIC_ERROR_MESSAGE)
          : GENERIC_ERROR_MESSAGE,
    };
  }

  return { data: payload as T, error: null };
}

type UploadShellProps = {
  /**
   * Where this user's browser may upload directly, ending in a slash, or
   * null when uploads go through the app.
   */
  directUploadPrefix?: string | null;
  /** Shown above the form: how this envelope must be set up. */
  guidance?: readonly string[] | null;
  /** The title to start with, instead of an empty field. */
  initialTitle?: string | null;
};

type Phase = "combining" | "idle" | "uploading";

export function UploadShell({
  directUploadPrefix = null,
  guidance = null,
  initialTitle = null,
}: UploadShellProps) {
  const router = useRouter();
  // What the sender typed. Until they type, the title follows the first
  // document, and goes again if that document is removed.
  const [typedTitle, setTypedTitle] = useState<string | null>(initialTitle);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const isCreatingDraft = phase !== "idle";
  const packet = usePdfPacket({ locked: isCreatingDraft });
  const [firstDocument] = packet.documents;
  const title =
    typedTitle ??
    (firstDocument ? getTitleSuggestion(firstDocument.filename) : "");
  const canContinue =
    !isCreatingDraft && packet.summary.canBuild && title.trim().length > 0;

  function handleTitleChange(event: ChangeEvent<HTMLInputElement>) {
    setTypedTitle(event.target.value);
  }

  function handlePageDrop(event: DragEvent<HTMLDivElement>) {
    // Rows being reordered are dragged too; only files are added.
    if (!isFileDrag(event)) {
      return;
    }

    event.preventDefault();

    if (!isCreatingDraft) {
      setErrorMessage(null);
      packet.addFiles(Array.from(event.dataTransfer.files));
    }
  }

  async function handleContinue() {
    if (!canContinue) {
      return;
    }

    const draftTitle = title.trim();

    setErrorMessage(null);
    setPhase(packet.summary.output === "combined" ? "combining" : "uploading");

    let built: BuiltPacket;

    try {
      // Combined once for these choices; a retry sends the same file.
      built = await packet.build(draftTitle);
    } catch (error) {
      setErrorMessage(
        error instanceof PacketBuildError
          ? error.message
          : "These PDFs could not be combined. Please try again.",
      );
      setPhase("idle");
      return;
    }

    setPhase("uploading");

    try {
      try {
        await assertPdfPreviewRenderable(built.file);
      } catch (error) {
        console.error(
          "Failed to validate the PDF preview before draft creation.",
          error,
        );
        setErrorMessage(PREVIEW_UNAVAILABLE_MESSAGE);
        setPhase("idle");
        return;
      }

      // Taken now, with the file being sent.
      const thumbnailForDraft = packet.thumbnailFor(built);
      const draftInput: DraftInput = {
        file: built.file,
        packet: built.manifest,
        title: draftTitle,
      };
      const response = directUploadPrefix
        ? await createDraftFromDirectUpload({
            ...draftInput,
            uploadPrefix: directUploadPrefix,
          })
        : await createDraftFromForm(draftInput);
      const payload = await parseResponse<CreateEnvelopeResponse>(response);

      if (!payload.data || payload.error) {
        setErrorMessage(payload.error ?? GENERIC_ERROR_MESSAGE);

        // A single file the server refused is taken off, as it always was.
        // A combined one stays, so one document can be changed or removed.
        if (response.status === 400 && built.kind === "original") {
          packet.clear();
        }

        setPhase("idle");
        return;
      }

      try {
        await cacheDraftPdfBlob(payload.data.envelopeId, built.file);
      } catch (error) {
        console.error(
          "Failed to cache the uploaded PDF for local preview.",
          error,
        );
      }

      // Not waited for: the dashboard draws one later if this is lost.
      const createdEnvelopeId = payload.data.envelopeId;

      void thumbnailForDraft.then((thumbnail) =>
        thumbnail
          ? uploadEnvelopeThumbnail(createdEnvelopeId, thumbnail)
          : false,
      );

      const redirectPath = payload.data.redirectPath;

      startTransition(() => {
        router.push(redirectPath);
      });
    } catch {
      setErrorMessage(GENERIC_ERROR_MESSAGE);
      setPhase("idle");
    }
  }

  const busy =
    phase === "combining"
      ? {
          detail: `Joining ${String(packet.documents.length)} PDFs into one, in your browser.`,
          label: "Combining...",
        }
      : phase === "uploading"
        ? {
            detail: "Validating the PDF before you continue to signer setup.",
            label: "Uploading...",
          }
        : null;
  const waitingFor =
    packet.summary.checkingCount > 0
      ? "Checking your PDFs…"
      : packet.summary.blockers.length > 0
        ? "Fix or remove the documents marked in red to continue."
        : null;

  return (
    <div
      onDragOver={(event) => isFileDrag(event) && event.preventDefault()}
      onDrop={handlePageDrop}
    >
      <div className="space-y-5">
        <PageHeader
          action={
            <Link className="btn-quiet min-h-11 px-4" href="/templates">
              Start from a template
            </Link>
          }
          description="Step 1 of 4 - Upload document"
          title="New envelope"
        />

        <StepIndicator current={1} steps={envelopeSteps} />

        <section
          className="panel p-5 sm:p-8"
          data-animate="enter"
          data-animate-delay="2"
        >
          <div className="space-y-6">
            {guidance ? (
              <ol
                className="list-decimal space-y-1 pl-5 text-sm text-(--secondary)"
                data-dual-hosted-guidance
              >
                {guidance.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            ) : null}
            <FieldShell
              label="Envelope title"
              onChange={handleTitleChange}
              placeholder="e.g., NDA - Client Bravo"
              readOnly={false}
              value={title}
            />

            <PdfPacketComposer
              busy={busy}
              locked={isCreatingDraft}
              packet={packet}
              purpose="envelope"
            />

            {errorMessage ? (
              <div
                className="rounded-2xl bg-(--danger-soft) px-5 py-4"
                role="alert"
              >
                <p className="text-sm font-semibold text-(--danger)">
                  {errorMessage}
                </p>
              </div>
            ) : null}

            <div className="flex flex-col-reverse gap-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-[0.8125rem] leading-5 text-(--tertiary)">
                {waitingFor ?? (
                  <>
                    Only combining PDFs, without sending them?{" "}
                    <Link
                      className="font-bold text-(--accent-ink) underline decoration-[rgb(var(--accent-rgb)/0.35)] underline-offset-4"
                      href="/tools/prepare-pdf"
                    >
                      Use the Combine PDFs tool
                    </Link>
                    .
                  </>
                )}
              </p>
              <ShellButton
                disabled={!canContinue}
                loading={isCreatingDraft}
                onClick={handleContinue}
              >
                Next -&gt;
              </ShellButton>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
