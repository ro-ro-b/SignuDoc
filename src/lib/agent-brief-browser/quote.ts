import type { BriefEvent } from "../../../scripts/agent-briefs/protocol.mjs";
import { generateSeller } from "../agent-pilot-browser/protocol.ts";
import {
  deviceStore,
  type DeviceGrant,
  type DeviceStore,
  type QuoteAttempt,
} from "./device.ts";
import {
  bindInvitation,
  checkProposal,
  hashPattern,
  jobIdPattern,
  signEvent,
  verifyGrant,
  verifyQuoteHistory,
  type Proposal,
  type QuoteHistory,
} from "./protocol.ts";

type ReviewedQuote = Proposal & { jobId: string; expectedHash: string };
type Receipt = { offerHash: string; sellerPublicKey: string };
type PublishedQuote = Proposal & { offerHash: string };
type QuoteAccess = {
  canQuote: boolean;
  sellerPublicKey: string | null;
  reason?: string;
  submittedQuote?: PublishedQuote;
};
const endpoint = "/api/agent-briefs";
const stale = () =>
  Error(
    "The brief changed. Reopen it and review the latest signed revision before confirming.",
  );
const invitationNeeded =
  "Open the buyer’s private seller invitation in this browser to sign a quote.";
const closed = "The buyer has already accepted an offer on this brief.";
const requireJob = (jobId: string) => {
  if (!jobIdPattern.test(jobId))
    throw Error("Use the job ID from the buyer’s signed brief.");
};

async function checkDevice(job: QuoteHistory, device: DeviceGrant) {
  const { grant } = device;
  if (device.briefHash !== job.first.hash)
    throw Error(
      "The buyer’s signed brief differs from the one this device joined.",
    );
  await verifyGrant(job.first.jobId, grant, job.invitationHashes);
  const claimant = job.slots.get(grant.slot);
  if (claimant && claimant !== grant.sellerPublicKey)
    throw Error("Another seller already claimed this invitation.");
  if (
    grant.sellerPublicKey === job.first.publicKey ||
    device.privateKey.extractable ||
    device.privateKey.type !== "private" ||
    device.privateKey.algorithm.name !== "Ed25519"
  )
    throw Error("This browser could not verify its seller key.");
}
function published(job: QuoteHistory, device: DeviceGrant) {
  if (job.slots.get(device.grant.slot) !== device.grant.sellerPublicKey) return;
  return job.events.findLast(
    (e) => e.type === "offer" && e.publicKey === device.grant.sellerPublicKey,
  );
}
function checkOpen(job: QuoteHistory, device: DeviceGrant) {
  if (job.accepted) throw Error(closed);
  // The protocol reserves the final revision for acceptance.
  if (job.events.length + (job.slots.has(device.grant.slot) ? 1 : 2) > 127)
    throw Error("This brief has reached its limit for new quotes.");
}
function sameTerms(event: BriefEvent, offer: Proposal) {
  return (
    event.body.amountMinor === offer.amountMinor &&
    event.body.currency === offer.currency &&
    event.body.terms === offer.terms
  );
}
function signedCopy(event: BriefEvent, job: QuoteHistory) {
  return job.events.some(
    (e) => e.hash === event.hash && e.signature === event.signature,
  );
}
function receipt(event: BriefEvent): Receipt {
  return { offerHash: event.hash, sellerPublicKey: event.publicKey };
}

