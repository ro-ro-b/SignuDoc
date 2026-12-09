import { ed25519 } from "@noble/curves/ed25519";
import type { BriefEvent } from "../../../scripts/agent-briefs/protocol.mjs";
import { browserSha256 } from "../dual-archive/browser-crypto.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

const utf8 = new TextEncoder();
const uuid =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
export const jobIdPattern = new RegExp("^" + uuid + "$");
const codePattern = new RegExp(
  "^SDI1\\.(" + uuid + ")\\.([0-9]|1[01])\\.([A-Za-z0-9_-]{43})$",
);
export const hashPattern = /^[0-9a-f]{64}$/;
// RFC 8410 Ed25519 SubjectPublicKeyInfo precedes the 32-byte public point.
const spkiPrefix = Uint8Array.of(
  0x30,
  0x2a,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x03,
  0x21,
  0x00,
);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const bytes = (base64Text: string) =>
  Uint8Array.from(atob(base64Text), (c) => c.charCodeAt(0));
const pem = (der: Uint8Array) =>
  "-----BEGIN PUBLIC KEY-----\n" + base64(der) + "\n-----END PUBLIC KEY-----\n";
function publicDer(key: string) {
  const match =
    /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/]{59}=)\n-----END PUBLIC KEY-----\n$/.exec(
      key,
    );
  if (!match) throw Error("The signed brief contains an invalid public key.");
  const der = bytes(match[1]);
  if (key !== pem(der) || !spkiPrefix.every((value, i) => der[i] === value))
    throw Error("The signed brief contains an invalid public key.");
  return der;
}

export type SellerGrant = {
  slot: number;
  invitationKeyHash: string;
  invitationPublicKey: string;
  invitationSignature: string;
  sellerPublicKey: string;
};
const proofMessage = (
  jobId: string,
  slot: number,
  invitationKeyHash: string,
  sellerPublicKey: string,
) =>
  utf8.encode(
    canonicalJson({ jobId, slot, invitationKeyHash, sellerPublicKey }),
  );

/** Convert the invitation seed into a public, single-seller authorization. */
export async function bindInvitation(
  jobId: string,
  code: string,
  sellerPublicKey: string,
): Promise<SellerGrant> {
  const match = typeof code === "string" && codePattern.exec(code.trim());
  if (!match || match[1] !== jobId)
    throw Error("Use the buyer’s complete private invitation for this brief.");
  const slot = Number(match[2]);
  const seed = bytes(match[3].replaceAll("-", "+").replaceAll("_", "/"));
  try {
    if (
      base64(seed)
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "") !== match[3]
    )
      throw Error("The private invitation is incomplete.");
    const der = new Uint8Array([...spkiPrefix, ...ed25519.getPublicKey(seed)]);
    const invitationKeyHash = await browserSha256(der);
    return {
      slot,
      sellerPublicKey,
      invitationKeyHash,
      invitationPublicKey: pem(der),
      invitationSignature: base64(
        ed25519.sign(
          proofMessage(jobId, slot, invitationKeyHash, sellerPublicKey),
          seed,
        ),
      ),
    };
  } finally {
    seed.fill(0);
  }
}

async function verifySignature(
  key: string,
  signature: string,
  message: Uint8Array<ArrayBuffer>,
) {
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature))
    return false;
  const decoded = bytes(signature);
  if (base64(decoded) !== signature) return false;
  const publicKey = await crypto.subtle.importKey(
    "spki",
    publicDer(key),
    "Ed25519",
    false,
    ["verify"],
  );
  return crypto.subtle.verify("Ed25519", publicKey, decoded, message);
}
export async function verifyGrant(
  jobId: string,
  grant: SellerGrant,
  invitationHashes: string[],
) {
  if (
    !Number.isInteger(grant.slot) ||
    grant.slot < 0 ||
    invitationHashes[grant.slot] !== grant.invitationKeyHash ||
    (await browserSha256(publicDer(grant.invitationPublicKey))) !==
      grant.invitationKeyHash ||
    !(await verifySignature(
      grant.invitationPublicKey,
      grant.invitationSignature,
      proofMessage(
        jobId,
        grant.slot,
        grant.invitationKeyHash,
        grant.sellerPublicKey,
      ),
    ))
  )
    throw Error(
      "This invitation does not match a seller slot in the buyer’s signed brief.",
    );
}

type EventCore = Omit<BriefEvent, "hash" | "signature">;
const hashCore = (core: EventCore) =>
  browserSha256(utf8.encode(canonicalJson(core)));
export async function signEvent(
  jobId: string,
  previousHash: string,
  type: "enroll_seller" | "offer",
  body: Record<string, unknown>,
  publicKey: string,
  privateKey: CryptoKey,
): Promise<BriefEvent> {
  const core: EventCore = {
    version: 1,
    jobId,
    previousHash,
    type,
    body,
    publicKey,
  };
  const hash = await hashCore(core);
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", privateKey, utf8.encode(hash)),
  );
  return { ...core, hash, signature: base64(signature) };
}

