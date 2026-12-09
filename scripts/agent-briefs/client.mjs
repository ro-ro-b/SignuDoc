import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { link, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { makeEvent, verifyHistory } from "./protocol.mjs";

export const sandboxOrigin = "https://icbmatrix-signudoc-sandbox.vercel.app";
export const briefsEndpoint = sandboxOrigin + "/api/agent-briefs";
const identityDirectory = join(homedir(), ".signudoc", "agent-briefs");
const identityPath = join(identityDirectory, "identity.json");
const hashPattern = /^[a-f0-9]{64}$/;
const uuidPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function fail(message) {
  throw new Error(message);
}

function isPrivate(stat, directory) {
  return (
    (directory ? stat.isDirectory() : stat.isFile()) &&
    (typeof process.getuid !== "function" ||
      (stat.uid === process.getuid() && (stat.mode & 0o077) === 0))
  );
}

async function privateStat(path, directory) {
  const stat = await lstat(path);
  if (!isPrivate(stat, directory))
    fail("The local SignuDoc agent identity is not private.");
  return stat;
}

function publicCard(publicKeyPem, agentId) {
  return {
    protocol: "signudoc-agent-briefs/v1",
    agentId,
    publicKey: publicKeyPem,
  };
}

/**
 * Loads a dedicated per-host key. It is never sent by this module and is
 * intentionally separate from the seller-pilot identity.
 */
export async function loadAgentIdentity({ path = identityPath } = {}) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await privateStat(directory, true);
  try {
    await privateStat(path, false);
    const stored = JSON.parse(await readFile(path, "utf8"));
    if (
      !stored ||
      typeof stored.privateKeyPem !== "string" ||
      typeof stored.publicKeyPem !== "string" ||
      typeof stored.agentId !== "string" ||
      // Existing buyer-prefixed records stay valid; newly created identities
      // are role-neutral because the same host may act as either party.
      (!stored.agentId.startsWith("briefs-agent-") &&
        !stored.agentId.startsWith("briefs-buyer-"))
    )
      fail("The local SignuDoc agent identity is invalid.");
    const derivedPublicKeyPem = createPublicKey(
      createPrivateKey(stored.privateKeyPem),
    )
      .export({ type: "spki", format: "pem" })
      .toString();
    if (derivedPublicKeyPem !== stored.publicKeyPem)
      fail("The local SignuDoc agent identity key pair does not match.");
    return {
      privateKeyPem: stored.privateKeyPem,
      card: publicCard(stored.publicKeyPem, stored.agentId),
    };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const pair = generateKeyPairSync("ed25519");
  const agentId = `briefs-agent-${randomUUID().slice(0, 8)}`;
  const stored = {
    agentId,
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }),
  };
  // Link only after the full private file is present: a racing reader either
  // sees no path or a complete identity, and adopts the first writer's key.
  const temporary = join(directory, `.identity-${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify(stored) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    await link(temporary, path);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return loadAgentIdentity({ path });
  } finally {
    await rm(temporary, { force: true });
  }
  return {
    privateKeyPem: stored.privateKeyPem,
    card: publicCard(stored.publicKeyPem, agentId),
  };
}

function validateJobId(jobId) {
  if (typeof jobId !== "string" || !uuidPattern.test(jobId))
    fail(
      "jobId must be a caller-supplied UUID so a write can be safely retried.",
    );
}
function validateHash(hash, label) {
  if (typeof hash !== "string" || !hashPattern.test(hash))
    fail(`${label} must be a SHA-256 event hash.`);
}
function validateText(value, label, maximum = 4_000) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum)
    fail(`${label} must be non-empty text.`);
}
function validateOffer(offer) {
  if (
    !offer ||
    !Number.isSafeInteger(offer.amountMinor) ||
    offer.amountMinor < 0 ||
    typeof offer.currency !== "string" ||
    offer.currency !== "AUD" ||
    typeof offer.terms !== "string" ||
    !offer.terms.trim() ||
    offer.terms.length > 8_000 ||
    offer.amountMinor > 100_000_000_000
  )
    fail(
      "offer must contain a non-negative integer amountMinor, ISO currency, and terms.",
    );
}
function extractState(payload) {
  const state = payload?.job;
  if (!state || !Array.isArray(state.events))
    fail("The public brief response has an invalid shape.");
  return state;
}

export function verifiedState(payload) {
  const state = extractState(payload);
  const history = verifyHistory(state.events);
  if (!history || history.latestHash !== state.events.at(-1)?.hash)
    fail("The public brief history did not verify.");
  return { ...history, events: state.events };
}

async function responseJson(response) {
  if (!response?.ok)
    fail(`SignuDoc Sandbox returned HTTP ${response?.status ?? "unknown"}.`);
  try {
    return await response.json();
  } catch {
    fail("SignuDoc Sandbox did not return JSON.");
  }
}

export function createAgentBriefClient({
  request = fetch,
  identity,
  endpoint = briefsEndpoint,
} = {}) {
  let identityPromise = identity ? Promise.resolve(identity) : null;
  const getIdentity = () => (identityPromise ??= loadAgentIdentity());
  const fetchSafe = (url, options = {}) =>
    request(url, {
      ...options,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  const get = async (jobId) => {
    validateJobId(jobId);
    const state = verifiedState(
      await responseJson(
        await fetchSafe(`${endpoint}?id=${encodeURIComponent(jobId)}`),
      ),
    );
    if (state.jobId !== jobId)
      fail("The public brief response did not match the requested job.");
    return state;
  };
  const publish = async ({ jobId, type, previousHash, body }) => {
    validateJobId(jobId);
    if (previousHash !== null) validateHash(previousHash, "previousHash");
    const signer = await getIdentity();
    const event = makeEvent(
      { jobId, type, previousHash, body },
      signer.privateKeyPem,
    );
    if (previousHash !== null) {
      const before = await get(jobId);
      if (before.latestHash !== previousHash) {
        if (before.events.some((candidate) => candidate.hash === event.hash))
          return { event, job: before, recovered: false, replayed: true };
        fail(
          "The supplied latest hash is stale. Read public status before preparing another signed event.",
        );
      }
      // Catch wrong-party actions locally before making a remote request.
      verifyHistory([...before.events, event]);
    }
    let postError;
    try {
      await responseJson(
        await fetchSafe(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event }),
        }),
      );
    } catch (error) {
      postError = error;
    }
    // Reconcile after every attempted write: the POST response can be lost.
    let after;
    try {
      after = await get(jobId);
    } catch (reconciliationError) {
      if (postError)
        throw new Error(
          `${postError.message} Reconciliation GET failed: ${reconciliationError.message}`,
        );
      throw reconciliationError;
    }
    if (!after.events.some((candidate) => candidate.hash === event.hash))
      throw (
        postError ??
        new Error("The signed event was not found in public history.")
      );
    return { event, job: after, recovered: Boolean(postError) };
  };
  return {
    agentCard: async () => (await getIdentity()).card,
    publicStatus: get,
    createBrief: async ({
      jobId,
      requesterName,
      title,
      request: briefRequest,
      deliverable,
      acceptanceCriteria,
      pricing,
      sellerPublicKey,
      sellerPublicKeys,
      invitedSellerKeyHashes,
      spendingAuthorityId,
      publicDemo,
      fictionalDemo,
    }) => {
      validateJobId(jobId);
      if (publicDemo !== true || fictionalDemo !== true)
        fail(
          "This connector accepts only an explicitly public fictional demo brief.",
        );
      if (requesterName !== undefined)
        validateText(requesterName, "requesterName", 120);
      validateText(title, "title", 240);
      validateText(briefRequest, "request");
      validateText(deliverable, "deliverable");
      if (
        !Array.isArray(acceptanceCriteria) ||
        !acceptanceCriteria.length ||
        acceptanceCriteria.length > 20 ||
        acceptanceCriteria.some(
          (item) =>
            typeof item !== "string" || !item.trim() || item.length > 1_000,
        )
      )
        fail("acceptanceCriteria must contain one or more text items.");
      if (pricing !== "paid" && pricing !== "unpaid")
        fail("pricing must be paid or unpaid.");
      if (sellerPublicKey !== undefined)
        validateText(sellerPublicKey, "sellerPublicKey", 4_000);
      return publish({
        jobId,
        type: "brief",
        previousHash: null,
        body: {
          title,
          request: briefRequest,
          ...(requesterName === undefined ? {} : { requesterName }),
          deliverable,
          acceptanceCriteria,
          pricing,
          ...(sellerPublicKey === undefined ? {} : { sellerPublicKey }),
          ...(sellerPublicKeys === undefined ? {} : { sellerPublicKeys }),
          ...(invitedSellerKeyHashes === undefined
            ? {}
            : { invitedSellerKeyHashes }),
          ...(spendingAuthorityId === undefined ? {} : { spendingAuthorityId }),
          publicDemo: true,
        },
      });
    },
    offer: ({ jobId, previousHash, amountMinor, currency, terms }) => {
      validateOffer({ amountMinor, currency, terms });
      return publish({
        jobId,
        type: "offer",
        previousHash,
        body: { amountMinor, currency, terms },
      });
    },
    counterOffer: ({ jobId, previousHash, amountMinor, currency, terms }) => {
      validateOffer({ amountMinor, currency, terms });
      return publish({
        jobId,
        type: "counter",
        previousHash,
        body: { amountMinor, currency, terms },
      });
    },
    acceptOffer: ({ jobId, previousHash, offerHash }) => {
      validateHash(offerHash, "offerHash");
      return publish({
        jobId,
        type: "accept",
        previousHash,
        body: { offerHash },
      });
    },
    enrollSeller: ({
      jobId,
      previousHash,
      slot,
      invitationPublicKey,
      invitationSignature,
    }) =>
      getIdentity().then((identity) =>
        publish({
          jobId,
          type: "enroll_seller",
          previousHash,
          body: {
            slot,
            invitationPublicKey,
            invitationSignature,
            sellerPublicKey: identity.card.publicKey,
          },
        }),
      ),
    deliver: ({
      jobId,
      previousHash,
      offerHash,
      artifactName,
      mimeType,
      bytesBase64,
      criteria,
    }) =>
      publish({
        jobId,
        type: "delivery",
        previousHash,
        body: { offerHash, artifactName, mimeType, bytesBase64, criteria },
      }),
    requestCorrection: ({
      jobId,
      previousHash,
      deliveryHash,
      requestedChanges,
    }) =>
      publish({
        jobId,
        type: "correction",
        previousHash,
        body: { deliveryHash, requestedChanges },
      }),
    reviseDelivery: ({
      jobId,
      previousHash,
      offerHash,
      artifactName,
      mimeType,
      bytesBase64,
      criteria,
    }) =>
      publish({
        jobId,
        type: "revision",
        previousHash,
        body: { offerHash, artifactName, mimeType, bytesBase64, criteria },
      }),
    acceptDelivery: ({ jobId, previousHash, deliveryHash }) =>
      publish({
        jobId,
        type: "accept_delivery",
        previousHash,
        body: { deliveryHash },
      }),
  };
}
