import {
  assertArchiveEnvelope,
  MAX_ARCHIVE_CIPHERTEXT_BYTES,
} from "./crypto.ts";
import { archiveCidIsValid } from "./cid.ts";
import { kuboFileCid } from "./kubo-cid.ts";
export { archiveCidIsValid } from "./cid.ts";

const RPC_TIMEOUT_MS = 30_000;

export async function readArchiveResponse(response: Response, limit: number) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ARCHIVE_CIPHERTEXT_BYTES
  ) {
    await response.body?.cancel();
    throw new Error("Invalid archive response size limit.");
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Archive read failed (HTTP ${response.status}).`);
  }
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > limit) {
    await response.body.cancel();
    throw new Error("Archive response exceeds the size limit.");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("Archive response exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

// CIDv0 is the base58btc encoding of a sha2-256 multihash, with no codec prefix.
function cidV0IsValid(cid: string) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  if (cid.length !== 46 || !/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid))
    return false;
  let value = BigInt(0);
  for (const char of cid)
    value = value * BigInt(58) + BigInt(alphabet.indexOf(char));
  const hex = value.toString(16);
  return hex.length === 68 && hex.startsWith("1220");
}

// Imported provider CIDs may use a different multihash from our Kubo add
// parameters. Validate the CIDv1 bytes and canonical base32/varint encoding.
function assetCidV1Codec(cid: string): number | undefined {
  if (cid.length < 17 || cid.length > 121 || cid[0] !== "b") return;
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of cid.slice(1)) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) return;
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(value >> bits);
      value &= (1 << bits) - 1;
    }
  }
  if (bits >= 5 || value !== 0 || bytes[0] !== 1) return;
  let offset = 1;
  function readVarint() {
    let result = 0;
    for (
      let scale = 1;
      offset < bytes.length && Number.isSafeInteger(scale);
      scale *= 128
    ) {
      const byte = bytes[offset++];
      result += (byte & 127) * scale;
      if (byte < 128) {
        if ((byte === 0 && scale > 1) || !Number.isSafeInteger(result)) return;
        return result;
      }
    }
  }
  const codec = readVarint();
  const hashCode = readVarint();
  const digestSize = readVarint();
  if (!codec || hashCode === undefined || digestSize !== bytes.length - offset)
    return;
  return codec;
}

export function archiveAssetPathIsValid(path: string): boolean {
  if (
    typeof path !== "string" ||
    !path.startsWith("/ipfs/") ||
    path.length > 2054
  )
    return false;
  const [cid, ...segments] = path.slice("/ipfs/".length).split("/");
  const codec = cidV0IsValid(cid) ? 0x70 : assetCidV1Codec(cid);
  if (codec === undefined || (segments.length > 0 && codec === 0x55))
    return false;
  return segments.every(
    (name) =>
      name.length > 0 &&
      name.length <= 255 &&
      name[0] !== "." &&
      !/[^a-zA-Z0-9._-]/.test(name),
  );
}

function archiveEndpoint(value: string, paths: string[]) {
  const endpoint = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(
    endpoint.hostname,
  );
  if (
    (endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && loopback)) ||
    !paths.includes(endpoint.pathname) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Invalid archive IPFS endpoint.");
  }
  return endpoint;
}

export function archiveRpcEndpoint(value: string) {
  return archiveEndpoint(value, ["/", "/api/v0", "/api/v0/"]);
}

// Read the exact file named by a Dual storage receipt, including a UnixFS
// directory's filename. Only the user-supplied endpoint can receive a request.
export async function readArchiveIpfsAsset(
  source: { rpc: string; offline?: boolean } | { gateway: string },
  path: string,
  maxBytes: number,
  network?: "mainnet" | "sandbox",
): Promise<Buffer> {
  if (!archiveAssetPathIsValid(path))
    throw new Error("Invalid archive IPFS asset path.");
  const rpc = "rpc" in source;
  const endpoint = rpc
    ? archiveRpcEndpoint(source.rpc)
    : archiveEndpoint(source.gateway, ["/"]);
  if (
    network &&
    endpoint.hostname ===
      (network === "mainnet"
        ? "ipfs-sandbox.dual.network"
        : "ipfs.dual.network")
  )
    throw new Error("Archive gateway belongs to a different network.");
  const url = new URL(rpc ? "/api/v0/cat" : path, endpoint);
  if (rpc) {
    url.searchParams.set("arg", path);
    if (source.offline) url.searchParams.set("offline", "true");
  }
  const response = await fetch(url, {
    method: rpc ? "POST" : "GET",
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  return readArchiveResponse(response, maxBytes);
}

export function createArchiveIpfs(config: {
  apiUrl: string;
  authorization?: string;
  offline?: boolean;
}) {
  const endpoint = archiveRpcEndpoint(config.apiUrl);
  const headers = new Headers();
  if (config.authorization) headers.set("Authorization", config.authorization);

  async function rpc(url: URL, body: FormData | undefined, maxBytes: number) {
    const response = await fetch(url, {
      method: "POST",
      body,
      headers,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    return readArchiveResponse(response, maxBytes);
  }

  async function put(ciphertext: Uint8Array): Promise<string> {
    assertArchiveEnvelope(ciphertext);
    const url = new URL("/api/v0/add", endpoint);
    url.search = new URLSearchParams({
      pin: "true",
      "cid-version": "1",
      "cid-base": "base32",
      hash: "sha2-256",
      "raw-leaves": "true",
      "wrap-with-directory": "false",
      progress: "false",
    }).toString();
    if (config.offline) url.searchParams.set("offline", "true");
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(ciphertext)]), "archive.bin");
    const response = await rpc(url, form, 4096);
    let result: unknown;
    try {
      result = JSON.parse(response.toString("utf8"));
    } catch {
      throw new Error("Archive IPFS RPC returned invalid JSON.");
    }
    if (
      !result ||
      typeof result !== "object" ||
      !("Hash" in result) ||
      !archiveCidIsValid(result.Hash)
    ) {
      throw new Error("Archive IPFS RPC returned an invalid CID.");
    }
    return result.Hash;
  }

  return {
    async identify(ciphertext: Uint8Array): Promise<string> {
      assertArchiveEnvelope(ciphertext);
      return kuboFileCid(ciphertext);
    },

    put,

    async isPinned(cid: string): Promise<boolean> {
      if (!archiveCidIsValid(cid)) throw new Error("Invalid archive CID.");
      const url = new URL("/api/v0/pin/ls", endpoint);
      url.searchParams.set("arg", cid);
      url.searchParams.set("cid-base", "base32");
      if (config.offline) url.searchParams.set("offline", "true");
      const response = await rpc(url, undefined, 4096);
      const result = JSON.parse(response.toString("utf8"));
      const pinType: unknown = result?.Keys?.[cid]?.Type;
      return pinType === "recursive" || pinType === "direct";
    },

    async get(
      cid: string,
      limit = MAX_ARCHIVE_CIPHERTEXT_BYTES,
    ): Promise<Buffer> {
      if (!archiveCidIsValid(cid)) throw new Error("Invalid archive CID.");
      const url = new URL("/api/v0/cat", endpoint);
      url.searchParams.set("arg", cid);
      if (config.offline) url.searchParams.set("offline", "true");
      const bytes = await rpc(url, undefined, limit);
      assertArchiveEnvelope(bytes);
      return bytes;
    },
  };
}
