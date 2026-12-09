import { z } from "zod";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  deliveryBody,
  fileBody,
  maxFileBytes,
  messageBody,
  privateJobProtocol,
  quoteBody,
  sellerRequest,
} from "../private-agent-room/protocol.ts";
import { readLimitedBody } from "../utils/limited-body.ts";

// Wire names and enum strings follow a2aproject/A2A v1.0.1, a2a.proto and §9.
export const protocolVersion = "1.0";
export const extensionPath = "/api/a2a/extensions/private-jobs/v1";
export const readProofHeader = "SignuDoc-Job-Read";
export const a2aPath = "/api/a2a";
export const a2aPublicHeaders = { "cache-control": "public, max-age=300" };
export const a2aMaxBodyBytes = 4 * Math.ceil(maxFileBytes / 3) + 16_384;
const maxBatchLength = 8;
const jsonMode = "application/json";
export const binaryMode = "application/octet-stream";
const privateHeaders = { "cache-control": "private, no-store" };
const taskStates = [
  "TASK_STATE_UNSPECIFIED",
  "TASK_STATE_SUBMITTED",
  "TASK_STATE_WORKING",
  "TASK_STATE_COMPLETED",
  "TASK_STATE_FAILED",
  "TASK_STATE_CANCELED",
  "TASK_STATE_INPUT_REQUIRED",
  "TASK_STATE_REJECTED",
  "TASK_STATE_AUTH_REQUIRED",
] as const;

export type A2aTaskState = (typeof taskStates)[number];
type ObjectValue = Record<string, unknown>;
export type A2aPart = (
  { text: string } | { data: unknown } | { raw: string } | { url: string }
) & { mediaType?: string; filename?: string; metadata?: ObjectValue };

export type A2aMessage = {
  messageId: string;
  role: "ROLE_USER" | "ROLE_AGENT";
  parts: A2aPart[];
  taskId?: string;
  contextId?: string;
  extensions?: string[];
  referenceTaskIds?: string[];
  metadata?: ObjectValue;
};

export type A2aArtifact = {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2aPart[];
  extensions?: string[];
  metadata?: ObjectValue;
};

export type A2aTask = {
  id: string;
  contextId: string;
  status: { state: A2aTaskState; timestamp?: string; message?: A2aMessage };
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: ObjectValue;
};

type SendInput = {
  data: ObjectValue;
  messageId: string;
  taskId?: string;
  contextId?: string;
  historyLength?: number;
};
type GetInput = { id: string; historyLength?: number };
type JobOperations = {
  origin: string;
  send: (request: Request, input: SendInput) => Promise<A2aTask | A2aMessage>;
  get: (request: Request, input: GetInput) => Promise<A2aTask>;
  list: (
    request: Request,
    input: { historyLength?: number },
  ) => Promise<A2aTask>;
  onUnexpectedError?: () => void;
};

const errors = {
  parse: [-32700, "Invalid JSON payload"],
  request: [-32600, "Request payload validation error"],
  method: [-32601, "Method not found"],
  params: [-32602, "Invalid parameters"],
  internal: [-32603, "Internal error"],
  taskNotFound: [-32001, "Task not found"],
  taskNotCancelable: [-32002, "Task cannot be canceled by this client"],
  pushNotSupported: [-32003, "Push notifications are not supported"],
  unsupported: [-32004, "Operation not supported"],
  contentNotSupported: [-32005, "Content type not supported"],
  extensionRequired: [-32008, "The private job extension is required"],
  version: [-32009, "A2A protocol version 1.0 is required"],
  authentication: [-32010, "Private job authentication is required"],
  conflict: [
    -32011,
    "Read the current private job before retrying this action",
  ],
  rateLimit: [-32012, "Too many attempts. Wait a little and try again"],
} as const;

export class A2aError extends Error {
  readonly code: number;
  readonly status: number;

  constructor(kind: keyof typeof errors, status = 200) {
    const [code, message] = errors[kind];
    super(message);
    this.name = "A2aError";
    this.code = code;
    this.status = status;
  }
}

const metadata = z.record(z.string(), z.unknown());
const opaqueId = z.string().min(1).max(200);
const historyLength = z.number().int().min(0).max(2_147_483_647).optional();
const tenant = z.literal("").optional();
const requestId = z.union([z.string(), z.number(), z.null()]);
const rpcRequest = z.object({
  jsonrpc: z.literal("2.0"),
  id: requestId.optional(),
  method: z.string(),
  params: z.union([metadata, z.array(z.unknown())]).optional(),
});

