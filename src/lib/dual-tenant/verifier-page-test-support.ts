import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { TestContext } from "node:test";

const html = readFileSync(
  new URL("../../../public/verify/tenant/index.html", import.meta.url),
  "utf8",
);
let mountCount = 0;

export async function mountVerifierPage(
  t: TestContext,
  reference: string | URLSearchParams,
) {
  // The page's real module and event handlers, mounted against its actual IDs and
  // initial hidden/disabled state. File bytes and browser cryptography are real.
  type FileChange = (event: {
    target: { files: File[]; value: string };
  }) => Promise<void>;
  const changes = new Map<Element, FileChange>();

  class Element {
    value = "";
    textContent = "";
    dataset: Record<string, string> = {};
    disabled = false;
    hidden = false;
    open = false;
    append(...children: (Element | string)[]) {
      this.textContent += children.map(child => typeof child === "string" ? child : child.textContent).join("");
    }
    replaceChildren(...children: (Element | string)[]) {
      this.textContent = "";
      this.append(...children);
    }
    focus() {}
    addEventListener(type: string, listener: FileChange) {
      if (type === "change") changes.set(this, listener);
    }
  }

  const elements = new Map<string, Element>();
  for (const tag of html.matchAll(/<[\w-]+\b[^<>]*>/g)) {
    const id = /\bid="([^"]+)"/.exec(tag[0])?.[1];
    if (!id) continue;
    const element = new Element();
    element.hidden = /\shidden\b/.test(tag[0]);
    element.disabled = /\sdisabled\b/.test(tag[0]);
    elements.set(id, element);
  }
  function byId(id: string) {
    const node = elements.get(id);
    assert.ok(node, `Missing #${id} in the tenant verifier`);
    return node;
  }
  const location = new URL("https://verifier.example/verify/tenant");
  location.search = (
    typeof reference === "string"
      ? new URLSearchParams({ ref: reference })
      : reference
  ).toString();
  const globals = {
    document: {
      getElementById: byId,
      createElement: () => new Element(),
      createTextNode: (s: string) => s,
    },
    location,
    window: new Element(),
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() =>
      original
        ? Object.defineProperty(globalThis, key, original)
        : Reflect.deleteProperty(globalThis, key),
    );
  }
  // Each mount represents a new navigation with its own query string and File state.
  const script = new URL(
    "../../../public/verify/tenant/app.js",
    import.meta.url,
  );
  script.searchParams.set("mount", String(++mountCount));
  await import(script.href);
  const selectFile: FileChange = async (event) => {
    const fileChange = changes.get(byId("file"));
    assert.ok(fileChange, "The page did not enable the file picker");
    await fileChange(event);
  };
  const selectReceipt: FileChange = async (event) => {
    const receiptChange = changes.get(byId("receipt"));
    assert.ok(receiptChange);
    await receiptChange(event);
  };
  return { byId, selectFile, selectReceipt };
}
