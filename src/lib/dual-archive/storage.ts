import { createHash } from "node:crypto";
import { z } from "zod";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import type { ArchiveCopies } from "./proof.ts";
import {
  DUAL_ID_PATTERN,
  DUAL_SANDBOX_ORIGIN,
  DUAL_MAINNET_ORIGIN,
  workspaceNetwork,
  workspaceNetworkOrigin,
} from "../dual-workspace/protocol.ts";

export const MAX_DUAL_ARCHIVE_ASSET_BYTES = 10 * 1024 * 1024;
export type ArchiveProvider = "gcs" | "ipfs";

export function opaqueArchiveAssetName(
  assetSha256: string,
  provider: ArchiveProvider,
) {
  const id = createHash("sha256")
    .update(`asset/${provider}/${assetSha256}`)
    .digest("hex")
    .slice(0, 32);
  return `asset-${id}.json`;
}

export class ArchiveUploadRefused extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`Dual Storage refused the upload (HTTP ${status}).`);
    this.status = status;
  }
}
export class ArchiveStorageReadError extends Error {}
export class ArchiveAssetLookupError extends Error {
  readonly kind: "invalid" | "unavailable";

  constructor(kind: ArchiveAssetLookupError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}
class InvalidArchiveJson extends Error {}
type ArchiveContext = Pick<TenantContext, "transport">;
type ArchivePresence = {
  access: Pick<SenderPresence["access"], "credential">;
  workspace: Pick<SenderPresence["workspace"], "organizationId">;
};
type AssetName = { provider: ArchiveProvider; name: string };

const idSchema = z.string().regex(DUAL_ID_PATTERN);
const assetSchema = z.object({
  id: idSchema,
  name: z.string(),
  folder: z.string(),
  provider: z.string(),
  is_public: z.boolean().optional(),
});
const metadataSchema = assetSchema.extend({
  hash: z.string().optional(),
  path: z.string().min(1).max(2048),
  size: z.number().int().positive().max(MAX_DUAL_ARCHIVE_ASSET_BYTES),
  url: z.string().min(1).max(4096),
});
const pageSchema = z.object({
  assets: z.array(assetSchema).max(100),
  next: z.string().max(4096).nullish(),
});
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,110}\.json$/;
const SEGMENT = /^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,254}$/;
const CID = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{16,120})$/;
const MAX_JSON = 512 * 1024;
const ASSET_PAGE_SIZE = 25;
const MAX_ASSET_PAGES = 40;

function checkName(input: AssetName) {
  if (!FILE_NAME.test(input.name) || !["gcs", "ipfs"].includes(input.provider))
    throw new Error("Invalid archive asset name or provider");
}

function matches(
  asset: z.infer<typeof assetSchema>,
  input: AssetName,
  allowUnknownVisibility = false,
) {
  return (
    asset.name === input.name &&
    asset.folder === "assets" &&
    asset.provider === input.provider &&
    ((allowUnknownVisibility && asset.is_public === undefined) ||
      (asset.is_public ?? false) === (input.provider === "ipfs"))
  );
}

async function readBytes(response: Response, limit: number) {
  const size = response.headers.get("content-length");
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > limit)) {
    await response.body?.cancel();
    throw new Error("Archive response exceeded size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Archive response had no body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error("Archive response exceeded size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

// Credentials are constructed only in apiJson. A download uses fetchBytes with
// no authorization headers, no cookie jar, and no redirects on either leg.
async function fetchBytes(
  context: ArchiveContext,
  url: string,
  init: RequestInit,
  limit: number,
  timeoutMs = 15_000,
) {
  const fetchImpl = context.transport.fetch ?? globalThis.fetch;
  const attempts = init.method === "POST" ? 1 : 2;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const timeout = Math.min(
      timeoutMs,
      context.transport.remainingReadTimeMs?.() ?? Infinity,
    );
    if (timeout <= 0) break;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(Math.ceil(timeout)),
      });
    } catch {
      if (attempt === attempts) break;
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (attempt < attempts && [408, 502, 503, 504].includes(response.status))
        continue;
      if (
        init.method === "POST" &&
        [400, 401, 403, 404, 405, 413, 415, 422].includes(response.status)
      )
        throw new ArchiveUploadRefused(response.status);
      throw new Error(`Archive provider returned HTTP ${response.status}`);
    }
    try {
      return await readBytes(response, limit);
    } catch {
      // Includes an interrupted or oversized response after the headers.
      throw new Error("Archive provider response could not be verified");
    }
  }
  throw new Error("Archive provider did not return a confirmed response");
}

