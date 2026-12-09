import { createPrivateKey, sign } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { assertArchiveEnvelope } from "../src/lib/dual-archive/crypto.ts";
import {
  readArchiveIpfsAsset,
  readArchiveResponse,
} from "../src/lib/dual-archive/ipfs.ts";
import {
  ARCHIVE_MAX_ASSET_BYTES,
  decodeArchiveAsset,
} from "../src/lib/dual-archive/proof.ts";
import {
  archiveStorageConfirmationBytes,
  archiveStorageTargetSchema,
  type ArchiveStorageConfirmation,
  type ArchiveStorageTarget,
} from "../src/lib/dual-archive/storage-terms.ts";

const usage =
  "node scripts/confirm-archive-storage.ts --target <target.json> --operator <id> --rpc <Kubo API URL> --key <owner-only Ed25519 PEM file>";

export async function readLocalFile(
  path: string,
  privateKey = false,
  limit = 16384,
) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.size === 0 ||
      stat.size > limit ||
      (privateKey &&
        (process.getuid?.() !== stat.uid || (stat.mode & 0o077) !== 0))
    ) {
      throw new Error("Invalid operator input file.");
    }
    // Limit the read even if the file grows after stat().
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const { bytesRead } = await file.read(bytes, count, bytes.length - count);
      if (bytesRead === 0) break;
      count += bytesRead;
    }
    if (count !== stat.size) throw new Error("Operator input file changed.");
    return bytes.subarray(0, count);
  } finally {
    await file.close();
  }
}

export async function readPinnedArchive(
  target: ArchiveStorageTarget,
  rpc: string,
) {
  const rootCid = target.ipfsPath.split("/")[2];
  // The archive reader validates the explicitly supplied endpoint before any
  // fetch and reads the complete UnixFS file from this node's local blocks.
  const asset = await readArchiveIpfsAsset(
    { rpc, offline: true },
    target.ipfsPath,
    ARCHIVE_MAX_ASSET_BYTES,
    target.network ?? "sandbox",
  );
  assertArchiveEnvelope(decodeArchiveAsset(asset, target.assetSha256));

  // Directory-backed assets need a recursive pin on the *root*. A successful
  // cat alone only proves that the node can fetch the bytes right now.
  const url = new URL("/api/v0/pin/ls", rpc);
  url.searchParams.set("arg", rootCid);
  url.searchParams.set("type", "recursive");
  url.searchParams.set("offline", "true");
  const response = await fetch(url, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(30_000),
  });
  const pins = JSON.parse(
    (await readArchiveResponse(response, 16384)).toString("utf8"),
  );
  if (pins?.Keys?.[rootCid]?.Type !== "recursive")
    throw new Error("Missing recursive archive pin.");

  return asset.byteLength;
}

export async function confirmPinnedArchiveStorage(input: {
  target: ArchiveStorageTarget;
  operatorId: string;
  rpc: string;
  keyFile: string;
}): Promise<ArchiveStorageConfirmation> {
  const target = archiveStorageTargetSchema.parse(input.target);
  await readPinnedArchive(target, input.rpc);
  const pem = await readLocalFile(input.keyFile, true);
  try {
    const key = createPrivateKey({ key: pem, format: "pem" });
    if (key.asymmetricKeyType !== "ed25519")
      throw new Error("An Ed25519 private key is required.");
    const body = {
      schema: "signudoc-archive-storage-confirmation-v1" as const,
      operatorId: input.operatorId,
      confirmedAt: Date.now(),
      target,
    };
    if (body.confirmedAt >= target.retainedUntil)
      throw new Error("Archive storage target has expired.");
    const message = archiveStorageConfirmationBytes(body);
    return {
      ...body,
      signature: sign(null, message, key).toString("base64url"),
    };
  } finally {
    pem.fill(0);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values } = parseArgs({
      options: {
        target: { type: "string" },
        operator: { type: "string" },
        rpc: { type: "string" },
        key: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(usage);
      console.log(
        "Signing promises to keep the identified encrypted archive pinned until the requested term ends. Standard output contains the signed JSON confirmation.",
      );
    } else {
      if (!values.target || !values.operator || !values.rpc || !values.key)
        throw new Error();
      const json = await readLocalFile(values.target);
      const confirmation = await confirmPinnedArchiveStorage({
        target: JSON.parse(json.toString("utf8")),
        operatorId: values.operator,
        rpc: values.rpc,
        keyFile: values.key,
      });
      console.log(JSON.stringify(confirmation));
    }
  } catch {
    console.error(
      "Storage confirmation failed. Check the target, exact recursive pin, encrypted bytes, operator ID and owner-only Ed25519 key file.",
    );
    process.exitCode = 1;
  }
}
