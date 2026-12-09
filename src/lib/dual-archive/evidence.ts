import {
  DUAL_MAINNET_ORIGIN,
  type WorkspaceNetwork,
} from "../dual-workspace/protocol.ts";
import { z } from "zod";
import {
  checkAgainstDual,
  DUAL_SANDBOX_ORIGIN,
} from "../../../public/verify/tenant/record-check.js";
import type { TenantTransport } from "../dual-tenant/client.ts";
import { HEX64_PATTERN } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { readArchiveResponse } from "./ipfs.ts";
import {
  archiveDigest,
  archiveNetwork,
  archiveRecoveryOrigin,
  proveArchiveReceipt,
  type ArchiveRecoveryManifest,
} from "./proof.ts";

export const MAX_ARCHIVE_EVIDENCE_BYTES = 8 * 1024 * 1024;
const MAX_PUBLIC_READS = 48;
const MAX_DUAL_RESPONSE_BYTES = 512 * 1024;
const SCHEMA = "signudoc-dual-archive-evidence-v1";
const PATH =
  /^\/public\/(?:action-logs|templates\/[0-9a-f]{24}|objects\/[0-9a-f]{24}(?:\/state-changes)?)$/;
const publicJsonSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()),
]);
const evidenceSchema = z.strictObject({
  schema: z.literal(SCHEMA),
  origin: z.enum([DUAL_SANDBOX_ORIGIN, DUAL_MAINNET_ORIGIN]),
  observedAt: z.iso.datetime(),
  // A manifest commitment with the recovery key excluded.
  kitSha256: z.string().regex(HEX64_PATTERN),
  responses: z
    .array(
      z.strictObject({
        path: z.string().max(512),
        json: publicJsonSchema,
      }),
    )
    .min(1)
    .max(MAX_PUBLIC_READS),
});

export type ArchiveDualRead = (
  url: string,
  signal?: AbortSignal | null,
) => Promise<{ status: number; json: unknown }>;

function archivePublicReadUrl(text: string, origin = DUAL_SANDBOX_ORIGIN): URL {
  const url = new URL(text);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    !PATH.test(url.pathname)
  )
    throw new Error("Unexpected archive evidence request.");
  return url;
}

export function archivePublicReader(
  fetchImpl: typeof fetch = globalThis.fetch,
): ArchiveDualRead {
  return async (text, signal) => {
    const response = await fetchImpl(
      archivePublicReadUrl(
        text,
        new URL(text).origin === DUAL_MAINNET_ORIGIN
          ? DUAL_MAINNET_ORIGIN
          : DUAL_SANDBOX_ORIGIN,
      ),
      {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: signal ?? AbortSignal.timeout(20_000),
        headers: { accept: "application/json" },
      },
    );
    return {
      status: response.status,
      json: JSON.parse(
        (await readArchiveResponse(response, MAX_DUAL_RESPONSE_BYTES)).toString(
          "utf8",
        ),
      ),
    };
  };
}
export const readArchivePublicJson: ArchiveDualRead = (text, signal) =>
  archivePublicReader()(text, signal);

export function archiveEvidenceTransport(
  read: ArchiveDualRead,
  network: WorkspaceNetwork = "sandbox",
): TenantTransport {
  const origin =
    network === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  return {
    bases: {
      identity: origin,
      sandbox: DUAL_SANDBOX_ORIGIN,
      mainnet: DUAL_MAINNET_ORIGIN,
      network,
    },
    fetch: async (request, init) => {
      if (
        init?.method !== "GET" ||
        init.body !== undefined ||
        new Headers(init.headers).has("authorization")
      )
        throw new Error("Archive evidence only supports public reads.");
      const url = request instanceof Request ? request.url : String(request);
      const result = await read(
        archivePublicReadUrl(url, origin).href,
        init.signal,
      );
      return Response.json(result.json, { status: result.status });
    },
  };
}

function requestKey(url: URL) {
  url.searchParams.delete("_cb");
  url.searchParams.sort();
  return url.pathname + url.search;
}

function manifestHash(kit: ArchiveRecoveryManifest) {
  const {
    schema,
    ownerAddress,
    agreementRecord,
    copies,
    receipt,
    storageConfirmations,
  } = kit;
  return archiveDigest(
    canonicalJson({
      schema,
      ownerAddress,
      agreementRecord,
      copies,
      receipt,
      storageConfirmations,
    }),
  );
}