async function apiJson(
  context: ArchiveContext,
  presence: ArchivePresence,
  suffix: string,
  form?: FormData,
  timeoutMs?: number,
) {
  const credential = presence.access.credential();
  const network = workspaceNetwork(context.transport.bases);
  const origin = workspaceNetworkOrigin(context.transport.bases);
  if (
    origin !==
      (network === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN) ||
    credential.kind !== "access" ||
    !credential.token ||
    !DUAL_ID_PATTERN.test(credential.organizationId) ||
    credential.organizationId !== presence.workspace.organizationId
  ) {
    throw new Error("Archive requires a session for this Dual organization");
  }
  if (form && network === "mainnet") {
    const grant = context.transport.mainnetOperationWrites;
    if (
      grant?.organizationId !== credential.organizationId ||
      grant.operation !== "archive" ||
      !/^[a-f0-9]{64}$/.test(grant.digest)
    )
      throw new Error(
        "Archive upload requires exact owner Mainnet fee approval.",
      );
  }
  const bytes = await fetchBytes(
    context,
    origin + "/assets" + suffix,
    {
      method: form ? "POST" : "GET",
      body: form,
      headers: {
        accept: "application/json",
        authorization: "Bearer " + credential.token,
      },
    },
    MAX_JSON,
    timeoutMs,
  );
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new InvalidArchiveJson("Invalid archive provider response");
  }
}

export async function uploadDualArchiveAsset(
  context: ArchiveContext,
  presence: ArchivePresence,
  input: AssetName & { bytes: Uint8Array },
  options: { extendedSandboxIpfsWait?: boolean } = {},
) {
  checkName(input);
  if (
    !input.bytes.length ||
    input.bytes.length > MAX_DUAL_ARCHIVE_ASSET_BYTES ||
    input.bytes.some((byte) => byte > 127)
  )
    throw new Error(
      "Archive requires an ASCII JSON envelope within the Dual file limit",
    );
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(input.bytes).toString("ascii"),
    );
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error();
  } catch {
    throw new Error("Invalid archive JSON envelope");
  }
  const form = new FormData();
  form.set("folder", "assets");
  form.set("provider", input.provider);
  form.set("is_public", String(input.provider === "ipfs"));
  form.set(
    "file",
    new Blob([Uint8Array.from(input.bytes)], { type: "application/json" }),
    input.name,
  );
  const extendedWait =
    options.extendedSandboxIpfsWait &&
    input.provider === "ipfs" &&
    workspaceNetwork(context.transport.bases) === "sandbox";
  const asset = assetSchema.parse(
    await apiJson(
      context,
      presence,
      "",
      form,
      extendedWait ? 45_000 : undefined,
    ),
  );
  if (!matches(asset, input))
    throw new Error("Archive upload returned a different asset");
  return { id: asset.id };
}