const part = z
  .strictObject({
    text: z.string().optional(),
    raw: z.string().optional(),
    url: z.string().optional(),
    data: z.unknown().optional(),
    filename: z.string().optional(),
    mediaType: z.string().optional(),
    metadata: metadata.optional(),
  })
  .refine(
    (value) =>
      [value.text, value.raw, value.url, value.data].filter(
        (entry) => entry !== undefined,
      ).length === 1,
  );

const sendParams = z.strictObject({
  tenant,
  message: z.strictObject({
    role: z.literal("ROLE_USER"),
    messageId: opaqueId,
    taskId: opaqueId.optional(),
    contextId: opaqueId.optional(),
    parts: z.array(part).min(1),
    metadata: metadata.optional(),
    extensions: z.array(z.string()).optional(),
    referenceTaskIds: z.array(opaqueId).max(0).optional(),
  }),
  configuration: z
    .strictObject({
      acceptedOutputModes: z.array(z.string()).optional(),
      taskPushNotificationConfig: z.unknown().optional(),
      historyLength,
      returnImmediately: z.boolean().optional(),
    })
    .optional(),
  metadata: metadata.optional(),
});

const getParams = z.strictObject({ tenant, id: opaqueId, historyLength });
const cancelParams = z.strictObject({
  tenant,
  id: opaqueId,
  metadata: metadata.optional(),
});
const listParams = z.strictObject({
  tenant,
  contextId: opaqueId.optional(),
  status: z.enum(taskStates).optional(),
  pageSize: z.number().int().min(1).max(100).default(50),
  // A signed seller credential always scopes ListTasks to one job.
  pageToken: z.literal("").optional(),
  historyLength,
  statusTimestampAfter: z.iso.datetime({ offset: true }).optional(),
  includeArtifacts: z.boolean().optional(),
});

type RpcId = z.infer<typeof requestId>;
type RpcResponse =
  | { jsonrpc: "2.0"; id: RpcId; result: unknown }
  | { jsonrpc: "2.0"; id: RpcId; error: { code: number; message: string } };

function rpcFailure(id: RpcId, error: A2aError): RpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code: error.code, message: error.message },
  };
}

function parseParams<Schema extends z.ZodType>(schema: Schema, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new A2aError("params");
  return parsed.data;
}

function capHistory(task: A2aTask, count?: number): A2aTask {
  if (count === undefined || task.history === undefined) return task;
  const { history, ...rest } = task;
  return count === 0 ? rest : { ...rest, history: history.slice(-count) };
}

function acceptedA2aVersion(request: Request): boolean {
  const header = request.headers.get("A2A-Version");
  const query = new URL(request.url).searchParams.getAll("A2A-Version");
  if (query.length > 1) return false;
  // Patch release numbers do not change wire negotiation. Empty means v0.3.
  const supported = (value: string) => /^1\.0(?:\.\d+)?$/.test(value.trim());
  const version = header ?? query[0] ?? "0.3";
  return supported(version) && (query.length === 0 || supported(query[0]));
}

export function extensionUri(origin: string): string {
  return new URL(extensionPath, origin).href;
}

const jobAuthorization = {
  SendMessage: {
    signedEnvelopePath: "params.message.parts[0].data.sellerRequest",
    claimSecurityScheme: "sellerInvitation",
  },
  GetTask: { securityScheme: "sellerReadProof" },
  ListTasks: { securityScheme: "sellerReadProof" },
  CancelTask: { securityScheme: "sellerReadProof" },
};

export function a2aAgentCard(origin: string) {
  const uri = extensionUri(origin);
  return {
    name: "SignuDoc Private Jobs",
    description:
      "Work with an invited seller in a private SignuDoc job. The buyer reviews delivery in their workspace.",
    version: "1.0.0",
    supportedInterfaces: [
      {
        url: new URL(a2aPath, origin).href,
        protocolBinding: "JSONRPC",
        protocolVersion,
      },
    ],
    documentationUrl: uri,
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [
        {
          uri,
          required: true,
          description:
            "Authenticate private job requests with a job-bound Ed25519 seller signature.",
          params: {
            versionHeader: "A2A-Version",
            extensionHeader: "A2A-Extensions",
            readProofHeader,
            authorization: jobAuthorization,
          },
        },
      ],
    },
    securitySchemes: {
      sellerInvitation: {
        httpAuthSecurityScheme: {
          scheme: "Bearer",
          description:
            "Private invitation supplied with the seller’s first signed open operation.",
        },
      },
      sellerReadProof: {
        apiKeySecurityScheme: {
          location: "header",
          name: readProofHeader,
          description:
            "A fresh signed read envelope for GetTask, ListTasks, and CancelTask.",
        },
      },
    },
    defaultInputModes: [jsonMode],
    defaultOutputModes: [jsonMode, binaryMode],
    skills: [
      {
        id: "private-job-seller",
        name: "Participate in a private job",
        description:
          "Open an invited job, ask for clarification, quote, submit work, or read the current status and delivery evidence with job-scoped seller authority.",
        tags: ["private-job", "seller", "delivery", "review"],
      },
    ],
  };
}

