export const MAX_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_JSON_BYTES = 1024 * 1024;

const MAGIC = new TextEncoder().encode('SDOCVB01');
const HEADER_BYTES = MAGIC.length + 4;

// Version 1 contains a receipt length, the original UTF-8 receipt and the original PDF.
export async function splitVerificationBundle(file) {
  if (file.size < HEADER_BYTES + 2 || file.size > HEADER_BYTES + MAX_JSON_BYTES + MAX_FILE_BYTES) {
    throw new Error('Invalid verification bundle size');
  }

  const header = await file.slice(0, HEADER_BYTES).arrayBuffer();
  const bytes = new Uint8Array(header);
  if (!MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Unsupported verification bundle version');
  }

  const receiptLength = new DataView(header).getUint32(MAGIC.length, false);
  const pdfOffset = HEADER_BYTES + receiptLength;
  const pdfLength = file.size - pdfOffset;
  if (receiptLength === 0 || receiptLength > MAX_JSON_BYTES || pdfLength <= 0 || pdfLength > MAX_FILE_BYTES) {
    throw new Error('Invalid verification bundle contents');
  }

  return {
    receipt: file.slice(HEADER_BYTES, pdfOffset),
    pdf: file.slice(pdfOffset, file.size, 'application/pdf'),
  };
}
