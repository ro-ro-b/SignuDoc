// v1 wire format: magic/version, uint32be PDF length, nonce, ciphertext, tag.
export const ARCHIVE_MAGIC = Uint8Array.of(83, 68, 65, 82, 67, 72, 0, 1);
export const ARCHIVE_NONCE_OFFSET = ARCHIVE_MAGIC.length + 4;
export const ARCHIVE_NONCE_BYTES = 12;
export const ARCHIVE_HEADER_BYTES = ARCHIVE_NONCE_OFFSET + ARCHIVE_NONCE_BYTES;
export const ARCHIVE_TAG_BYTES = 16;
export const ARCHIVE_ENVELOPE_OVERHEAD =
  ARCHIVE_HEADER_BYTES + ARCHIVE_TAG_BYTES;

export function archiveEnvelopePlaintextLength(
  bytes: Uint8Array,
): number | null {
  if (
    bytes.byteLength <= ARCHIVE_ENVELOPE_OVERHEAD ||
    !ARCHIVE_MAGIC.every((byte, index) => byte === bytes[index])
  )
    return null;
  const length = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(ARCHIVE_MAGIC.length, false);
  return length === bytes.byteLength - ARCHIVE_ENVELOPE_OVERHEAD
    ? length
    : null;
}
