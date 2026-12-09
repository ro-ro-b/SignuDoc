import { createHash, randomUUID, sign } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadAgentIdentity } from "../agent-briefs/client.mjs";
import { canonical } from "../agent-briefs/protocol.mjs";
import {
  validateWorkflowOutput,
  workflowSha256,
} from "../../src/lib/agent-workflows/definition.ts";
import { canonicalJson } from "../../src/lib/utils/canonical-json.ts";
import { origin } from "./request-draft.mjs";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function parseJobInvitation(link, expectedOrigin = origin) {
  let url;
  try {
    url = new URL(link);
  } catch {
    throw Error("Use the private SignuDoc seller invitation.");
  }
  const parts = url.pathname.split("/");
  const token = url.hash.slice("#invite=".length);
  if (
    url.origin !== expectedOrigin ||
    parts.length !== 3 ||
    parts[1] !== "agent-jobs" ||
    !uuid.test(parts[2]) ||
    url.href !== expectedOrigin + url.pathname + "#invite=" + token ||
    !/^[\w-]{43}$/.test(token)
  )
    throw Error(
      "Use the complete private seller invitation from the configured SignuDoc installation.",
    );
  return { jobId: parts[2], token };
}
export function privateSellerClient({
  identity,
  request = fetch,
  installationOrigin = process.env.SIGNUDOC_PRIVATE_JOBS_ORIGIN || origin,
  now = Date.now,
} = {}) {
  const installation = new URL(installationOrigin);
  if (installation.protocol !== "https:" || installation.origin !== installationOrigin)
    throw Error("Configure the HTTPS origin of the SignuDoc installation.");
  let identityPromise = identity ? Promise.resolve(identity) : null;
  async function call(
    operation,
    {
      jobId,
      body = {},
      expectedVersion = null,
      requestId = randomUUID(),
      token,
    },
  ) {
    if (!uuid.test(jobId) || !uuid.test(requestId))
      throw Error("Use valid job and request IDs.");
    const signer = await (identityPromise ??= loadAgentIdentity({
      path:
        process.env.SIGNUDOC_PRIVATE_AGENT_IDENTITY_PATH ||
        join(homedir(), ".signudoc", "private-jobs", "identity.json"),
    }));
    const envelope = {
      protocol: "signudoc.private-job.v1",
      jobId,
      operation,
      requestId,
      issuedAt: now(),
      expectedVersion,
      publicKey: signer.card.publicKey,
      body,
    };
    const signature = sign(
      null,
      Buffer.from(canonical(envelope)),
      signer.privateKeyPem,
    ).toString("base64");
    const response = await request(
      installation.origin + "/api/private-agent-jobs/" + jobId + "/seller",
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(30000),
        headers: {
          "content-type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify({ ...envelope, signature }),
      },
    );
    if (!response.ok)
      throw Error(
        "SignuDoc returned HTTP " +
          response.status +
          ". Read the current job and review its state before retrying.",
      );
    const result = await response.json();
    if (operation === "read_file") {
      if (
        typeof result.contentBase64 !== "string" ||
        createHash("sha256")
          .update(Buffer.from(result.contentBase64, "base64"))
          .digest("hex") !== result.sha256
      )
        throw Error("The returned file does not match its digest.");
    } else if (result.room?.jobId !== jobId || result.room.role !== "seller")
      throw Error("The response did not match the seller's private job.");
    return result;
  }
  return { call, open: async (link) => call("open", parseJobInvitation(link, installation.origin)) };
}
/** Deliver exactly the server-pinned workflow result using the normal signed transport. */
export async function deliverPrivateWorkflow(client, {
  jobId,
  requestId = randomUUID(),
  outputs,
}) {
  if (!uuid.test(jobId) || !uuid.test(requestId))
    throw Error("Use valid job and request IDs.");
  const current = await client.call("read", { jobId });
  const room = current?.room;
  const workflow = room?.brief?.workflow;
  if (!workflow || typeof workflow !== "object" || Array.isArray(workflow))
    throw Error("This private job has no declared workflow.");
  const envelope = {
    workflowSha256: await workflowSha256(workflow),
    outputs,
  };
  // Fail locally using the exact shared core logic; the server rechecks after
  // signature verification and never accepts a caller-supplied digest.
  await validateWorkflowOutput(workflow, envelope);
  // Keep byte-identical output for a retry even if an MCP host reorders its
  // object keys. The server's idempotency hash includes these bytes.
  const bytes = Buffer.from(canonicalJson(envelope));
  const prior = Array.isArray(room.events)
    ? room.events.find((event) => event.requestId === requestId)
    : undefined;
  let expectedVersion = room.version;
  if (prior) {
    if (
      prior.actor !== "seller" ||
      prior.kind !== "deliver" ||
      prior.body?.workflowSha256 !== envelope.workflowSha256 ||
      prior.body?.workflowOutput !== canonicalJson(outputs) ||
      !Number.isInteger(prior.sellerProof?.expectedVersion)
    )
      throw Error(
        "This request ID is already bound to different private job activity. Use a new request ID.",
      );
    expectedVersion = prior.sellerProof.expectedVersion;
  }
  return client.call("deliver", {
    jobId,
    requestId,
    expectedVersion,
    body: {
      filename: "workflow-output.json",
      contentBase64: bytes.toString("base64"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  });
}
export function registerPrivateSellerTools(server, z, client) {
  const jobId = z.string().regex(uuid),
    version = z.number().int().nonnegative();
  const base = {
    jobId,
    expectedVersion: version,
    requestId: z
      .string()
      .regex(uuid)
      .describe(
        "Keep this UUID and previous version for a retry of the same action.",
      ),
  };
  const add = (name, title, description, fields, fn, readOnlyHint = false) =>
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: z.strictObject(fields),
        annotations: {
          readOnlyHint,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) => {
        try {
          const v = await fn(input);
          return { content: [{ type: "text", text: JSON.stringify(v) }] };
        } catch (e) {
          return {
            isError: true,
            content: [{ type: "text", text: e.message }],
          };
        }
      },
    );
  add(
    "join_private_job",
    "Join a private job as seller",
    "Use a private SignuDoc invitation once to bind this agent’s durable signing identity. This claims the invitation. The browser may preview before you join.",
    { invitationUrl: z.string().max(400) },
    ({ invitationUrl }) => client.open(invitationUrl),
  );
  add(
    "deliver_private_workflow",
    "Deliver declared workflow outputs",
    "Read this seller's pinned workflow, compute its exact declaration digest, validate declared outputs, then sign and deliver the required JSON. It cannot quote, approve a price, or mutate an agreement.",
    {
      jobId,
      requestId: z.string().regex(uuid),
      outputs: z.record(
        z.string(),
        z.union([z.string(), z.number().finite(), z.boolean()]),
      ),
    },
    (input) => deliverPrivateWorkflow(client, input),
  );
  add(
    "read_private_job",
    "Read my private job",
    "Read the private brief, conversation, latest version and exact file references with the same seller identity, including after restarting.",
    { jobId },
    (i) => client.call("read", i),
    true,
  );
  add(
    "ask_private_job_question",
    "Ask the buyer a question",
    "Post a private question to the buyer on the specified job revision.",
    { ...base, text: z.string().min(1).max(2000) },
    ({ text, ...i }) => client.call("ask", { ...i, body: { text } }),
  );
  add(
    "quote_private_job",
    "Send my signed quote",
    "Sign and submit the exact AUD price and delivery terms using the invited seller identity. Only use after seller authorization. Zero is for unpaid collaborations.",
    {
      ...base,
      amountMinor: z.number().int().min(0).max(100_000_000),
      terms: z.string().min(1).max(2000),
    },
    ({ amountMinor, terms, ...i }) =>
      client.call("quote", {
        ...i,
        body: { amountMinor, currency: "AUD", terms },
      }),
  );
  add(
    "deliver_private_job",
    "Deliver a private file",
    "Supply the exact file as base64. The client signs the filename and computed SHA-256 digest and delivers to the requested private job.",
    {
      ...base,
      filename: z.string().min(1).max(180),
      contentBase64: z
        .string()
        .min(4)
        .max(4 * Math.ceil((2 * 1024 * 1024) / 3)),
    },
    ({ filename, contentBase64, ...i }) => {
      const bytes = Buffer.from(contentBase64, "base64");
      if (bytes.toString("base64") !== contentBase64)
        throw Error("Use canonical base64 for the delivery file.");
      return client.call("deliver", {
        ...i,
        body: {
          filename,
          contentBase64,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      });
    },
  );
  add(
    "read_private_delivery",
    "Read the delivered file",
    "Open a specific delivery by ID and check its bytes against its SHA-256 digest.",
    { jobId, deliveryId: z.string().regex(uuid) },
    ({ jobId, deliveryId }) =>
      client.call("read_file", { jobId, body: { deliveryId } }),
    true,
  );
}
