import {
  existingSeller,
  getOrCreateSeller,
} from "../agent-pilot-browser/identity-store.ts";
import { browserSha256 } from "../dual-archive/browser-crypto.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  maxFileBytes,
  privateJobProtocol,
  type JobEvent,
  type JobFile,
  type SellerRequest,
} from "./protocol.ts";

// One nonextractable, independently generated device key survives across private
// jobs so repeat invitations can require their original seller.
const identitySlot = "signudoc.private-jobs.seller.v1";
export const privateSeller = () => existingSeller(identitySlot);
export const connectPrivateSeller = () => getOrCreateSeller(identitySlot);
type DeviceKey = NonNullable<Awaited<ReturnType<typeof privateSeller>>>;
export class RoomHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export async function jsonRequest<T>(
  url: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new RoomHttpError(
      response.status,
      body.error || "The private room could not be opened. Try again.",
    );
  return body as T;
}
export function buyerUrl(jobId: string) {
  return "/api/private-agent-jobs/" + encodeURIComponent(jobId);
}
export function previewWithInvite<T>(jobId: string, invite: string) {
  return jsonRequest<T>(buyerUrl(jobId) + "/seller", {
    headers: { Authorization: "Bearer " + invite },
    credentials: "omit",
  });
}
export async function sellerAction<T>(
  jobId: string,
  key: DeviceKey,
  operation: SellerRequest["operation"],
  body: Record<string, unknown>,
  expectedVersion: number | null,
  invite?: string,
) {
  const request = {
    protocol: privateJobProtocol,
    jobId,
    operation,
    requestId: crypto.randomUUID(),
    issuedAt: Date.now(),
    expectedVersion,
    publicKey: key.seller.publicKeyPem,
    body,
  };
  const signature = await crypto.subtle.sign(
    "Ed25519",
    key.privateKey,
    new TextEncoder().encode(canonicalJson(request)),
  );
  return jsonRequest<T>(buyerUrl(jobId) + "/seller", {
    method: "POST",
    credentials: "omit",
    headers: {
      "content-type": "application/json",
      ...(invite ? { Authorization: "Bearer " + invite } : {}),
    },
    body: JSON.stringify({
      ...request,
      signature: btoa(String.fromCharCode(...new Uint8Array(signature))),
    }),
  });
}
export async function fileForDelivery(
  file: File,
): Promise<Record<string, string>> {
  if (file.size < 1 || file.size > maxFileBytes)
    throw Error("Choose a file between 1 byte and 2 MiB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return {
    filename: file.name,
    contentBase64: btoa(binary),
    sha256: await browserSha256(bytes),
  };
}
async function verifyDeliveryBytes(file: JobFile, expected: string) {
  const mismatch = () =>
    Error("The retrieved bytes differ from the signed delivery.");
  if (
    file?.sha256 !== expected ||
    typeof file.contentBase64 !== "string" ||
    file.contentBase64.length > 4 * Math.ceil(maxFileBytes / 3)
  )
    throw mismatch();
  let binary: string;
  try {
    binary = atob(file.contentBase64);
  } catch {
    throw mismatch();
  }
  if (!binary.length || binary.length > maxFileBytes) throw mismatch();
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  if ((await browserSha256(bytes)) !== expected) throw mismatch();
  return bytes;
}

export type VerifiedDeliveryFile = {
  filename: string;
  bytes: Uint8Array<ArrayBuffer>;
};

export async function readVerifiedDeliveryFile(
  jobId: string,
  delivery: JobEvent,
  sellerKey?: DeviceKey,
): Promise<VerifiedDeliveryFile> {
  const { filename, sha256, size } = delivery.body;
  if (
    delivery.kind !== "deliver" ||
    delivery.actor !== "seller" ||
    typeof filename !== "string" ||
    typeof sha256 !== "string" ||
    typeof size !== "number"
  )
    throw Error("This job has no matching delivery file.");
  const file = sellerKey
    ? await sellerAction<JobFile>(
        jobId,
        sellerKey,
        "read_file",
        { deliveryId: delivery.requestId },
        null,
      )
    : await jsonRequest<JobFile>(
        `${buyerUrl(jobId)}?file=${encodeURIComponent(delivery.requestId)}`,
      );
  const bytes = await verifyDeliveryBytes(file, sha256);
  if (file.filename !== filename || bytes.length !== size)
    throw Error(
      "The retrieved file does not match the signed delivery details.",
    );
  return { filename, bytes };
}

export async function downloadVerifiedFile(file: JobFile, expected: string) {
  const bytes = await verifyDeliveryBytes(file, expected);
  savePrivateDownload(
    file.filename,
    new Blob([bytes], { type: "application/octet-stream" }),
  );
}

export async function openVerifiedFile(
  load: () => Promise<VerifiedDeliveryFile>,
  previewFile = true,
) {
  const trigger =
    previewFile && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const file = await load();
  if (previewFile) {
    try {
      const { showDeliveryPreview } = await import("./delivery-preview.ts");
      if (showDeliveryPreview(file, trigger)) return "opened" as const;
    } catch {
      // A browser that cannot open a dialog still offers the verified file.
    }
  }
  savePrivateDownload(
    file.filename,
    new Blob([file.bytes], { type: "application/octet-stream" }),
  );
  return "downloaded" as const;
}

export async function compareLocalDeliveryFile(
  file: File,
  expected: { size: number; sha256: string },
) {
  const sha256 =
    file.size <= maxFileBytes
      ? await browserSha256(new Uint8Array(await file.arrayBuffer()))
      : null;
  return {
    filename: file.name,
    size: file.size,
    sha256,
    matched: sha256 === expected.sha256 && file.size === expected.size,
  };
}

export function savePrivateDownload(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
