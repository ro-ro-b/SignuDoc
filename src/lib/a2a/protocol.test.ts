import assert from "node:assert/strict";
import { test } from "node:test";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  a2aAgentCard,
  a2aExtension,
  a2aMaxBodyBytes,
  extensionUri,
  handleA2a,
  type A2aTask,
} from "./protocol.ts";

// A2A v1.0.1 §9.4 uses a wrapped SendMessage result and an unwrapped GetTask result.
const origin = "https://agent.example.com";
const headers = {
  "Content-Type": "application/json",
  "A2A-Version": "1.0",
  "A2A-Extensions": extensionUri(origin),
};
const task: A2aTask = {
  id: "task-uuid",
  contextId: "context-uuid",
  status: {
    state: "TASK_STATE_INPUT_REQUIRED",
    timestamp: "2026-11-29T03:00:00.000Z",
  },
  artifacts: [
    { artifactId: "delivery-uuid", parts: [{ data: { sha256: "digest" } }] },
  ],
  history: [
    { messageId: "first", role: "ROLE_USER", parts: [{ text: "first" }] },
    { messageId: "second", role: "ROLE_AGENT", parts: [{ text: "second" }] },
  ],
};
const jobs = {
  origin,
  send: async () => task,
  get: async () => task,
  list: async () => task,
};
const rpc = (method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id: "client-id",
  method,
  params,
});
const sendParams = {
  message: {
    role: "ROLE_USER",
    messageId: "seller-request-id",
    parts: [
      {
        data: { sellerRequest: { operation: "open" } },
        mediaType: "application/json",
      },
    ],
  },
};
const post = (value: unknown, init?: { headers?: HeadersInit; url?: string }) =>
  new Request(init?.url ?? `${origin}/api/a2a`, {
    method: "POST",
    headers: init?.headers ?? headers,
    body: JSON.stringify(value),
  });
const request = (method: string, params?: unknown) => post(rpc(method, params));

test("public discovery uses a v1.0 interface and a dereferenceable extension description", () => {
  const card = a2aAgentCard(origin);
  assert.deepEqual(card.supportedInterfaces, [
    {
      url: `${origin}/api/a2a`,
      protocolBinding: "JSONRPC",
      protocolVersion: "1.0",
    },
  ]);
  assert.deepEqual(card.capabilities, {
    streaming: false,
    pushNotifications: false,
    extendedAgentCard: false,
    extensions: [
      {
        uri: `${origin}/api/a2a/extensions/private-jobs/v1`,
        required: true,
        description:
          "Authenticate private job requests with a job-bound Ed25519 seller signature.",
        params: {
          versionHeader: "A2A-Version",
          extensionHeader: "A2A-Extensions",
          readProofHeader: "SignuDoc-Job-Read",
          authorization: {
            SendMessage: {
              signedEnvelopePath: "params.message.parts[0].data.sellerRequest",
              claimSecurityScheme: "sellerInvitation",
            },
            GetTask: { securityScheme: "sellerReadProof" },
            ListTasks: { securityScheme: "sellerReadProof" },
            CancelTask: { securityScheme: "sellerReadProof" },
          },
        },
      },
    ],
  });
  assert.equal(
    card.securitySchemes.sellerInvitation.httpAuthSecurityScheme.scheme,
    "Bearer",
  );
  assert.equal(
    card.securitySchemes.sellerReadProof.apiKeySecurityScheme.name,
    "SignuDoc-Job-Read",
  );
  assert.equal("securityRequirements" in card, false);
  const extension = a2aExtension(origin);
  assert.deepEqual(
    extension.authorization,
    card.capabilities.extensions[0].params.authorization,
  );
  assert.equal(extension.uri, card.documentationUrl);
  assert.equal(
    extension.headers["A2A-Extensions"],
    card.capabilities.extensions[0].uri,
  );
  assert.equal(extension.signature.signedEnvelopeSchema.type, "object");
  assert.equal(
    extension.methods.SendMessage.operations.deliver.maxFileBytes,
    2 * 1024 * 1024,
  );
});

