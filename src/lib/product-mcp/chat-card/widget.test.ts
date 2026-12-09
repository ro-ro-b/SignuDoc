import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { cardWidgetHtml, cardWidgetLinkOrigins, renderCardWidget } from "./widget.ts";

type Rpc = {
  id?: string;
  jsonrpc?: string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
};

class Element {
  children: Element[] = [];
  dataset: Record<string, string> = {};
  hidden = false;
  attributes = new Map<string, string>();
  textContent = "";
  listener?: () => void | Promise<void>;
  disabled = false;
  open = false;
  value = "";
  files?: File[];

  get childElementCount() {
    return this.children.length;
  }

  append(...items: Element[]) {
    this.children.push(...items);
  }

  replaceChildren() {
    this.children = [];
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(_: string, listener: () => void | Promise<void>) {
    this.listener = listener;
  }

  getBoundingClientRect() {
    return { height: 210 };
  }
}

const host = "https://host.example";
const otherHost = "https://different-host.example";
const approved = cardWidgetLinkOrigins[1] + "/workspace";
const sampleCard = {
  app: "issuance",
  workspace: "Fictional samples",
  title: "Issued document",
  subtitle: "Illustrative output",
  status: "Current",
  facts: [{ label: "State", value: "Current", previous: "Draft" }],
  notice: "Use the issued version when sharing.",
  links: [{ label: "Open document", url: approved }],
};

function mount(html = cardWidgetHtml) {
  const code = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(code);
  const elements = new Map(
    Array.from(html.matchAll(/id="([^"]+)"/g), ([, id]) => [
      id,
      new Element(),
    ]),
  );
  const get = (id: string) => {
    const element = elements.get(id);
    assert.ok(element, id);
    return element;
  };
  const sent: Array<{ message: Rpc; origin: string }> = [];
  const parent = {
    postMessage: (message: Rpc, origin: string) =>
      sent.push({ message, origin }),
  };
  const documentElement = new Element();
  type MessageHandler = (event: {
    data: Rpc;
    source: object;
    origin: string;
  }) => void;
  let messageHandler: MessageHandler | undefined;
  const timers = new Map<() => void, number>();
  runInNewContext(code, {
    URL,
    btoa: globalThis.btoa,
    createImageBitmap: async () => ({ close() {} }),
    crypto: globalThis.crypto,
    document: {
      documentElement,
      getElementById: get,
      createElement: () => new Element(),
    },
    window: {
      parent,
      innerWidth: 320,
      addEventListener: (_: string, fn: MessageHandler) => {
        messageHandler = fn;
      },
      removeEventListener: () => {
        messageHandler = undefined;
      },
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: (fn: () => void, ms: number) => {
      timers.set(fn, ms);
      return fn;
    },
    clearTimeout: (fn: () => void) => timers.delete(fn),
  });

  function receive(data: Rpc, origin = host, source: object = parent) {
    messageHandler?.({ data: { jsonrpc: "2.0", ...data }, source, origin });
  }

  function expire(duration: number) {
    for (const [fn, ms] of timers) {
      if (ms === duration) {
        timers.delete(fn);
        fn();
      }
    }
  }

  function connect() {
    receive({
      id: sent[0].message.id,
      result: {
        protocolVersion: "2026-01-26",
        hostContext: { theme: "dark", containerDimensions: { maxHeight: 190 } },
      },
    });
  }

  function display(card: unknown = sampleCard) {
    receive({
      method: "ui/notifications/tool-result",
      params: { structuredContent: { card } },
    });
  }

  return { sent, get, receive, connect, display, expire, documentElement };
}

