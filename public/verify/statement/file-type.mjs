const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export const issuanceFileExtensions = Object.freeze({
  "application/pdf": ".pdf",
  "image/png": ".png",
  "image/jpeg": ".jpg",
});

/** Identify the input from its bytes, independently of its name and declared MIME type.
 * @param {Uint8Array} bytes
 * @returns {keyof typeof issuanceFileExtensions | null}
 */
export function detectIssuanceFileType(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (pngSignature.every((byte, index) => bytes[index] === byte)) {
    return "image/png";
  }
  // Match the legacy PDF verifier, which also accepts a leading preamble.
  const header = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
  return header.includes("%PDF-") ? "application/pdf" : null;
}