export type Proposal = { amountMinor: number; currency: "AUD"; terms: string };
export function checkProposal(
  body: Record<string, unknown>,
  pricing: "paid" | "unpaid",
): asserts body is Proposal {
  const { amountMinor, currency, terms } = body;
  if (
    Object.keys(body).sort().join() !== "amountMinor,currency,terms" ||
    typeof amountMinor !== "number" ||
    !Number.isSafeInteger(amountMinor) ||
    amountMinor < 0 ||
    amountMinor > 100_000_000_000 ||
    (pricing === "paid" ? amountMinor === 0 : amountMinor !== 0) ||
    currency !== "AUD" ||
    typeof terms !== "string" ||
    !terms.trim() ||
    terms.length > 8_000
  )
    throw Error("Review the AUD amount and quote terms for this brief.");
}
const invalidHistory = () =>
  Error("The buyer’s signed brief history could not be verified.");
const terminalEvents = [
  "delivery",
  "revision",
  "correction",
  "accept_delivery",
];

/** The API applies the complete protocol. Recheck the signed chain and quote authority in this browser. */
export async function verifyQuoteHistory(jobId: string, events: BriefEvent[]) {
  if (
    !jobIdPattern.test(jobId) ||
    !Array.isArray(events) ||
    events.length < 1 ||
    events.length > 128
  )
    throw invalidHistory();
  const first = events[0];
  if (first?.type !== "brief" || first.body?.publicDemo !== true)
    throw invalidHistory();
  const { pricing, invitedSellerKeyHashes, sellerPublicKey, sellerPublicKeys } =
    first.body;
  if (pricing !== "paid" && pricing !== "unpaid") throw invalidHistory();
  if (!Array.isArray(invitedSellerKeyHashes) || !invitedSellerKeyHashes.length)
    throw Error(
      "The buyer’s signed brief has no private seller invitation slots.",
    );
  if (
    invitedSellerKeyHashes.length > 12 ||
    new Set(invitedSellerKeyHashes).size !== invitedSellerKeyHashes.length ||
    !invitedSellerKeyHashes.every(
      (v) => typeof v === "string" && hashPattern.test(v),
    )
  )
    throw invalidHistory();
  const sellers = new Set<string>([
    ...(typeof sellerPublicKey === "string" ? [sellerPublicKey] : []),
    ...(Array.isArray(sellerPublicKeys) ? sellerPublicKeys : []),
  ]);
  if (sellers.has(first.publicKey)) throw invalidHistory();
  const slots = new Map<number, string>();
  const offers = new Map<string, string>();
  let acceptedSeller: string | undefined;
  for (const [i, event] of events.entries()) {
    if (
      !event ||
      Object.keys(event).sort().join() !==
        "body,hash,jobId,previousHash,publicKey,signature,type,version" ||
      event.version !== 1 ||
      event.jobId !== jobId ||
      event.previousHash !== (i ? events[i - 1].hash : null) ||
      !event.body ||
      typeof event.body !== "object" ||
      Array.isArray(event.body)
    )
      throw invalidHistory();
    const { hash, signature, ...core } = event;
    if (
      hash !== (await hashCore(core)) ||
      !(await verifySignature(event.publicKey, signature, utf8.encode(hash)))
    )
      throw invalidHistory();
    if (i === 0) continue;
    if (acceptedSeller) {
      const sellerAction =
        event.type === "delivery" || event.type === "revision";
      if (
        !terminalEvents.includes(event.type) ||
        event.publicKey !== (sellerAction ? acceptedSeller : first.publicKey)
      )
        throw invalidHistory();
    } else if (event.type === "enroll_seller") {
      const b = event.body;
      if (
        Object.keys(b).sort().join() !==
          "invitationPublicKey,invitationSignature,sellerPublicKey,slot" ||
        typeof b.slot !== "number" ||
        typeof b.invitationPublicKey !== "string" ||
        typeof b.invitationSignature !== "string" ||
        b.sellerPublicKey !== event.publicKey ||
        slots.has(b.slot) ||
        sellers.has(event.publicKey) ||
        event.publicKey === first.publicKey
      )
        throw invalidHistory();
      await verifyGrant(
        jobId,
        {
          slot: b.slot,
          invitationPublicKey: b.invitationPublicKey,
          invitationSignature: b.invitationSignature,
          sellerPublicKey: event.publicKey,
          invitationKeyHash: invitedSellerKeyHashes[b.slot],
        },
        invitedSellerKeyHashes,
      );
      slots.set(b.slot, event.publicKey);
      sellers.add(event.publicKey);
    } else if (event.type === "offer") {
      if (
        !sellers.has(event.publicKey) ||
        (!sellerPublicKeys && !slots.size && offers.size > 0)
      )
        throw invalidHistory();
      checkProposal(event.body, pricing);
      offers.set(event.hash, event.publicKey);
    } else if (event.type === "accept") {
      const chosen = event.body.offerHash;
      if (
        event.publicKey !== first.publicKey ||
        typeof chosen !== "string" ||
        !offers.has(chosen)
      )
        throw invalidHistory();
      acceptedSeller = offers.get(chosen);
    } else throw invalidHistory();
  }
  return {
    first,
    pricing: pricing as "paid" | "unpaid",
    invitationHashes: invitedSellerKeyHashes as string[],
    slots,
    accepted: !!acceptedSeller,
    events,
    latestHash: events[events.length - 1].hash,
  };
}
export type QuoteHistory = Awaited<ReturnType<typeof verifyQuoteHistory>>;