/** Look for a unique candidate after a lost upload response. */
export async function findDualArchiveAsset(
  context: ArchiveContext,
  presence: ArchivePresence,
  input: AssetName,
  options: {
    allowUnknownVisibility?: boolean;
    scanSandboxFolder?: boolean;
  } = {},
) {
  checkName(input);
  const scanFolder =
    options.scanSandboxFolder &&
    workspaceNetwork(context.transport.bases) === "sandbox";
  const query = new URLSearchParams({
    folder: "assets",
    limit: String(ASSET_PAGE_SIZE),
  });
  // ListAssets validates its optional name filter as alphanumeric. Match the
  // original archive filename, including punctuation, inside the scoped list.
  if (!scanFolder) query.set("name", input.name);
  const seen = new Set<string>();
  let found: string | null = null;
  for (let page = 0; page < MAX_ASSET_PAGES; page++) {
    let body: unknown;
    try {
      body = await apiJson(context, presence, "?" + query.toString());
    } catch (error) {
      throw new ArchiveAssetLookupError(
        error instanceof InvalidArchiveJson ? "invalid" : "unavailable",
        error instanceof Error ? error.message : "Archive asset search failed",
      );
    }
    const result = pageSchema.safeParse(body);
    if (
      !result.success ||
      (scanFolder && result.data.assets.length > ASSET_PAGE_SIZE)
    )
      throw new ArchiveAssetLookupError(
        "invalid",
        "Invalid archive asset list",
      );
    for (const asset of result.data.assets) {
      if (!matches(asset, input, options.allowUnknownVisibility)) continue;
      if (found && found !== asset.id)
        throw new ArchiveAssetLookupError(
          "invalid",
          "More than one matching archive asset",
        );
      found = asset.id;
    }
    const next = result.data.next;
    if (!next) return found ? { id: found } : null;
    if (seen.has(next)) break;
    seen.add(next);
    query.set("next", next);
  }
  throw new ArchiveAssetLookupError(
    "invalid",
    "Archive asset search was incomplete",
  );
}

function httpsUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid archive URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hash ||
    raw.includes("\\") ||
    /\s/.test(raw)
  )
    throw new Error("Invalid archive URL");
  return url;
}

// GCS signs both its path-style URL and the equivalent bucket subdomain.
// Convert them to the same bucket/key before checking the provider's URL.
function gcsLocation(url: URL) {
  const publicHost = "storage.googleapis.com";
  const suffix = "." + publicHost;
  const components = url.pathname.slice(1).split("/");
  const bucket =
    url.hostname === publicHost
      ? components.shift()
      : url.hostname.endsWith(suffix)
        ? url.hostname.slice(0, -suffix.length)
        : undefined;
  if (
    !bucket ||
    !SEGMENT.test(bucket) ||
    !components.length ||
    components.some((component) => !SEGMENT.test(component))
  )
    return null;
  return { bucket, key: components.join("/") };
}

function validatedDownload(
  asset: z.infer<typeof metadataSchema>,
  raw: string,
  organizationId: string,
  network: "mainnet" | "sandbox",
) {
  const stored = httpsUrl(asset.url),
    download = httpsUrl(raw);
  const parts = asset.path.split("/");
  if (parts.some((part) => !SEGMENT.test(part)))
    throw new Error("Invalid archive storage path");
  if (asset.provider === "gcs") {
    const storedLocation = gcsLocation(stored);
    const signedLocation = gcsLocation(download);
    const wrong = [
      [!storedLocation, "storage location"],
      [storedLocation?.key !== asset.path, "stored path"],
      [
        parts[0] !== organizationId ||
          parts[1] !== "assets" ||
          parts.length < 3,
        "workspace path",
      ],
      [!!stored.search, "stored URL parameters"],
      [
        !signedLocation || storedLocation?.bucket !== signedLocation.bucket,
        "download bucket",
      ],
      [signedLocation?.key !== asset.path, "download path"],
      [!download.searchParams.get("X-Goog-Signature"), "download signature"],
    ]
      .filter(([failure]) => failure)
      .map(([, label]) => label);
    if (wrong.length)
      throw new ArchiveStorageReadError(
        `Private asset location could not be verified (${wrong.join(", ")}; ${download.hostname}).`,
      );
    return { url: download.href, ipfsPath: null };
  }
  const cid = parts[0];
  if (
    !cid ||
    !CID.test(cid) ||
    asset.hash !== cid ||
    stored.pathname !== "/ipfs/" + asset.path ||
    stored.search ||
    download.search ||
    stored.origin !== download.origin ||
    stored.pathname !== download.pathname
  ) {
    throw new Error("IPFS download location differs from the archive CID");
  }
  // The API may return a different gateway after a provider migration. Only
  // dispatch to a known gateway, deriving a neutral URL from the CID otherwise.
  const host = download.hostname;
  if (
    host ===
    (network === "mainnet" ? "ipfs-sandbox.dual.network" : "ipfs.dual.network")
  )
    throw new Error("Archive gateway belongs to a different network.");
  const known =
    [
      "ipfs.io",
      "dweb.link",
      "gateway.pinata.cloud",
      "ipfs.dual.network",
      "ipfs-sandbox.dual.network",
    ].includes(host) || /^[a-z0-9-]+\.mypinata\.cloud$/.test(host);
  return {
    url: known ? download.href : "https://ipfs.io/ipfs/" + asset.path,
    ipfsPath: asset.path,
  };
}