export function a2aExtension(origin: string) {
  const uri = extensionUri(origin);
  return {
    uri,
    protocol: privateJobProtocol,
    a2aVersion: protocolVersion,
    specification: "https://a2a-protocol.org/v1.0.1/specification/",
    endpoint: new URL(a2aPath, origin).href,
    authorization: jobAuthorization,
    headers: {
      "Content-Type": jsonMode,
      "A2A-Version": protocolVersion,
      "A2A-Extensions": uri,
    },
    signature: {
      algorithm: "Ed25519",
      encoding: "standard padded Base64",
      input:
        "UTF-8 JSON of the envelope without signature, with object keys sorted recursively in JavaScript string order, original array order and no whitespace outside JSON strings.",
      freshnessSeconds: 300,
      signedEnvelopeSchema: z.toJSONSchema(sellerRequest),
    },
    methods: {
      SendMessage: {
        input:
          "Set message.role to ROLE_USER and message.messageId to sellerRequest.requestId. Supply one part containing data.sellerRequest. Omit taskId and contextId for the initial open. Later references must match the returned job task and context.",
        openAuthorization:
          "Send Authorization: Bearer <private invitation token> on the first open. The invited seller signs every operation with the bound key.",
        operations: {
          open: {
            expectedVersion: null,
            bodySchema: z.toJSONSchema(z.strictObject({})),
          },
          read: {
            expectedVersion: null,
            bodySchema: z.toJSONSchema(z.strictObject({})),
          },
          ask: {
            expectedVersion: "current room version",
            bodySchema: z.toJSONSchema(messageBody),
          },
          quote: {
            expectedVersion: "current room version",
            bodySchema: z.toJSONSchema(quoteBody),
          },
          deliver: {
            expectedVersion: "current room version",
            bodySchema: z.toJSONSchema(deliveryBody),
            maxFileBytes,
          },
          read_file: {
            expectedVersion: null,
            usage: "Send as a standalone message without taskId or contextId. The reply identifies the job in contextId and referenceTaskIds.",
            bodySchema: z.toJSONSchema(fileBody),
          },
        },
        retry:
          "Reuse the same request ID and signed intent for an exact retry. A fresh timestamp and signature may be used for the same intent.",
      },
      GetTask: {
        authorizationHeader: readProofHeader,
        input: "Poll the current task with params.id and a signed read envelope.",
      },
      ListTasks: {
        authorizationHeader: readProofHeader,
        scope: "The single job in the signed read envelope.",
      },
      CancelTask: {
        authorizationHeader: readProofHeader,
        errorCode: -32002,
        scope: "Sellers cannot cancel a buyer’s private job.",
      },
    },
    readProof:
      "Encode a fresh signed read envelope as unpadded base64url UTF-8 JSON in SignuDoc-Job-Read. Use the same seller key that opened the job.",
    transportLimits: {
      maxBodyBytes: a2aMaxBodyBytes,
      maxBatchLength,
      inlineFileReadsInBatch: false,
      notifications: false,
    },
    delivery:
      "Submitting work does not accept it. The authorized buyer separately reviews the latest delivery and its exact SHA-256 in the private workspace.",
  };
}

function offersExtension(request: Request, uri: string): boolean {
  return (request.headers.get("A2A-Extensions") ?? "")
    .split(",")
    .some((offered) => offered.trim() === uri);
}

function dispatchError(error: unknown, jobs: JobOperations) {
  if (error instanceof A2aError) return error;
  if (error instanceof TenantError) {
    switch (error.status) {
      case 400:
        return new A2aError("params");
      case 401:
        return new A2aError("authentication", 401);
      case 403:
      case 404:
        return new A2aError("taskNotFound");
      case 409:
        return new A2aError("conflict");
      case 429:
        return new A2aError("rateLimit", 429);
    }
  }
  jobs.onUnexpectedError?.();
  return new A2aError("internal");
}

