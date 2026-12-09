import { assertArchiveEnvelope } from "./crypto.ts";
import { archiveDigest, decodeArchiveAsset } from "./proof.ts";

/** Filebase stores this CAR as a single UnixFS file with its own CIDv0. */
export type RegisteredFilebaseCar = {
  fileCid: string;
  carBytes: number;
  carSha256: string;
  originalIpfsPath: string;
  assetBytes: number;
  assetSha256: string;
  ciphertextSha256: string;
};

/**
 * Registration verified the whole single-file CAR against its Filebase CIDv0
 * and traversed the original two UnixFS directories to their single raw leaf.
 * The exact CAR digest includes its root, both links and every block framing.
 */
export function extractFilebaseAsset(
  car: Buffer,
  source: RegisteredFilebaseCar,
): Buffer {
  if (car.length !== source.carBytes || archiveDigest(car) !== source.carSha256)
    throw new Error("Filebase CAR size or digest mismatch.");

  // The final block of this registered CAR is CIDv1/raw/sha2-256 plus
  // precisely assetBytes of JSON. Locate it only after matching the full CAR.
  const assetStart = car.length - source.assetBytes;
  const leafCid = Buffer.from(`01551220${source.assetSha256}`, "hex");
  if (
    source.assetBytes < 1 ||
    assetStart < leafCid.length ||
    !car.subarray(assetStart - leafCid.length, assetStart).equals(leafCid)
  )
    throw new Error("Filebase CAR encrypted asset block mismatch.");
  const asset = car.subarray(assetStart);
  const ciphertext = decodeArchiveAsset(asset, source.assetSha256);
  assertArchiveEnvelope(ciphertext);
  if (archiveDigest(ciphertext) !== source.ciphertextSha256)
    throw new Error("Filebase ciphertext digest mismatch.");
  return asset;
}