export function captureArchiveEvidence(
  readPublic: ArchiveDualRead,
  network: WorkspaceNetwork = "sandbox",
) {
  const origin =
    network === "mainnet" ? DUAL_MAINNET_ORIGIN : DUAL_SANDBOX_ORIGIN;
  const responses = new Map<string, z.infer<typeof publicJsonSchema>>();
  let usedBytes = 0;

  const read: ArchiveDualRead = async (rawUrl, signal) => {
    const url = archivePublicReadUrl(rawUrl, origin);
    const result = await readPublic(url.href, signal);
    if (result.status !== 200) return result;
    const key = requestKey(url);
    const json = publicJsonSchema.parse(result.json);
    if (responses.has(key)) {
      if (canonicalJson(responses.get(key)) !== canonicalJson(json))
        throw new Error("Dual evidence changed during capture.");
    } else {
      usedBytes += Buffer.byteLength(JSON.stringify(json));
      if (
        key.length > 512 ||
        responses.size >= MAX_PUBLIC_READS ||
        usedBytes > MAX_ARCHIVE_EVIDENCE_BYTES
      )
        throw new Error("Dual archive evidence exceeds the size limit.");
      responses.set(key, json);
    }
    return result;
  };

  return {
    read,
    bytes(kit: ArchiveRecoveryManifest) {
      if (archiveRecoveryOrigin(kit) !== origin)
        throw new Error("Archive evidence network mismatch.");
      const evidence = evidenceSchema.parse({
        schema: SCHEMA,
        origin,
        observedAt: new Date().toISOString(),
        kitSha256: manifestHash(kit),
        responses: Array.from(responses, ([path, json]) => ({
          path,
          json,
        })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      });
      const bytes = Buffer.from(JSON.stringify(evidence) + "\n");
      if (bytes.byteLength > MAX_ARCHIVE_EVIDENCE_BYTES)
        throw new Error("Dual archive evidence exceeds the size limit.");
      return bytes;
    },
  };
}

export async function captureArchiveRecordEvidence(
  kit: ArchiveRecoveryManifest,
  fetchImpl: typeof fetch = globalThis.fetch,
) {
  const network = archiveNetwork(kit.receipt.snapshot);
  archiveRecoveryOrigin(kit);
  const capture = captureArchiveEvidence(
    archivePublicReader(fetchImpl),
    network,
  );
  await proveArchiveReceipt(
    archiveEvidenceTransport(capture.read, network),
    kit.ownerAddress,
    kit.receipt,
    true,
  );
  // This captures the registered agreement and its digest. Recovery separately
  // verifies the actual ciphertext, decrypted file and whole-file seal.
  const result = await checkAgainstDual({
    record: kit.agreementRecord,
    fileSha256: kit.receipt.snapshot.sealed_pdf_sha256,
    getJson: capture.read,
  });
  if (result.outcome !== "pass")
    throw new Error(
      "The completed agreement could not be recorded as evidence.",
    );
  return capture.bytes(kit);
}

export function openArchiveEvidence(
  bytes: Buffer,
  expectedSha256: string,
  kit: ArchiveRecoveryManifest,
) {
  if (
    !HEX64_PATTERN.test(expectedSha256) ||
    bytes.byteLength > MAX_ARCHIVE_EVIDENCE_BYTES ||
    archiveDigest(bytes) !== expectedSha256
  )
    throw new Error("The archive evidence fingerprint did not match.");
  const evidence = evidenceSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (evidence.kitSha256 !== manifestHash(kit))
    throw new Error("The archive evidence is for a different recovery kit.");

  const origin = archiveRecoveryOrigin(kit);
  if (evidence.origin !== origin)
    throw new Error("Archive evidence network mismatch.");
  const responses = new Map<string, z.infer<typeof publicJsonSchema>>();
  for (const { path, json } of evidence.responses) {
    const url = archivePublicReadUrl(origin + path, origin);
    if (requestKey(url) !== path || responses.has(path))
      throw new Error("The archive evidence contains an invalid response.");
    responses.set(path, json);
  }
  const used = new Set<string>();
  const read: ArchiveDualRead = async (rawUrl) => {
    const key = requestKey(archivePublicReadUrl(rawUrl, origin));
    const json = responses.get(key);
    if (!json)
      throw new Error("A required public Dual response was not saved.");
    used.add(key);
    return { status: 200, json };
  };
  return {
    read,
    observedAt: evidence.observedAt,
    assertComplete() {
      if (used.size !== responses.size)
        throw new Error("The archive evidence contains unrelated responses.");
    },
  };
}