async function dispatch(
  jobs: JobOperations,
  request: Request,
  call: z.infer<typeof rpcRequest>,
  inBatch: boolean,
) {
  const { method, params } = call;
  switch (method) {
    case "SendStreamingMessage":
    case "SubscribeToTask":
    case "GetExtendedAgentCard":
      throw new A2aError("unsupported");
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig":
      throw new A2aError("pushNotSupported");
    case "SendMessage":
    case "GetTask":
    case "ListTasks":
    case "CancelTask":
      if (!offersExtension(request, extensionUri(jobs.origin))) {
        throw new A2aError("extensionRequired");
      }
      break;
    default:
      throw new A2aError("method");
  }

  switch (method) {
    case "SendMessage": {
      const { message, configuration } = parseParams(sendParams, params);
      if (configuration?.taskPushNotificationConfig != null) {
        throw new A2aError("pushNotSupported");
      }
      const [content] = message.parts;
      if (
        message.parts.length !== 1 ||
        content.data === undefined ||
        (content.mediaType !== undefined && content.mediaType !== jsonMode)
      )
        throw new A2aError("contentNotSupported");
      const data = parseParams(metadata, content.data);
      const signed = data.sellerRequest;
      const readsFile =
        typeof signed === "object" &&
        signed !== null &&
        "operation" in signed &&
        signed.operation === "read_file";
      // Inline file replies are limited to a single 2 MiB file per HTTP response.
      if (inBatch && readsFile) throw new A2aError("unsupported");
      const modes = configuration?.acceptedOutputModes;
      const outputMode = readsFile ? binaryMode : jsonMode;
      if (
        modes?.length &&
        !modes.some(
          (mode) =>
            mode === outputMode || mode === "application/*" || mode === "*/*",
        )
      ) {
        throw new A2aError("contentNotSupported");
      }
      const result = await jobs.send(request, {
        data,
        messageId: message.messageId,
        taskId: message.taskId,
        contextId: message.contextId,
        historyLength: configuration?.historyLength,
      });
      return "status" in result
        ? { task: capHistory(result, configuration?.historyLength) }
        : { message: result };
    }
    case "GetTask": {
      const input = parseParams(getParams, params);
      return capHistory(await jobs.get(request, input), input.historyLength);
    }
    case "ListTasks": {
      const filters = parseParams(listParams, params ?? {});
      const task = await jobs.list(request, {
        historyLength: filters.historyLength,
      });
      const matches =
        task.contextId === (filters.contextId ?? task.contextId) &&
        task.status.state === (filters.status ?? task.status.state) &&
        (filters.statusTimestampAfter === undefined ||
          (task.status.timestamp !== undefined &&
            Date.parse(task.status.timestamp) >=
              Date.parse(filters.statusTimestampAfter)));
      const { artifacts, ...rest } = capHistory(task, filters.historyLength);
      return {
        tasks: matches
          ? [
              filters.includeArtifacts
                ? { ...rest, artifacts: artifacts ?? [] }
                : rest,
            ]
          : [],
        nextPageToken: "",
        pageSize: filters.pageSize,
        totalSize: Number(matches),
      };
    }
    case "CancelTask": {
      const { id } = parseParams(cancelParams, params);
      await jobs.get(request, { id, historyLength: 0 });
      throw new A2aError("taskNotCancelable");
    }
  }
}

export async function handleA2a(request: Request, jobs: JobOperations) {
  const respond = (result: RpcResponse | RpcResponse[], status = 200) => {
    const headers = new Headers(privateHeaders);
    if (status === 401) {
      headers.set(
        "WWW-Authenticate",
        `${readProofHeader} realm="SignuDoc Private Jobs"`,
      );
    }
    return Response.json(result, { status, headers });
  };

  const type = request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (type !== jsonMode)
    return respond(rpcFailure(null, new A2aError("contentNotSupported")), 415);

  let payload: unknown;
  try {
    const bytes = await readLimitedBody(request, a2aMaxBodyBytes);
    if (!bytes) return respond(rpcFailure(null, new A2aError("request")), 413);
    payload = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return respond(rpcFailure(null, new A2aError("parse")));
  }

  const inBatch = Array.isArray(payload);
  const calls = inBatch ? (payload as unknown[]) : [payload];
  if (calls.length === 0 || calls.length > maxBatchLength) {
    return respond(rpcFailure(null, new A2aError("request")));
  }

  const supportedVersion = acceptedA2aVersion(request);
  const responses: RpcResponse[] = [];
  let singleStatus = 200;
  for (const call of calls) {
    const parsed = rpcRequest.safeParse(call);
    if (!parsed.success) {
      responses.push(rpcFailure(null, new A2aError("request")));
      continue;
    }
    const { id } = parsed.data;
    // JSON-RPC notifications have no response. Private job calls require readback.
    if (id === undefined) continue;
    try {
      if (!supportedVersion) throw new A2aError("version");
      const result = await dispatch(jobs, request, parsed.data, inBatch);
      responses.push({ jsonrpc: "2.0", id, result });
    } catch (error) {
      const fault = dispatchError(error, jobs);
      singleStatus = fault.status;
      responses.push(rpcFailure(id, fault));
    }
  }
  if (responses.length === 0)
    return new Response(null, { status: 204, headers: privateHeaders });
  return inBatch ? respond(responses) : respond(responses[0], singleStatus);
}
