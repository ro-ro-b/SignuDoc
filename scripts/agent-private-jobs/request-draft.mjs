import {
  defaultWorkflowReceiptVisibility,
  validateWorkflowDeclaration,
} from "../../src/lib/agent-workflows/definition.ts";
export const origin = "http://127.0.0.1:3002";
const fields = [
  "title",
  "request",
  "sellerName",
  "sellerEmail",
  "deliverable",
  "criteria",
  "deadline",
  "pricing",
  "workflow",
];
const max = {
  title: 160,
  request: 2400,
  sellerName: 120,
  sellerEmail: 254,
  deliverable: 1800,
  criteria: 1600,
  deadline: 10,
  pricing: 6,
  workflow: 24_000,
};
export function checkedWorkflow(value) {
  if (value === undefined || value === null || value === "") return undefined;
  validateWorkflowDeclaration(value);
  return defaultWorkflowReceiptVisibility(value);
}
export function checkedDraft(input, complete = false) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !fields.includes(k))
  )
    throw Error("Use the fields shown in the quote request.");
  const draft = {};
  for (const f of fields) {
    const v =
      input[f] ??
      (f === "pricing" ? "paid" : f === "workflow" ? undefined : "");
    if (f === "workflow") {
      draft[f] = checkedWorkflow(v);
      continue;
    }
    if (
      typeof v !== "string" ||
      v.length > max[f] ||
      (["title", "sellerName", "sellerEmail", "deadline"].includes(f) &&
        /[\r\n]/.test(v))
    )
      throw Error("Check the " + f + " field.");
    draft[f] = v.trim();
  }
  if (!draft.request)
    throw Error("Describe the work you want the seller to do.");
  if (draft.pricing !== "paid" && draft.pricing !== "unpaid")
    throw Error("Choose a paid quote or unpaid collaboration.");
  if (draft.workflow && draft.pricing !== "unpaid")
    throw Error("A declarative workflow is an unpaid request, not a quote.");
  if (
    draft.sellerEmail &&
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(draft.sellerEmail)
  )
    throw Error("Enter a valid seller email address.");
  if (
    draft.deadline &&
    (!/^\d{4}-\d{2}-\d{2}$/.test(draft.deadline) ||
      Number.isNaN(Date.parse(draft.deadline)) ||
      new Date(draft.deadline).toISOString().slice(0, 10) !== draft.deadline)
  )
    throw Error("Choose a valid delivery date.");
  if (draft.criteria.split("\n").some((s) => s.trim().length > 400))
    throw Error("Keep each acceptance criterion under 401 characters.");
  if (draft.criteria.split("\n").filter((s) => s.trim()).length > 12)
    throw Error("Use up to twelve acceptance criteria.");
  if (
    complete &&
    [
      "title",
      "sellerName",
      "sellerEmail",
      "deliverable",
      "criteria",
      "deadline",
    ].some((f) => !draft[f])
  )
    throw Error(
      "Add the seller, their email, a title, deliverable, acceptance criteria and date.",
    );
  return draft;
}
export function encodeRequestDraft(input) {
  const bytes = new TextEncoder().encode(JSON.stringify(checkedDraft(input)));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decodeRequestDraft(value) {
  if (typeof value !== "string" || !/^[\w-]{1,50000}$/.test(value))
    throw Error("The draft link is incomplete.");
  const raw = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return checkedDraft(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        Uint8Array.from(raw, (s) => s.charCodeAt(0)),
      ),
    ),
  );
}
export function registerRequestDraftTool(server, z, installationOrigin = origin) {
  server.registerTool(
    "prepare_quote_request",
    {
      title: "Draft a private quote request",
      description:
        "Prepare a buyer's private request for a named seller. Return the workspace review link; only the signed-in owner can issue the invitation. Ask for missing details or let the owner supply them on review. Dates are ISO calendar dates.",
      inputSchema: z.strictObject({
        request: z.string().min(1).max(max.request),
        title: z.string().max(max.title).optional(),
        sellerName: z.string().max(max.sellerName).optional(),
        sellerEmail: z.string().max(max.sellerEmail).optional(),
        deliverable: z.string().max(max.deliverable).optional(),
        criteria: z.string().max(max.criteria).optional(),
        deadline: z.string().optional(),
        pricing: z.enum(["paid", "unpaid"]).optional(),
        workflow: z.unknown().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      const reviewUrl =
        installationOrigin + "/agent-jobs/request#draft=" + encodeRequestDraft(input);
      return {
        content: [
          {
            type: "text",
            text: "Review this private draft in your workspace: " + reviewUrl,
          },
        ],
        structuredContent: { status: "draft", reviewUrl },
      };
    },
  );
}
