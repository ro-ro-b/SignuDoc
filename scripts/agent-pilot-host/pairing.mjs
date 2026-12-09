import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";

export function fingerprint(identity) {
  const key = createPublicKey(identity.publicKeyPem);
  if (key.asymmetricKeyType !== "ed25519")
    throw Error("An Ed25519 agent identity is required.");
  return createHash("sha256")
    .update(key.export({ type: "spki", format: "der" }))
    .digest("hex");
}

function checkedIdentity(identity, role) {
  if (
    !identity ||
    Object.keys(identity).sort().join(",") !==
      "agentId,keyId,protocol,publicKeyPem,role" ||
    identity.role !== role ||
    identity.protocol !== "signudoc-agent-pilot/v1" ||
    !/^[A-Za-z0-9._-]{1,80}$/.test(identity.agentId) ||
    !/^[A-Za-z0-9._-]{1,80}$/.test(identity.keyId) ||
    typeof identity.publicKeyPem !== "string" ||
    identity.publicKeyPem.length > 256 ||
    !identity.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
    identity.publicKeyPem !==
      createPublicKey(identity.publicKeyPem).export({
        type: "spki",
        format: "pem",
      })
  ) {
    throw Error("Invalid public agent identity.");
  }
  return [identity.agentId, identity.keyId, fingerprint(identity)];
}
function message(runId, buyer, seller, action) {
  const buyerIdentity = checkedIdentity(buyer, "buyer"),
    sellerIdentity = checkedIdentity(seller, "seller");
  if (
    buyerIdentity[2] === sellerIdentity[2] ||
    buyer.agentId === seller.agentId
  )
    throw Error("Buyer and seller must use distinct identities.");
  return Buffer.from(
    JSON.stringify([
      "signudoc-pairing-v1",
      runId,
      action,
      buyerIdentity,
      sellerIdentity,
    ]),
  );
}
export function requestPairing(runId, buyer, seller, privateKey) {
  return {
    runId,
    seller,
    sellerProof: sign(
      null,
      message(runId, buyer, seller, "request"),
      privateKey,
    ).toString("base64"),
  };
}
function checkRequest(runId, buyer, request) {
  if (
    request?.runId !== runId ||
    typeof request.sellerProof !== "string" ||
    request.sellerProof.length !== 88 ||
    !verify(
      null,
      message(runId, buyer, request.seller, "request"),
      request.seller.publicKeyPem,
      Buffer.from(request.sellerProof, "base64"),
    )
  )
    throw Error("Seller enrollment signature did not verify for this run.");
}
export function approvePairing(
  runId,
  buyer,
  request,
  confirmedFingerprint,
  privateKey,
) {
  checkRequest(runId, buyer, request);
  if (fingerprint(request.seller) !== confirmedFingerprint)
    throw Error("Seller fingerprint differs from the one the buyer confirmed.");
  return {
    runId,
    seller: request.seller,
    sellerProof: request.sellerProof,
    buyerProof: sign(
      null,
      message(runId, buyer, request.seller, "approve"),
      privateKey,
    ).toString("base64"),
  };
}
export function grantMessage(grant) {
  return Buffer.from(
    JSON.stringify([
      "signudoc-seller-invite-v1",
      grant.runId,
      grant.id,
      grant.expiresAt,
      grant.publicKeyPem,
    ]),
  );
}
export function issueInvite(runId, buyerPrivateKey, now = Date.now()) {
  const keys = generateKeyPairSync("ed25519");
  const grant = {
    runId,
    id: randomUUID(),
    expiresAt: new Date(now + 48 * 3600000).toISOString(),
    publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }),
  };
  grant.signature = sign(null, grantMessage(grant), buyerPrivateKey).toString(
    "base64",
  );
  return Buffer.from(
    JSON.stringify({
      grant,
      ticket: keys.privateKey
        .export({ type: "pkcs8", format: "der" })
        .toString("base64"),
    }),
  ).toString("base64url");
}
export function verifyPairing(runId, buyer, pairing, admittedAt) {
  checkRequest(runId, buyer, pairing);
  if (pairing.grant) {
    const g = pairing.grant;
    if (
      Object.keys(pairing).sort().join(",") !==
        "grant,grantProof,runId,seller,sellerProof" ||
      Object.keys(g).sort().join(",") !==
        "expiresAt,id,publicKeyPem,runId,signature" ||
      g.runId !== runId ||
      !/^[a-f0-9-]{36}$/.test(g.id) ||
      typeof g.publicKeyPem !== "string" ||
      g.publicKeyPem.length > 256 ||
      createPublicKey(g.publicKeyPem).asymmetricKeyType !== "ed25519" ||
      !Number.isFinite(Date.parse(g.expiresAt)) ||
      typeof g.signature !== "string" ||
      g.signature.length !== 88 ||
      typeof pairing.grantProof !== "string" ||
      pairing.grantProof.length !== 88 ||
      !verify(
        null,
        grantMessage(g),
        buyer.publicKeyPem,
        Buffer.from(g.signature, "base64"),
      ) ||
      !verify(
        null,
        message(runId, buyer, pairing.seller, "redeem:" + g.id),
        g.publicKeyPem,
        Buffer.from(pairing.grantProof, "base64"),
      )
    )
      throw Error("Invalid buyer invitation or seller enrollment.");
    if (!Number.isFinite(admittedAt) || admittedAt >= Date.parse(g.expiresAt))
      throw Error("The seller invitation expired. Request a new invitation.");
    return { buyer, seller: pairing.seller };
  }
  if (
    Object.keys(pairing).sort().join(",") !==
      "buyerProof,runId,seller,sellerProof" ||
    typeof pairing.buyerProof !== "string" ||
    pairing.buyerProof.length !== 88 ||
    !verify(
      null,
      message(runId, buyer, pairing.seller, "approve"),
      buyer.publicKeyPem,
      Buffer.from(pairing.buyerProof, "base64"),
    )
  )
    throw Error("The buyer has not countersigned this seller for the pilot.");
  return { buyer, seller: pairing.seller };
}