test("SendMessage and GetTask preserve request ID and serialize task and message payloads", async () => {
  const response = await handleA2a(request("SendMessage", sendParams), {
    ...jobs,
    send: async (_, input) => {
      assert.equal(input.messageId, "seller-request-id");
      assert.equal(input.taskId, undefined);
      assert.equal(input.contextId, undefined);
      assert.deepEqual(input.data, { sellerRequest: { operation: "open" } });
      return task;
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    jsonrpc: "2.0",
    id: "client-id",
    result: { task },
  });

  const polled = await handleA2a(
    request("GetTask", { id: task.id, historyLength: 1 }),
    jobs,
  );
  assert.deepEqual(await polled.json(), {
    jsonrpc: "2.0",
    id: "client-id",
    result: { ...task, history: [task.history?.[1]] },
  });

  const agentMessage = {
    role: "ROLE_AGENT" as const,
    messageId: "reply",
    contextId: task.contextId,
    parts: [{ raw: "eA==", mediaType: "application/octet-stream" }],
  };
  const direct = await handleA2a(
    request("SendMessage", {
      message: {
        ...sendParams.message,
        parts: [{ data: { sellerRequest: { operation: "read_file" } } }],
      },
    }),
    {
      ...jobs,
      send: async () => agentMessage,
    },
  );
  assert.deepEqual(await direct.json(), {
    jsonrpc: "2.0",
    id: "client-id",
    result: { message: agentMessage },
  });
});

test("ListTasks filters the credential's single task and honors history and artifact controls", async () => {
  const list = async (params?: unknown) =>
    (await handleA2a(request("ListTasks", params), jobs)).json();
  const { artifacts, history, ...base } = task;
  assert.deepEqual((await list({ historyLength: 0 })).result, {
    tasks: [base],
    pageSize: 50,
    nextPageToken: "",
    totalSize: 1,
  });
  assert.deepEqual(
    (
      await list({
        includeArtifacts: true,
        contextId: task.contextId,
        statusTimestampAfter: "2026-11-29T03:00:00Z",
        pageSize: 1,
      })
    ).result,
    {
      tasks: [{ ...base, artifacts, history }],
      pageSize: 1,
      nextPageToken: "",
      totalSize: 1,
    },
  );
  for (const params of [
    { contextId: "different" },
    { status: "TASK_STATE_COMPLETED" },
    { statusTimestampAfter: "2026-11-30T00:00:00Z" },
  ]) {
    assert.deepEqual((await list(params)).result, {
      tasks: [],
      pageSize: 50,
      nextPageToken: "",
      totalSize: 0,
    });
  }
  assert.equal(
    (await list({ pageToken: "unknown-cursor" })).error.code,
    -32602,
  );
});

test("version and required extension are negotiated from standard headers", async () => {
  const value = rpc("GetTask", { id: task.id });
  const code = async (overrides: Record<string, string>, url?: string) => {
    const reply = await handleA2a(
      post(value, { headers: { ...headers, ...overrides }, url }),
      jobs,
    );
    return (await reply.json()).error?.code;
  };
  assert.equal(await code({ "A2A-Version": "0.3" }), -32009);
  assert.equal(await code({ "A2A-Version": "" }), -32009);
  assert.equal(await code({ "A2A-Version": "1.0.1" }), undefined);
  assert.equal(
    await code({ "A2A-Extensions": "https://unrelated.example/other" }),
    -32008,
  );
  assert.equal(
    await code({
      "A2A-Extensions": `https://unrelated.example/other, ${extensionUri(origin)}`,
    }),
    undefined,
  );
  const queried = await handleA2a(
    post(value, {
      url: `${origin}/api/a2a?A2A-Version=1.0`,
      headers: {
        "Content-Type": "application/json",
        "A2A-Extensions": extensionUri(origin),
      },
    }),
    jobs,
  );
  assert.deepEqual((await queried.json()).result, task);
  const absent = await handleA2a(
    post(value, { headers: { "Content-Type": "application/json" } }),
    jobs,
  );
  assert.equal((await absent.json()).error.code, -32009);
});

test("optional methods and unavailable private tasks use distinct standard A2A errors", async () => {
  for (const [method, expected] of [
    ["message/send", -32601],
    ["SendStreamingMessage", -32004],
    ["SubscribeToTask", -32004],
    ["GetExtendedAgentCard", -32004],
    ["CreateTaskPushNotificationConfig", -32003],
    ["GetTaskPushNotificationConfig", -32003],
    ["ListTaskPushNotificationConfigs", -32003],
    ["DeleteTaskPushNotificationConfig", -32003],
    ["CancelTask", -32002],
  ] as const) {
    const reply = await handleA2a(request(method, { id: task.id }), jobs);
    assert.equal((await reply.json()).error.code, expected, method);
  }
  const denied = await handleA2a(request("CancelTask", { id: task.id }), {
    ...jobs,
    get: async () => {
      throw new TenantError("forbidden", "secret", 403);
    },
  });
  assert.deepEqual((await denied.json()).error, {
    code: -32001,
    message: "Task not found",
  });
  const unauthenticated = await handleA2a(request("GetTask", { id: task.id }), {
    ...jobs,
    get: async () => {
      throw new TenantError("forbidden", "secret", 401);
    },
  });
  assert.equal(unauthenticated.status, 401);
  assert.ok(unauthenticated.headers.has("WWW-Authenticate"));
});

test("bad media, legacy parts, free text, and callbacks fail before job execution", async () => {
  const untouched = {
    ...jobs,
    send: async (): Promise<A2aTask> => assert.fail("unexpected job dispatch"),
  };
  for (const [params, expected] of [
    [{ message: { ...sendParams.message, role: "user" } }, -32602],
    [
      {
        message: { ...sendParams.message, parts: [{ kind: "data", data: {} }] },
      },
      -32602,
    ],
    [
      { message: { ...sendParams.message, parts: [{ text: "approve this" }] } },
      -32005,
    ],
    [
      {
        message: {
          ...sendParams.message,
          parts: [{ url: "https://user-supplied.example/document" }],
        },
      },
      -32005,
    ],
    [
      {
        ...sendParams,
        configuration: {
          taskPushNotificationConfig: {
            url: "https://user-supplied.example/callback",
          },
        },
      },
      -32003,
    ],
  ] as const) {
    const reply = await handleA2a(request("SendMessage", params), untouched);
    assert.equal((await reply.json()).error.code, expected);
  }
  const nonJson = await handleA2a(
    post(rpc("SendMessage", sendParams), {
      headers: { ...headers, "Content-Type": "application/json-unsafe" },
    }),
    untouched,
  );
  assert.equal(nonJson.status, 415);
});

test("invalid envelopes, body limit, notifications and bounded batches are handled without mutation", async () => {
  const untouched = {
    ...jobs,
    send: async (): Promise<A2aTask> => assert.fail("unexpected job dispatch"),
  };
  const malformed = await handleA2a(
    new Request(`${origin}/api/a2a`, { headers, method: "POST", body: "{" }),
    untouched,
  );
  assert.equal((await malformed.json()).error.code, -32700);
  const oversized = await handleA2a(
    new Request(`${origin}/api/a2a`, {
      headers,
      method: "POST",
      body: " ".repeat(a2aMaxBodyBytes + 1),
    }),
    untouched,
  );
  assert.equal(oversized.status, 413);
  const notification = {
    jsonrpc: "2.0",
    method: "SendMessage",
    params: sendParams,
  };
  assert.equal((await handleA2a(post(notification), untouched)).status, 204);
  assert.equal(
    (await (await handleA2a(post([]), untouched)).json()).error.code,
    -32600,
  );
  assert.equal(
    (
      await (
        await handleA2a(
          post(Array.from({ length: 9 }, () => notification)),
          untouched,
        )
      ).json()
    ).error.code,
    -32600,
  );
  const batch = await handleA2a(
    post([notification, rpc("GetTask", { id: task.id }), false]),
    untouched,
  );
  assert.deepEqual(await batch.json(), [
    { jsonrpc: "2.0", id: "client-id", result: task },
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Request payload validation error" },
    },
  ]);
});