/** A fresh instance shares only IndexedDB and the signed public job with previous tabs. */
export function createQuoteClient(
  store: DeviceStore = deviceStore,
  request: typeof fetch = (...args) => fetch(...args),
) {
  const fetchBrief = (path: string, options?: RequestInit) =>
    request(path, {
      ...options,
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(20_000),
    });
  async function read(jobId: string) {
    const response = await fetchBrief(
      endpoint + "?id=" + encodeURIComponent(jobId),
    );
    if (!response.ok)
      throw Error(
        "The signed brief is unavailable. Reopen it to check its current status.",
      );
    const body = await response.json();
    return verifyQuoteHistory(jobId, body?.job?.events);
  }
  async function appendAndRead(event: BriefEvent) {
    // The response can be lost after a commit. Only the subsequent GET proves publication.
    try {
      await fetchBrief(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event }),
      });
    } catch {
      /* Reconcile even when the network did not return a response. */
    }
    let job: QuoteHistory;
    try {
      job = await read(event.jobId);
    } catch {
      throw Error(
        "Publication is unconfirmed. Reopen this brief on the same browser to check its signed history.",
      );
    }
    if (!signedCopy(event, job)) {
      if (event.previousHash !== job.latestHash) throw stale();
      throw Error(
        "The signed action has not appeared in the brief. Check its history before confirming again.",
      );
    }
    return job;
  }
  async function captureInvitation(
    jobId: string,
    invitation: string,
  ): Promise<void> {
    requireJob(jobId);
    const existing = await store(jobId);
    const seller = existing ? null : await generateSeller();
    const key = existing?.grant.sellerPublicKey ?? seller!.seller.publicKeyPem;
    const grant = await bindInvitation(jobId, invitation, key);
    invitation = "";
    const job = await read(jobId);
    if (
      existing &&
      (existing.grant.slot !== grant.slot ||
        existing.grant.invitationKeyHash !== grant.invitationKeyHash)
    ) {
      throw Error(
        "This browser already holds a different seller invitation for this brief.",
      );
    }
    const candidate = existing ?? {
      briefHash: job.first.hash,
      privateKey: seller!.privateKey,
      grant,
    };
    await checkDevice(job, candidate);
    if (!published(job, candidate)) checkOpen(job, candidate);
    if (existing) return;
    const chosen = await store(jobId, (current) => current ?? candidate);
    if (
      !chosen ||
      chosen.briefHash !== job.first.hash ||
      chosen.grant.slot !== grant.slot ||
      chosen.grant.invitationKeyHash !== grant.invitationKeyHash
    )
      throw Error(
        "This browser already holds a different seller invitation for this brief.",
      );
    await checkDevice(job, chosen);
  }
  async function quoteAccess(jobId: string): Promise<QuoteAccess> {
    let sellerPublicKey: string | null = null;
    try {
      requireJob(jobId);
      const local = await store(jobId);
      if (!local)
        return { canQuote: false, sellerPublicKey, reason: invitationNeeded };
      sellerPublicKey = local.grant.sellerPublicKey;
      const job = await read(jobId);
      await checkDevice(job, local);
      const sent = published(job, local);
      if (sent) {
        checkProposal(sent.body, job.pricing);
        return {
          canQuote: false,
          sellerPublicKey,
          reason: "Your signed quote is in the public brief.",
          submittedQuote: { ...sent.body, offerHash: sent.hash },
        };
      }
      checkOpen(job, local);
      return { canQuote: true, sellerPublicKey };
    } catch (error) {
      return {
        canQuote: false,
        sellerPublicKey,
        reason:
          error instanceof Error
            ? error.message
            : "Seller access could not be verified.",
      };
    }
  }
  async function submit(input: ReviewedQuote): Promise<Receipt> {
    const { jobId, expectedHash, amountMinor, currency, terms } = input;
    const offerBody: Proposal = { amountMinor, currency, terms };
    const local = await store(jobId);
    if (!local) throw Error(invitationNeeded);
    let job = await read(jobId);
    await checkDevice(job, local);
    checkProposal(offerBody, job.pricing);
    const prior = local.attempt;
    const sameAttempt =
      prior &&
      prior.reviewedHash === expectedHash &&
      sameTerms(prior.offer, offerBody);
    const already = published(job, local);
    if (already) {
      if (sameAttempt && signedCopy(prior.offer, job))
        return receipt(prior.offer);
      throw Error(
        "This seller has already signed a quote. Reopen the brief to read it.",
      );
    }
    checkOpen(job, local);
    let plan: QuoteAttempt;
    if (job.latestHash !== expectedHash) {
      // Resume only our identical saved confirmation after its own enrollment.
      if (
        !sameAttempt ||
        !prior.enrollment ||
        prior.enrollment.hash !== job.latestHash ||
        !signedCopy(prior.enrollment, job)
      )
        throw stale();
      plan = prior;
    } else {
      const {
        slot,
        invitationPublicKey,
        invitationSignature,
        sellerPublicKey,
      } = local.grant;
      const enrollment = job.slots.has(slot)
        ? null
        : await signEvent(
            jobId,
            expectedHash,
            "enroll_seller",
            { slot, invitationPublicKey, invitationSignature, sellerPublicKey },
            sellerPublicKey,
            local.privateKey,
          );
      const offer = await signEvent(
        jobId,
        enrollment?.hash ?? expectedHash,
        "offer",
        offerBody,
        sellerPublicKey,
        local.privateKey,
      );
      plan = { reviewedHash: expectedHash, enrollment, offer };
      // Save the exact reviewed pair before either write, including if the tab closes mid-request.
      await store(jobId, (current) => {
        if (
          !current ||
          current.grant.sellerPublicKey !== sellerPublicKey ||
          (current.attempt?.offer.hash !== prior?.offer.hash &&
            current.attempt?.offer.hash !== offer.hash)
        )
          throw stale();
        return { ...current, attempt: plan };
      });
    }
    if (plan.enrollment && plan.enrollment.previousHash === job.latestHash)
      job = await appendAndRead(plan.enrollment);
    if (signedCopy(plan.offer, job)) return receipt(plan.offer);
    if (job.latestHash !== plan.offer.previousHash) throw stale();
    await appendAndRead(plan.offer);
    return receipt(plan.offer);
  }
  async function submitReviewedQuote({
    jobId,
    expectedHash,
    amountMinor,
    terms,
    currency,
  }: ReviewedQuote): Promise<Receipt> {
    requireJob(jobId);
    if (!hashPattern.test(expectedHash)) throw stale();
    const input = { jobId, expectedHash, amountMinor, terms, currency };
    // Browser locks suppress duplicate requests across tabs. The signed predecessor and
    // the server’s compare-and-append transaction also fence browsers without Web Locks.
    const locks = globalThis.navigator?.locks;
    return locks
      ? locks.request("signudoc-quote:" + jobId, () => submit(input))
      : submit(input);
  }
  return { captureInvitation, quoteAccess, submitReviewedQuote };
}

export const { captureInvitation, quoteAccess, submitReviewedQuote } =
  createQuoteClient();
