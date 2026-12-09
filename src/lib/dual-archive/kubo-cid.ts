import { createHash } from "node:crypto";

const CHUNK_BYTES = 256 * 1024;
const MAX_FILE_LINKS = 174;
const RAW = 0x55;
const DAG_PB = 0x70;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function varint(value: number) {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

function uintField(field: number, value: number) {
  return Buffer.concat([Buffer.of(field << 3), varint(value)]);
}

function bytesField(field: number, bytes: Buffer) {
  return Buffer.concat([
    Buffer.of((field << 3) | 2),
    varint(bytes.length),
    bytes,
  ]);
}

function cidBytes(codec: number, payload: Uint8Array) {
  return Buffer.concat([
    Buffer.of(1, codec, 0x12, 32),
    createHash("sha256").update(payload).digest(),
  ]);
}

function base32Cid(bytes: Buffer) {
  let cid = "b";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      cid += BASE32[(value >> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) cid += BASE32[value << (5 - bits)];
  return cid;
}

// Match /add with CIDv1, sha2-256, raw leaves and Kubo's default UnixFS
// settings: 256 KiB chunks, balanced layout and links-first DAG-PB encoding.
// Archive size limits keep all leaves directly under one root.
export function kuboFileCid(bytes: Uint8Array) {
  if (bytes.length <= CHUNK_BYTES) return base32Cid(cidBytes(RAW, bytes));
  if (bytes.length > CHUNK_BYTES * MAX_FILE_LINKS) {
    throw new Error("Archive exceeds the supported Kubo file layout.");
  }

  const links: Buffer[] = [];
  const unixFs = [uintField(1, 2), uintField(3, bytes.length)]; // File, filesize
  for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
    const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
    const link = Buffer.concat([
      bytesField(1, cidBytes(RAW, chunk)), // PBLink.Hash
      bytesField(2, Buffer.alloc(0)), // Kubo writes an empty PBLink.Name
      uintField(3, chunk.length), // PBLink.Tsize
    ]);
    links.push(bytesField(2, link));
    unixFs.push(uintField(4, chunk.length)); // UnixFS blocksizes (unpacked)
  }
  // Kubo encodes PBNode.Links before PBNode.Data.
  const root = Buffer.concat([...links, bytesField(1, Buffer.concat(unixFs))]);
  return base32Cid(cidBytes(DAG_PB, root));
}