test("initializes once, pins the parent origin and applies host context", () => {
  const view = mount();
  assert.equal(view.get("state").textContent, "Waiting for SignuDoc…");
  assert.equal(view.sent.length, 1);
  const [init] = view.sent;
  assert.ok(init.message.id);
  assert.equal(init.origin, "*");
  assert.equal(init.message.method, "ui/initialize");

  view.display();
  assert.equal(view.get("title").textContent, "");
  view.receive(
    { id: init.message.id, result: { protocolVersion: "2026-01-26" } },
    host,
    { postMessage() {} },
  );
  view.receive(
    { id: init.message.id, result: { protocolVersion: "2026-01-26" } },
    "null",
  );
  assert.equal(view.sent.length, 1);
  view.connect();
  assert.equal(view.sent[1].message.method, "ui/notifications/initialized");
  assert.equal(view.sent[1].origin, host);
  assert.equal(view.sent[2].message.method, "ui/notifications/size-changed");
  const size = view.sent[2].message.params as { width: number; height: number };
  assert.equal(size.width, 320);
  assert.equal(size.height, 190);
  assert.equal(view.documentElement.dataset.theme, "dark");

  const lightTheme = {
    method: "ui/notifications/host-context-changed",
    params: { theme: "light" },
  };
  view.receive(lightTheme, otherHost);
  assert.equal(view.documentElement.dataset.theme, "dark");
  view.receive(lightTheme);
  assert.equal(view.documentElement.dataset.theme, "light");
});

test("renders all products, literal text, prior values and empty states", () => {
  const view = mount();
  view.connect();

  for (const [app, label] of [
    ["issuance", "Issuance"],
    ["agreements", "Agreements"],
    ["agents", "Agents"],
  ]) {
    view.display({ ...sampleCard, app, title: "<b>Sample & details</b>" });
    assert.equal(view.get("product").textContent, "SignuDoc " + label);
    assert.equal(view.get("title").textContent, "<b>Sample & details</b>");
    assert.equal(view.get("workspace").textContent, "Fictional samples");
    assert.equal(view.get("status").textContent, "Current");
    const [, description] = view.get("facts").children[0].children;
    assert.equal(description.textContent, "Current");
    assert.equal(description.children[0].textContent, "Previously Draft");
  }

  view.display({ app: "agents", workspace: "Sample", title: "No jobs" });
  for (const id of ["facts", "links", "status", "subtitle", "notice"]) {
    assert.equal(view.get(id).hidden, true, id);
  }
  view.display({});
  assert.match(view.get("state").textContent, /No card details/);
  assert.equal(view.get("details").hidden, true);

  view.display();
  view.receive({
    method: "ui/notifications/tool-result",
    params: { isError: true, structuredContent: { card: sampleCard } },
  });
  assert.match(view.get("state").textContent, /couldn’t confirm/);
  assert.equal(view.get("facts").children.length, 0);
  view.receive({ method: "ui/notifications/tool-cancelled" });
  assert.match(view.get("state").textContent, /cancelled/);
});

test("only submits HTTPS links to the exact Sandbox origins after a click", () => {
  const view = mount();
  view.connect();
  view.display({
    ...sampleCard,
    links: [
      ...cardWidgetLinkOrigins.map((url) => ({ label: "Open", url })),
      ...[
        "javascript:alert(1)",
        "//signudoc-issuance-sandbox.vercel.app/workspace",
        "http://signudoc-issuance-sandbox.vercel.app",
        "https://signudoc-issuance-sandbox.vercel.app:8080",
        "https://user@signudoc-issuance-sandbox.vercel.app",
        "https://signudoc-issuance-sandbox.vercel.app.evil.example",
        "https://signudoc.example@non-sandbox.example",
        "https://icbmatrix-signudoc-mainnet.vercel.app",
        "blob:https://signudoc-issuance-sandbox.vercel.app/id",
      ].map((url) => ({ label: "Invalid", url })),
    ],
  });
  const buttons = view.get("links").children;
  assert.equal(buttons.length, cardWidgetLinkOrigins.length);
  assert.ok(
    !view.sent.some(({ message }) => message.method === "ui/open-link"),
  );

  for (const [index, button] of buttons.entries()) {
    button.listener?.();
    const current = view.sent.at(-1);
    assert.ok(current);
    assert.equal(current.origin, host);
    assert.equal(current.message.method, "ui/open-link");
    assert.equal(
      (current.message.params as { url: string }).url,
      cardWidgetLinkOrigins[index] + "/",
    );
    assert.equal(button.attributes.get("aria-disabled"), "true");
    view.receive({ id: current.message.id, result: {} }, otherHost);
    assert.equal(button.attributes.get("aria-disabled"), "true");
    view.receive({ id: current.message.id, result: {} });
    assert.equal(button.attributes.has("aria-disabled"), false);
  }
});