export async function readVerifiedDualArchiveAsset(
  context: ArchiveContext,
  presence: ArchivePresence,
  input: AssetName & { id: string; sha256: string },
) {
  checkName(input);
  if (!DUAL_ID_PATTERN.test(input.id) || !/^[0-9a-f]{64}$/.test(input.sha256))
    throw new Error("Invalid archive verification reference");
  const path = "/" + input.id;
  const parsed = metadataSchema.safeParse(
    await apiJson(context, presence, path),
  );
  if (!parsed.success)
    throw new ArchiveStorageReadError(
      `Unexpected asset metadata fields (${parsed.error.issues.map((issue) => issue.path.join(".")).join(", ")}).`,
    );
  const asset = parsed.data;
  if (!matches(asset, input) || asset.id !== input.id)
    throw new Error("Archive metadata differs from the expected asset");
  const linkResult = z
    .object({ url: z.string().max(8192) })
    .safeParse(
      await apiJson(context, presence, path + "/download?noRedirect=true"),
    );
  if (!linkResult.success)
    throw new ArchiveStorageReadError(
      "The asset API did not return a download URL.",
    );
  const link = linkResult.data;
  const { url, ipfsPath } = validatedDownload(
    asset,
    link.url,
    presence.workspace.organizationId,
    workspaceNetwork(context.transport.bases),
  );
  if (asset.provider === "gcs") {
    // Dual's omitted boolean represents the private default. Confirm the
    // unsigned URL denies access as GCS also signs downloads of public assets.
    const fetchImpl = context.transport.fetch ?? globalThis.fetch;
    let unsigned: Response;
    try {
      unsigned = await fetchImpl(asset.url, {
        method: "HEAD",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Archive privacy could not be verified");
    }
    await unsigned.body?.cancel();
    if (![401, 403, 404].includes(unsigned.status))
      throw new Error("GCS archive privacy could not be verified");
  }
  const bytes = await fetchBytes(context, url, { method: "GET" }, asset.size);
  if (
    bytes.length !== asset.size ||
    createHash("sha256").update(bytes).digest("hex") !== input.sha256
  ) {
    throw new Error("Archive bytes differ from the expected SHA-256");
  }
  return { id: asset.id, ipfsPath, bytes };
}

export async function readRecordedDualArchiveCopy(
  context: ArchiveContext,
  presence: ArchivePresence,
  input: AssetName & { copies: ArchiveCopies; sha256: string },
) {
  const { provider, name, copies, sha256 } = input;
  const asset = await readVerifiedDualArchiveAsset(context, presence, {
    provider,
    name,
    id: provider === "gcs" ? copies.dualStorageId : copies.dualIpfsId,
    sha256,
  });
  if (provider === "ipfs" && `/ipfs/${asset.ipfsPath}` !== copies.ipfsPath)
    throw new Error("The encrypted copy now has a different IPFS path.");
  return asset.bytes;
}

export async function verifyDualArchiveAsset(
  context: ArchiveContext,
  presence: ArchivePresence,
  input: AssetName & { id: string; sha256: string },
) {
  const { id, ipfsPath } = await readVerifiedDualArchiveAsset(
    context,
    presence,
    input,
  );
  return { id, ipfsPath };
}
