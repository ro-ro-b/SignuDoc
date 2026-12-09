import { z } from "zod";
import { conflict } from "../../agent-outcomes/records.ts";

const chatgptFileOrigin = "https://files.oaiusercontent.com";
const maxAttachmentBytes = 8 * 1024 * 1024;
const maxWidgetPdfBytes = 1024 * 1024;
const attachment = z.strictObject({
  download_url: z.string().min(1).max(8192),
  file_id: z.string().min(1).max(256),
  mime_type: z.string().max(160).optional(),
  file_name: z.string().max(255).optional(),
});
const selectedPdf = z.strictObject({
  filename: z.string().min(1).max(255),
  contentBase64: z
    .string()
    .min(8)
    .max(4 * Math.ceil(maxWidgetPdfBytes / 3)),
});
export const quoteAttachmentInput = z
  .strictObject({
    reference: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .describe(
        "Exact purchase request number or linked quote reference from the buyer.",
      ),
    file: attachment
      .optional()
      .describe("One PDF already attached in the chat."),
    pdf: selectedPdf
      .optional()
      .describe(
        "Fallback for the widget's local PDF picker. Use file for chat attachments.",
      ),
  })
  .refine(
    ({ file, pdf }) => Boolean(file) !== Boolean(pdf),
    "Choose one PDF attachment.",
  );

export type QuoteAttachmentInput = z.infer<typeof quoteAttachmentInput>;

async function downloadAttachment(
  file: z.infer<typeof attachment>,
  fetcher: typeof fetch,
) {
  const url = URL.parse(file.download_url);
  if (
    url?.origin !== chatgptFileOrigin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname === "/"
  ) {
    throw conflict(
      "Choose a PDF attached in ChatGPT or open the PDF picker on the purchase card.",
    );
  }
  if (file.mime_type && file.mime_type.toLowerCase() !== "application/pdf") {
    throw conflict("Choose a PDF attachment.");
  }

  const unavailable = () =>
    conflict(
      "The attachment could not be read. Attach the PDF again or open the PDF picker.",
    );
  const oversize = () => conflict("Choose an attached PDF of up to 8 MB.");
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw unavailable();
  }
  const type = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (
    response.status !== 200 ||
    !response.body ||
    (type && type !== "application/pdf" && type !== "application/octet-stream")
  ) {
    await response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  if (Number(response.headers.get("content-length")) > maxAttachmentBytes) {
    await response.body.cancel().catch(() => {});
    throw oversize();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => {
        throw unavailable();
      });
      if (done) break;
      length += value.byteLength;
      if (length > maxAttachmentBytes) {
        await reader.cancel().catch(() => {});
        throw oversize();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

export async function readAttachedPdf(
  { file, pdf }: QuoteAttachmentInput,
  fetcher: typeof fetch = fetch,
) {
  let bytes: Buffer;
  if (file) {
    bytes = await downloadAttachment(file, fetcher);
  } else if (pdf) {
    bytes = Buffer.from(pdf.contentBase64, "base64");
    if (
      bytes.length > maxWidgetPdfBytes ||
      bytes.toString("base64") !== pdf.contentBase64
    ) {
      throw conflict("Choose a valid PDF of up to 1 MB in the PDF picker.");
    }
  } else {
    throw conflict("Choose one PDF attachment.");
  }
  if (bytes.toString("ascii", 0, 5) !== "%PDF-") {
    throw conflict("The attachment is not a PDF.");
  }
  const filename =
    (file?.file_name ?? pdf?.filename ?? "Attached PDF")
      .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
      .trim() || "Attached PDF";
  return { bytes, filename };
}