test("reports bounded connection and link failures", () => {
  const offline = mount();
  offline.expire(5000);
  assert.match(offline.get("state").textContent, /couldn’t connect/);

  const view = mount();
  view.connect();
  view.expire(15000);
  assert.match(view.get("state").textContent, /No result has reached/);
  view.display();
  const [button] = view.get("links").children;
  button.listener?.();
  const id = view.sent.at(-1)?.message.id;
  assert.ok(id);
  view.receive({ id, error: { code: -32000, message: "Sample denial" } });
  assert.match(view.get("link-feedback").textContent, /couldn’t open the link/);
  assert.equal(button.attributes.has("aria-disabled"), false);
  button.listener?.();
  view.expire(8000);
  assert.match(view.get("link-feedback").textContent, /couldn’t open the link/);
  assert.equal(button.attributes.has("aria-disabled"), false);
});

test("distinguishes an unsent desk review from a supplier revision and opens an explicit chat follow-up", async () => {
  const view = mount();
  view.connect();
  view.display({
    ...sampleCard,
    app: "agents",
    kind: "quote-comparison",
    compareReference: "PUR-5",
    draft: {
      subject: "Review requested",
      body: "Please review the attached terms. Unsent.",
    },
    prompts: [
      { label: "Review evidence", text: "Show the evidence on this job." },
    ],
  });
  assert.equal(view.get("draft-panel").hidden, false);
  assert.equal(view.get("draft-panel").open, false);
  assert.match(view.get("draft-body").textContent, /Unsent/);
  assert.equal(view.get("file-panel").hidden, false);
  const [button] = view.get("prompts").children;
  const posted = button.listener?.();
  const message = view.sent.at(-1)!.message;
  assert.equal(message.method, "ui/message");
  view.receive({ id: message.id, result: {} });
  await posted;
  view.display(sampleCard);
  assert.equal(view.get("draft-panel").hidden, true);
  assert.equal(view.get("file-panel").hidden, true);
  assert.equal(view.get("prompts").hidden, true);
});

test("buyer explicitly submits the selected PDF bytes to the read-only comparison with the exact reference", async () => {
  const view = mount();
  view.connect();
  view.display({ ...sampleCard, app: "agents", compareReference: "PUR-5" });
  const input = view.get("file-input");
  input.files = [
    new File(["%PDF-fixture"], "candidate.pdf", { type: "application/pdf" }),
  ];
  await input.listener?.();
  assert.equal(view.get("file-submit").hidden, false);
  assert.ok(!view.sent.some((x) => x.message.method === "tools/call"));
  const completed = view.get("file-submit").listener?.();
  const message = view.sent.at(-1)!.message;
  assert.equal(message.method, "tools/call");
  const params = message.params as {
    name: string;
    arguments: {
      reference: string;
      pdf: { filename: string; contentBase64: string };
    };
  };
  assert.equal(params.name, "compare_attached_quote");
  assert.equal(params.arguments.reference, "PUR-5");
  assert.deepEqual(
    Buffer.from(params.arguments.pdf.contentBase64, "base64"),
    Buffer.from("%PDF-fixture"),
  );
  view.receive({
    id: message.id,
    result: { structuredContent: { card: sampleCard } },
  });
  await completed;
  assert.equal(view.get("title").textContent, sampleCard.title);
});

