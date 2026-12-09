import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
} from "node:crypto";

const uuid =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const codePattern = new RegExp(
  "^SDI1\\.(" + uuid + ")\\.([0-9]|1[01])\\.([A-Za-z0-9_-]{43})$",
);
// RFC 8410 PKCS#8 prefix for an Ed25519 seed. This short-lived key delegates
// one enrolment slot. The seller creates its own separate, persistent identity.
const seedPrefix = Buffer.from("302e020100300506032b657004220420", "hex");
function delegate(seed) {
  const key = createPrivateKey({
    key: Buffer.concat([seedPrefix, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(key);
  const hash = createHash("sha256")
    .update(publicKey.export({ format: "der", type: "spki" }))
    .digest("hex");
  return {
    key,
    hash,
    publicKey: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}
const quoteBase =
  "https://icbmatrix-signudoc-sandbox.vercel.app/agent-pilot/quote/";
export function makeSellerInvitation(jobId, slot = 0) {
  if (
    !new RegExp("^" + uuid + "$").test(jobId) ||
    !Number.isInteger(slot) ||
    slot < 0 ||
    slot > 11
  )
    throw Error("Choose a job UUID and a slot from zero to eleven.");
  const seed = randomBytes(32);
  const invitation =
    "SDI1." + jobId + "." + slot + "." + seed.toString("base64url");
  return {
    jobId,
    slot,
    invitationKeyHash: delegate(seed).hash,
    invitation,
    invitationUrl: quoteBase + jobId + "#invite=" + invitation,
  };
}
export async function joinSellerInvitation(briefs, input) {
  const value = typeof input === "string" ? input.trim() : "";
  const isLink = value.startsWith(quoteBase);
  const code = isLink ? value.split("#invite=")[1] : value;
  const m = codePattern.exec(code ?? "");
  if (!m || (isLink && value !== quoteBase + m[1] + "#invite=" + code))
    throw Error(
      "Use the complete private invitation link or SDI1 code from your buyer.",
    );
  const [, jobId, slotText, encoded] = m,
    slot = Number(slotText),
    seed = Buffer.from(encoded, "base64url");
  if (seed.toString("base64url") !== encoded)
    throw Error("The invitation is incomplete.");
  const invitation = delegate(seed);
  const [job, card] = await Promise.all([
    briefs.publicStatus(jobId),
    briefs.agentCard(),
  ]);
  if (job.brief.invitedSellerKeyHashes?.[slot] !== invitation.hash)
    throw Error(
      "This invitation does not match a slot in the buyer’s signed brief.",
    );
  const previous = job.events.find(
    (e) => e.type === "enroll_seller" && e.body.slot === slot,
  );
  if (previous) {
    if (previous.publicKey !== card.publicKey)
      throw Error("Another seller already claimed this invitation.");
    return {
      jobId,
      title: job.title,
      enrollmentHash: previous.hash,
      sellerPublicKey: card.publicKey,
      reconnected: true,
    };
  }
  const proof = JSON.stringify({
    invitationKeyHash: invitation.hash,
    jobId,
    sellerPublicKey: card.publicKey,
    slot,
  });
  const { event } = await briefs.enrollSeller({
    jobId,
    previousHash: job.latestHash,
    slot,
    invitationPublicKey: invitation.publicKey,
    invitationSignature: sign(
      null,
      Buffer.from(proof),
      invitation.key,
    ).toString("base64"),
  });
  return {
    jobId,
    title: job.title,
    enrollmentHash: event.hash,
    sellerPublicKey: card.publicKey,
    reconnected: false,
  };
}
export function registerBriefInvites(server, briefs, z) {
  const reply = (value) => ({
    content: [{ type: "text", text: JSON.stringify(value) }],
  });
  server.registerTool(
    "prepare_seller_invitations",
    {
      title: "Prepare private seller invitations",
      description:
        "Prepare one-use invitations for a new public fictional Sandbox brief. Put only the returned hashes in the signed brief, in order. Send each seller their private invitationUrl to review and quote in a browser.",
      inputSchema: z
        .object({
          jobId: z.string().uuid(),
          count: z.number().int().min(1).max(12),
        })
        .strict(),
    },
    async ({ jobId, count }) =>
      reply(
        Array.from({ length: count }, (_, slot) =>
          makeSellerInvitation(jobId, slot),
        ),
      ),
  );
  server.registerTool(
    "join_invited_brief",
    {
      title: "Join a buyer’s brief",
      description:
        "Redeem the buyer’s private invitation using this device’s persistent seller identity. After restarting, use get_public_brief_status with the returned job ID and submit_public_offer from the same client.",
      inputSchema: z
        .object({ invitation: z.string().min(1).max(400) })
        .strict(),
    },
    async ({ invitation }) =>
      reply(await joinSellerInvitation(briefs, invitation)),
  );
}
