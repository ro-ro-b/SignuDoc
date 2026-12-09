import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
} from "node:crypto";

const MAX_EVENTS = 128;
const MAX_TEXT = 4_000;
const MAX_TITLE = 240;
const MAX_TERMS = 8_000;
const MAX_AMOUNT = 100_000_000_000; // AUD 1 billion, in cents.
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const TYPES = new Set([
  "brief",
  "offer",
  "counter",
  "accept",
  "enroll_seller",
  "delivery",
  "correction",
  "revision",
  "accept_delivery",
]);
const MAX_ARTIFACT_BYTES = 16_384;

function fail(message) {
  throw new TypeError(`Invalid agent brief history: ${message}`);
}

function plain(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function keysExactly(value, keys) {
  return (
    plain(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function text(value, field, max = MAX_TEXT) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    fail(`${field} must be non-empty text no longer than ${max} characters`);
  return value;
}

export function canonical(value) {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (!plain(value)) fail("values must be JSON objects, arrays, or primitives");
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
    .join(",")}}`;
}

function canonicalPublicKey(value, field = "publicKey") {
  if (typeof value !== "string")
    fail(`${field} must be an Ed25519 SPKI PEM public key`);
  try {
    const key = createPublicKey(value);
    if (key.asymmetricKeyType !== "ed25519")
      fail(`${field} must be an Ed25519 key`);
    const canonicalPem = key.export({ type: "spki", format: "pem" }).toString();
    if (value !== canonicalPem)
      fail(`${field} must use canonical SPKI PEM encoding`);
    return canonicalPem;
  } catch (error) {
    if (
      error instanceof TypeError &&
      error.message.startsWith("Invalid agent brief history:")
    )
      throw error;
    fail(`${field} must be a valid Ed25519 SPKI PEM public key`);
  }
}

function eventCore(event) {
  return {
    version: event.version,
    jobId: event.jobId,
    type: event.type,
    previousHash: event.previousHash,
    body: event.body,
    publicKey: event.publicKey,
  };
}

function hashCore(event) {
  return createHash("sha256")
    .update(canonical(eventCore(event)))
    .digest("hex");
}

function assertEnvelope(event) {
  if (
    !keysExactly(event, [
      "version",
      "jobId",
      "type",
      "previousHash",
      "body",
      "publicKey",
      "hash",
      "signature",
    ])
  )
    fail("event has an unexpected schema");
  if (event.version !== 1) fail("event version must be 1");
  if (typeof event.jobId !== "string" || !UUID.test(event.jobId))
    fail("jobId must be a UUID");
  if (!TYPES.has(event.type)) fail("event type is not supported");
  if (
    event.previousHash !== null &&
    (typeof event.previousHash !== "string" || !HASH.test(event.previousHash))
  )
    fail("previousHash must be null or a SHA-256 hash");
  if (!plain(event.body)) fail("body must be an object");
  canonicalPublicKey(event.publicKey);
  if (typeof event.hash !== "string" || !HASH.test(event.hash))
    fail("hash must be a SHA-256 hash");
  if (
    typeof event.signature !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(event.signature) ||
    Buffer.from(event.signature, "base64").toString("base64") !==
      event.signature
  )
    fail("signature must be base64");
  if (hashCore(event) !== event.hash)
    fail("content hash does not match event content");
  const ok = verify(
    null,
    Buffer.from(event.hash, "utf8"),
    createPublicKey(event.publicKey),
    Buffer.from(event.signature, "base64"),
  );
  if (!ok) fail("signature does not verify");
}

function assertBriefBody(body) {
  const required = [
    "title",
    "request",
    "deliverable",
    "acceptanceCriteria",
    "pricing",
    "publicDemo",
  ];
  const optional = [
    "requesterName",
    "sellerPublicKey",
    "sellerPublicKeys",
    "invitedSellerKeyHashes",
    "spendingAuthorityId",
  ];
  if (
    !plain(body) ||
    !required.every((k) => Object.hasOwn(body, k)) ||
    Object.keys(body).some(
      (k) => !required.includes(k) && !optional.includes(k),
    )
  )
    fail("brief body has an unexpected schema");
  if (
    !body.sellerPublicKey &&
    !body.sellerPublicKeys &&
    !body.invitedSellerKeyHashes
  )
    fail("invite at least one seller");
  if (body.requesterName !== undefined)
    text(body.requesterName, "brief.requesterName", 120);
  text(body.title, "brief.title", MAX_TITLE);
  text(body.request, "brief.request");
  text(body.deliverable, "brief.deliverable");
  if (
    !Array.isArray(body.acceptanceCriteria) ||
    body.acceptanceCriteria.length < 1 ||
    body.acceptanceCriteria.length > 20
  )
    fail("brief.acceptanceCriteria must contain 1 to 20 items");
  body.acceptanceCriteria.forEach((item) =>
    text(item, "brief.acceptanceCriteria item", 1_000),
  );
  if (body.pricing !== "paid" && body.pricing !== "unpaid")
    fail("brief.pricing must be paid or unpaid");
  if (body.sellerPublicKey !== undefined)
    canonicalPublicKey(body.sellerPublicKey, "brief.sellerPublicKey");
  if (body.sellerPublicKeys !== undefined) {
    if (
      !Array.isArray(body.sellerPublicKeys) ||
      body.sellerPublicKeys.length < 1 ||
      body.sellerPublicKeys.length > 12
    )
      fail("brief.sellerPublicKeys must name 1 to 12 sellers");
    const keys = body.sellerPublicKeys.map((key) =>
      canonicalPublicKey(key, "brief.sellerPublicKeys item"),
    );
    if (
      (body.sellerPublicKey && !keys.includes(body.sellerPublicKey)) ||
      new Set(keys).size !== keys.length
    )
      fail("brief.sellerPublicKeys must be unique and include sellerPublicKey");
  }
  if (
    body.spendingAuthorityId !== undefined &&
    (typeof body.spendingAuthorityId !== "string" ||
      !UUID.test(body.spendingAuthorityId))
  )
    fail("brief.spendingAuthorityId must be a UUID");
  if (
    body.invitedSellerKeyHashes !== undefined &&
    (!Array.isArray(body.invitedSellerKeyHashes) ||
      body.invitedSellerKeyHashes.length < 1 ||
      body.invitedSellerKeyHashes.length > 12 ||
      body.invitedSellerKeyHashes.some(
        (hash) => typeof hash !== "string" || !HASH.test(hash),
      ) ||
      new Set(body.invitedSellerKeyHashes).size !==
        body.invitedSellerKeyHashes.length)
  )
    fail("brief.invitedSellerKeyHashes must contain unique invitation hashes");
  if (body.publicDemo !== true)
    fail(
      "brief.publicDemo must explicitly be true for the fictional public pilot",
    );
}

function assertDeliveryBody(body, field = "delivery") {
  if (
    !keysExactly(body, [
      "offerHash",
      "artifactName",
      "mimeType",
      "bytesBase64",
      "criteria",
    ])
  )
    fail(`${field} body has an unexpected schema`);
  if (typeof body.offerHash !== "string" || !HASH.test(body.offerHash))
    fail(`${field}.offerHash must be an offer hash`);
  text(body.artifactName, `${field}.artifactName`, 240);
  if (body.mimeType !== "text/plain" && body.mimeType !== "application/json")
    fail(`${field}.mimeType is not permitted`);
  if (
    typeof body.bytesBase64 !== "string" ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(body.bytesBase64) ||
    !body.bytesBase64.length ||
    Buffer.from(body.bytesBase64, "base64").toString("base64") !==
      body.bytesBase64 ||
    Buffer.from(body.bytesBase64, "base64").length > MAX_ARTIFACT_BYTES
  )
    fail(`${field}.bytesBase64 must contain bounded public fictional bytes`);
  if (
    !Array.isArray(body.criteria) ||
    body.criteria.length < 1 ||
    body.criteria.length > 20 ||
    body.criteria.some((item) => typeof item !== "boolean")
  )
    fail(`${field}.criteria must map criteria to booleans`);
}
function assertCorrectionBody(body) {
  if (
    !keysExactly(body, ["deliveryHash", "requestedChanges"]) ||
    typeof body.deliveryHash !== "string" ||
    !HASH.test(body.deliveryHash)
  )
    fail("correction must name a delivery hash");
  text(body.requestedChanges, "correction.requestedChanges");
}
function assertDeliveryAcceptBody(body) {
  if (
    !keysExactly(body, ["deliveryHash"]) ||
    typeof body.deliveryHash !== "string" ||
    !HASH.test(body.deliveryHash)
  )
    fail("accept_delivery must name a delivery hash");
}
function assertEnrollBody(body) {
  if (
    !keysExactly(body, [
      "slot",
      "invitationPublicKey",
      "invitationSignature",
      "sellerPublicKey",
    ]) ||
    !Number.isInteger(body.slot) ||
    body.slot < 0 ||
    typeof body.invitationSignature !== "string" ||
    !/^[A-Za-z0-9+/]{86}==$/.test(body.invitationSignature)
  )
    fail("enroll_seller has an invalid schema");
  canonicalPublicKey(
    body.invitationPublicKey,
    "enroll_seller.invitationPublicKey",
  );
  canonicalPublicKey(body.sellerPublicKey, "enroll_seller.sellerPublicKey");
}

function assertProposalShape(body) {
  if (!keysExactly(body, ["amountMinor", "currency", "terms"]))
    fail("proposal body has an unexpected schema");
  if (
    !Number.isSafeInteger(body.amountMinor) ||
    body.amountMinor < 0 ||
    body.amountMinor > MAX_AMOUNT
  )
    fail("proposal.amountMinor must be a safe, bounded integer");
  if (body.currency !== "AUD") fail("proposal.currency must be AUD");
  text(body.terms, "proposal.terms", MAX_TERMS);
}

function assertProposalBody(body, pricing) {
  assertProposalShape(body);
  if (
    (pricing === "paid" && body.amountMinor <= 0) ||
    (pricing === "unpaid" && body.amountMinor !== 0)
  )
    fail("proposal amount does not match the brief pricing");
}

function assertAcceptBody(body, offerHash) {
  if (
    !keysExactly(body, ["offerHash"]) ||
    typeof body.offerHash !== "string" ||
    !HASH.test(body.offerHash)
  )
    fail("accept body must contain a proposal offerHash");
  if (body.offerHash !== offerHash)
    fail("accept must name the latest proposal hash");
}

/** Make one immutable, Ed25519-signed protocol event. History ordering is checked by verifyHistory. */
export function makeEvent({ jobId, type, previousHash, body }, privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "ed25519")
    throw new TypeError("privateKeyPem must be an Ed25519 private key");
  const event = {
    version: 1,
    jobId,
    type,
    previousHash,
    body,
    publicKey: createPublicKey(privateKey)
      .export({ type: "spki", format: "pem" })
      .toString(),
  };
  // Validate everything except the generated integrity fields before signing.
  try {
    if (
      !UUID.test(jobId) ||
      !TYPES.has(type) ||
      (previousHash !== null &&
        (typeof previousHash !== "string" || !HASH.test(previousHash))) ||
      !plain(body)
    )
      fail("makeEvent received an invalid event shape");
    if (type === "brief") assertBriefBody(body);
    if (type === "offer" || type === "counter") assertProposalShape(body);
    if (
      type === "accept" &&
      (!keysExactly(body, ["offerHash"]) ||
        typeof body.offerHash !== "string" ||
        !HASH.test(body.offerHash))
    )
      fail("accept body must contain an offerHash");
    if (type === "enroll_seller") assertEnrollBody(body);
    if (type === "delivery" || type === "revision")
      assertDeliveryBody(body, type);
    if (type === "correction") assertCorrectionBody(body);
    if (type === "accept_delivery") assertDeliveryAcceptBody(body);
  } catch (error) {
    throw new TypeError(error.message);
  }
  event.hash = hashCore(event);
  event.signature = sign(
    null,
    Buffer.from(event.hash, "utf8"),
    privateKey,
  ).toString("base64");
  return event;
}

/** Verify and reduce a complete immutable fictional Sandbox negotiation history. */
export function verifyHistory(events) {
  if (!Array.isArray(events) || events.length < 1 || events.length > MAX_EVENTS)
    fail(`history must contain 1 to ${MAX_EVENTS} events`);
  let buyerPublicKey,
    sellerPublicKey,
    brief,
    pricing,
    offer = null,
    latestHash = null,
    proposer = null,
    acceptedOfferHash = null;
  let offers = [],
    selectedSellerPublicKey = null,
    delivery = null,
    correction = null,
    acceptedDeliveryHash = null,
    sellers = new Set(),
    consumedSlots = new Set();
  let jobId;
  events.forEach((event, index) => {
    assertEnvelope(event);
    if (index === 0) {
      if (event.type !== "brief" || event.previousHash !== null)
        fail("history must begin with a buyer brief with no previousHash");
      assertBriefBody(event.body);
      jobId = event.jobId;
      buyerPublicKey = event.publicKey;
      sellerPublicKey = event.body.sellerPublicKey ?? null;
      if (buyerPublicKey === sellerPublicKey)
        fail("buyer and seller must be different parties");
      sellers = new Set([
        ...(sellerPublicKey ? [sellerPublicKey] : []),
        ...(event.body.sellerPublicKeys ?? []),
      ]);
      if (sellers.has(buyerPublicKey))
        fail("buyer cannot be a nominated seller");
      brief = event.body;
      pricing = brief.pricing;
    } else {
      if (event.jobId !== jobId) fail("all events must use the same jobId");
      if (event.previousHash !== latestHash)
        fail("event previousHash must link to the immediately preceding event");
      if (acceptedDeliveryHash) fail("the buyer already accepted the delivery");
      if (
        acceptedOfferHash &&
        !["delivery", "revision", "correction", "accept_delivery"].includes(
          event.type,
        )
      )
        fail("the terms are already accepted");
      if (
        index === MAX_EVENTS - 1 &&
        !["accept", "accept_delivery"].includes(event.type)
      )
        fail(
          "the last available revision is reserved for accepting the current offer",
        );
      if (event.type === "brief") fail("brief can only appear first");
      if (event.type === "enroll_seller") {
        assertEnrollBody(event.body);
        if (
          acceptedOfferHash ||
          !brief.invitedSellerKeyHashes?.[event.body.slot] ||
          consumedSlots.has(event.body.slot)
        )
          fail("seller enrollment slot is unavailable");
        const inviteKey = createPublicKey(event.body.invitationPublicKey);
        const der = inviteKey.export({ type: "spki", format: "der" });
        if (
          createHash("sha256").update(der).digest("hex") !==
          brief.invitedSellerKeyHashes[event.body.slot]
        )
          fail("seller invitation does not match its slot");
        const message = canonical({
          jobId,
          slot: event.body.slot,
          invitationKeyHash: brief.invitedSellerKeyHashes[event.body.slot],
          sellerPublicKey: event.body.sellerPublicKey,
        });
        if (
          !verify(
            null,
            Buffer.from(message),
            inviteKey,
            Buffer.from(event.body.invitationSignature, "base64"),
          ) ||
          event.publicKey !== event.body.sellerPublicKey ||
          event.publicKey === buyerPublicKey ||
          sellers.has(event.publicKey)
        )
          fail("seller enrollment is not authorized");
        sellers.add(event.publicKey);
        consumedSlots.add(event.body.slot);
        brief = { ...brief, sellerPublicKeys: [...sellers] };
      } else if (event.type === "offer" && brief.sellerPublicKeys) {
        if (acceptedOfferHash || !sellers.has(event.publicKey))
          fail("only an invited seller may offer");
        assertProposalBody(event.body, pricing);
        const item = {
          amountMinor: event.body.amountMinor,
          currency: event.body.currency,
          terms: event.body.terms,
          eventHash: event.hash,
          author: "seller",
          sellerPublicKey: event.publicKey,
        };
        offers.push(item);
        offer = item;
      } else if (event.type === "accept" && brief.sellerPublicKeys) {
        if (acceptedOfferHash || event.publicKey !== buyerPublicKey)
          fail("only the buyer may accept an offer");
        if (!keysExactly(event.body, ["offerHash"]))
          fail("accept must name one offer");
        const chosen = offers.find(
          (item) => item.eventHash === event.body.offerHash,
        );
        if (!chosen) fail("accept must name an available seller offer");
        acceptedOfferHash = chosen.eventHash;
        offer = chosen;
        selectedSellerPublicKey = chosen.sellerPublicKey;
      } else if (event.type === "delivery" || event.type === "revision") {
        assertDeliveryBody(event.body, event.type);
        if (
          !acceptedOfferHash ||
          event.publicKey !== selectedSellerPublicKey ||
          event.body.offerHash !== acceptedOfferHash ||
          (event.type === "delivery" && delivery) ||
          (event.type === "revision" && !correction)
        )
          fail("delivery is not authorized");
        if (event.body.criteria.length !== brief.acceptanceCriteria.length)
          fail("delivery criteria do not match brief");
        delivery = {
          ...event.body,
          eventHash: event.hash,
          revision: event.type === "revision",
        };
        correction = null;
      } else if (event.type === "correction") {
        assertCorrectionBody(event.body);
        if (
          !delivery ||
          correction ||
          event.publicKey !== buyerPublicKey ||
          event.body.deliveryHash !== delivery.eventHash
        )
          fail("correction must name the current delivery");
        correction = { ...event.body, eventHash: event.hash };
      } else if (event.type === "accept_delivery") {
        assertDeliveryAcceptBody(event.body);
        if (
          !delivery ||
          correction ||
          !delivery.criteria.every(Boolean) ||
          event.publicKey !== buyerPublicKey ||
          event.body.deliveryHash !== delivery.eventHash
        )
          fail("only buyer may accept a delivery meeting all criteria");
        acceptedDeliveryHash = delivery.eventHash;
      } else if (event.type === "offer") {
        if (offer || event.publicKey !== sellerPublicKey)
          fail("only the seller may make the initial offer");
        assertProposalBody(event.body, pricing);
        offer = {
          amountMinor: event.body.amountMinor,
          currency: event.body.currency,
          terms: event.body.terms,
          eventHash: event.hash,
          author: "seller",
        };
        proposer = sellerPublicKey;
      } else if (event.type === "counter") {
        if (brief.sellerPublicKeys || brief.invitedSellerKeyHashes)
          fail(
            "counteroffers are bilateral; choose from the invited sellers’ offers",
          );
        if (
          !offer ||
          event.publicKey === proposer ||
          (event.publicKey !== buyerPublicKey &&
            event.publicKey !== sellerPublicKey)
        )
          fail(
            "a counter must be signed by the opposite party to the current proposer",
          );
        assertProposalBody(event.body, pricing);
        offer = {
          amountMinor: event.body.amountMinor,
          currency: event.body.currency,
          terms: event.body.terms,
          eventHash: event.hash,
          author: event.publicKey === buyerPublicKey ? "buyer" : "seller",
        };
        proposer = event.publicKey;
      } else if (event.type === "accept") {
        if (
          !offer ||
          event.publicKey === proposer ||
          (event.publicKey !== buyerPublicKey &&
            event.publicKey !== sellerPublicKey)
        )
          fail("only the opposite party may accept the latest proposal");
        assertAcceptBody(event.body, offer.eventHash);
        acceptedOfferHash = offer.eventHash;
        selectedSellerPublicKey = sellerPublicKey;
      }
    }
    latestHash = event.hash;
  });
  return {
    jobId,
    title: brief.title,
    brief,
    status: acceptedOfferHash ? "accepted" : offer ? "negotiating" : "open",
    offer,
    acceptedOfferHash,
    offers,
    selectedSellerPublicKey,
    delivery,
    correction,
    acceptedDeliveryHash,
    buyerPublicKey,
    sellerPublicKey,
    latestHash,
    events,
  };
}