test("issuance confirms file, type and workspace and reconciles an uncertain request with its original ID", async () => {
  const view = mount();
  view.connect();
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  view.display({
    ...sampleCard,
    issuance: {
      workspaceId,
      documentType: "certificate",
      types: ["certificate"],
    },
  });
  view.get("file-input").files = [new File(["%PDF-certificate"], "award.pdf")];
  await view.get("file-input").listener?.();
  assert.ok(!view.sent.some((x) => x.message.method === "tools/call"));
  const submission = view.get("file-submit").listener?.();
  type ToolCall = {
    name: string;
    arguments: {
      expectedWorkspaceId: string;
      requestId: string;
      pdfBase64?: string;
      documentType?: string;
    };
  };
  const issued = view.sent.at(-1)!.message.params as ToolCall;
  assert.equal(issued.name, "issue_document");
  assert.equal(issued.arguments.expectedWorkspaceId, workspaceId);
  assert.equal(issued.arguments.documentType, "certificate");
  view.expire(65000);
  await submission;
  assert.equal(view.get("file-submit").textContent, "Check issuance request");
  const resumed = view.get("file-submit").listener?.();
  const retry = view.sent.at(-1)!.message;
  const params = retry.params as ToolCall;
  assert.equal(params.name, "resume_document_issuance");
  assert.equal(params.arguments.requestId, issued.arguments.requestId);
  assert.equal(params.arguments.pdfBase64, undefined);
  view.receive({
    id: retry.id,
    result: {
      structuredContent: {
        status: "issued",
        reference: "SDOC-0123456789ABCDEF0123",
        requestId: issued.arguments.requestId,
        documentType: "certificate",
      },
    },
  });
  await resumed;
  assert.equal(view.get("status").textContent, "Issued");
  assert.equal(view.get("links").children.length, 2);
});

test("image and transcript previews send only the fingerprint and return a link for the original", async () => {
  const directory = new URL("../../../../public/issuance-examples/", import.meta.url);
  for (const [filename, documentType] of [
    ["artwork-approval.png", "artwork-approval"],
    ["student-transcript.pdf", "student-transcript"],
  ]) {
    const bytes = await readFile(new URL(filename, directory));
    const view = mount();
    view.connect();
    view.display({ ...sampleCard, issuance: { workspaceId: "demo", documentType, types: [documentType] } });
    view.get("file-input").files = [new File([Uint8Array.from(bytes)], filename)];
    await view.get("file-input").listener?.();
    assert.equal(view.get("file-submit").hidden, false);
    const submitted = view.get("file-submit").listener?.();
    const message = view.sent.at(-1)!.message;
    const params = message.params as { name: string; arguments: Record<string, string> };
    assert.equal(params.name, "issue_document_proof");
    assert.equal(params.arguments.fileSha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(params.arguments.documentType, documentType);
    assert.equal(params.arguments.pdfBase64, undefined);
    view.receive({ id: message.id, result: { structuredContent: {
      status: "issued", issuerHeld: true, reference: "SDOC-0123456789ABCDEF0123", documentType,
    } } });
    await submitted;
    assert.equal(view.get("links").children.length, 1);
    assert.match(view.get("notice").textContent, /original file/);
  }
});

test("an installed card opens only its configured loopback links", () => {
  const origin = "http://127.0.0.1:3000";
  const view = mount(renderCardWidget([origin], origin));
  view.connect();
  view.display({
    ...sampleCard,
    links: [
      { label: "Issued file", url: origin + "/verify/statement/index.html" },
      { label: "Wrong installation", url: approved },
      { label: "Wrong port", url: "http://127.0.0.1:3100/verify/statement/index.html" },
    ],
  });
  const links = view.get("links").children;
  assert.equal(links.length, 1);
  links[0].listener?.();
  assert.equal(
    (view.sent.at(-1)?.message.params as { url: string }).url,
    origin + "/verify/statement/index.html",
  );
});
