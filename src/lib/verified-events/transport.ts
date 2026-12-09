import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  sign,
} from "node:crypto";
import { request, type RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import { checkServerIdentity } from "node:tls";
import { isIPv4 } from "node:net";
import { canonicalJson } from "../utils/canonical-json.ts";
import type { TenantKey } from "../dual-tenant/crypto.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export type Destination = {
  id: string;
  label: string;
  url: string;
  ipv4: string;
};
export const destinationDigest = (target: Destination) =>
  hash(canonicalJson({ id: target.id, url: target.url, ipv4: target.ipv4 }));
const unavailable = () =>
  new TenantError(
    "not_ready",
    "The deployment’s webhook destination registry is unavailable.",
    503,
  );
function publicIPv4(value: string) {
  if (!isIPv4(value)) return false;
  const [a = 0, b = 0, c = 0] = value.split(".").map(Number);
  // Only globally routable unicast. Reserve the special-purpose and test ranges too.
  return (
    a !== 0 &&
    a !== 10 &&
    a !== 127 &&
    a < 224 &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) &&
    !(a === 203 && b === 0 && c === 113)
  );
}
export function parseDestinations(source: string | undefined): Destination[] {
  if (!source?.trim()) return [];
  try {
    const raw: unknown = JSON.parse(source);
    if (!Array.isArray(raw) || raw.length > 20) throw unavailable();
    const ids = new Set<string>();
    return raw.map((r: unknown) => {
      if (!r || typeof r !== "object" || Array.isArray(r)) throw unavailable();
      const v = r as Record<string, unknown>;
      if (
        Object.keys(v).sort().join(",") !== "id,ipv4,label,url" ||
        typeof v.id !== "string" ||
        !/^[a-z0-9][a-z0-9-]{0,47}$/.test(v.id) ||
        ids.has(v.id) ||
        typeof v.label !== "string" ||
        !v.label.trim() ||
        v.label.length > 100 ||
        typeof v.url !== "string" ||
        v.url.length > 1500 ||
        typeof v.ipv4 !== "string" ||
        !publicIPv4(v.ipv4)
      )
        throw unavailable();
      const u = new URL(v.url);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        u.port ||
        u.search ||
        u.hash ||
        u.href !== v.url ||
        !/^(?:[a-z0-9](?:[-a-z0-9]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname)
      )
        throw unavailable();
      ids.add(v.id);
      return { id: v.id, label: v.label.trim(), url: u.href, ipv4: v.ipv4 };
    });
  } catch {
    throw unavailable();
  }
}
export function subscriptionKey(
  key: TenantKey,
  workspace: string,
  subscription: string,
) {
  const seed = Buffer.from(
    hkdfSync(
      "sha256",
      key.key,
      Buffer.from("signudoc/webhook/ed25519/v1"),
      Buffer.from(canonicalJson([workspace, subscription])),
      32,
    ),
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]),
    format: "der",
    type: "pkcs8",
  });
  return {
    publicKey: createPublicKey(privateKey)
      .export({ format: "pem", type: "spki" })
      .toString(),
    sign: (body: string) =>
      sign(null, Buffer.from(body, "utf8"), privateKey).toString("base64url"),
  };
}
export type Headers = Record<string, string>;
export type Handoff = (
  destination: Destination,
  body: string,
  headers: Headers,
) => Promise<number>;
/** Connect to this configured address directly, verify the DNS name against TLS,
 * and read only the first response status. Node's HTTPS client never follows redirects. */
type SendRequest = (
  options: RequestOptions,
  receive: (res: IncomingMessage) => void,
) => {
  once(event: "error", onError: (error: Error) => void): void;
  end(body: string): void;
};
export const webhookTransport =
  (send: SendRequest): Handoff =>
  (destination, body, headers) =>
    new Promise((resolve, reject) => {
      const url = new URL(destination.url);
      if (
        !publicIPv4(destination.ipv4) ||
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      ) {
        reject(unavailable());
        return;
      }
      const req = send(
        {
          protocol: "https:",
          hostname: destination.ipv4,
          port: 443,
          servername: url.hostname,
          method: "POST",
          path: url.pathname,
          agent: false,
          rejectUnauthorized: true,
          checkServerIdentity: (_name, cert) =>
            checkServerIdentity(url.hostname, cert),
          minVersion: "TLSv1.2",
          signal: AbortSignal.timeout(5000),
          maxHeaderSize: 8192,
          headers: {
            ...headers,
            host: url.hostname,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.destroy();
          resolve(status);
        },
      );
      req.once("error", reject);
      req.end(body);
    });
export const postWebhook = webhookTransport(request);
export const signedText = (
  subscription: string,
  event: string,
  timestamp: string,
  body: string,
) => ["signudoc.webhook.v1", subscription, event, timestamp, body].join("\n");
