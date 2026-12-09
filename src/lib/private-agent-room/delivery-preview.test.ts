import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import test from "node:test";
import { generateSeller } from "../agent-pilot-browser/protocol.ts";
import {
  openVerifiedFile,
  readVerifiedDeliveryFile,
  RoomHttpError,
} from "./browser.ts";
import {
  canPreviewDelivery,
  deliveryPreviewContent,
} from "./delivery-preview.ts";
import type { JobEvent, JobFile } from "./protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";

const encode = (text: string) => new TextEncoder().encode(text);
const deliverable = encode("A verified delivery\n");
const file: JobFile = {
  filename: "accepted.txt",
  sha256: createHash("sha256").update(deliverable).digest("hex"),
  contentBase64: Buffer.from(deliverable).toString("base64"),
};
const delivery: JobEvent = {
  version: 8,
  requestId: "accepted/id",
  actor: "seller",
  kind: "deliver",
  body: {
    filename: file.filename,
    sha256: file.sha256,
    size: deliverable.length,
  },
  createdAt: Date.now(),
  sellerProof: null,
};

test("buyer opens the requested private delivery and receives only its verified bytes", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json(file),
  );
  assert.deepEqual(await readVerifiedDeliveryFile("test/job", delivery), {
    filename: file.filename,
    bytes: deliverable,
  });
  assert.deepEqual(fetch.mock.calls[0].arguments, [
    "/api/private-agent-jobs/test%2Fjob?file=accepted%2Fid",
    { cache: "no-store" },
  ]);
});

test("seller requests the exact file with the connected device's signature", async (t) => {
  const key = await generateSeller();
  const { publicKeyPem } = key.seller;
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (url: string, init?: RequestInit) => {
      assert.equal(url, "/api/private-agent-jobs/test%2Fjob/seller");
      assert.equal(init?.method, "POST");
      assert.equal(init?.cache, "no-store");
      assert.equal(init?.credentials, "omit");
      const { signature, ...request } = JSON.parse(String(init?.body));
      assert.equal(request.operation, "read_file");
      assert.equal(request.publicKey, publicKeyPem);
      assert.equal(request.jobId, "test/job");
      assert.deepEqual(request.body, { deliveryId: delivery.requestId });
      assert.equal(request.expectedVersion, null);
      assert.equal(
        verify(
          null,
          Buffer.from(canonicalJson(request)),
          publicKeyPem,
          Buffer.from(signature, "base64"),
        ),
        true,
      );
      return Response.json(file);
    },
  );
  assert.deepEqual(await readVerifiedDeliveryFile("test/job", delivery, key), {
    filename: file.filename,
    bytes: deliverable,
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("file opening rejects unavailable files, different bytes and signed metadata mismatches", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Unavailable" }, { status: 404 }),
  );
  await assert.rejects(
    readVerifiedDeliveryFile("test", delivery),
    (error: unknown) =>
      error instanceof RoomHttpError &&
      error.status === 404 &&
      error.message === "Unavailable",
  );

  fetch.mock.mockImplementation(async () =>
    Response.json({ ...file, contentBase64: btoa("tampered") }),
  );
  await assert.rejects(
    readVerifiedDeliveryFile("test", delivery),
    /bytes differ/,
  );

  fetch.mock.mockImplementation(async () =>
    Response.json({ ...file, filename: "another.txt" }),
  );
  await assert.rejects(
    readVerifiedDeliveryFile("test", delivery),
    /signed delivery details/,
  );

  fetch.mock.mockImplementation(async () => Response.json(file));
  await assert.rejects(
    readVerifiedDeliveryFile("test", {
      ...delivery,
      body: { ...delivery.body, size: 1 },
    }),
    /signed delivery details/,
  );
});

test("the preview accepts recognized PDF and raster bytes and treats markup as plain text only", () => {
  const pdf = encode("%PDF-1.7\nrest of PDF");
  const markup = "<script>window.opener</script>";
  const png = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  assert.equal(canPreviewDelivery("result.PDF"), true);
  assert.equal(canPreviewDelivery("result.svg"), false);
  assert.deepEqual(
    deliveryPreviewContent({ filename: "result.PDF", bytes: pdf }),
    { kind: "pdf" },
  );
  assert.deepEqual(
    deliveryPreviewContent({ filename: "result.png", bytes: png }),
    { kind: "image", type: "image/png" },
  );
  assert.deepEqual(
    deliveryPreviewContent({ filename: "result.txt", bytes: encode(markup) }),
    { kind: "text", text: markup },
  );
  for (const filename of [
    "result.html",
    "result.svg",
    "result.docx",
    "result.pdf",
    "result.png",
    "result.constructor",
  ])
    assert.equal(
      deliveryPreviewContent({ filename, bytes: encode(markup) }),
      null,
    );
  assert.equal(
    deliveryPreviewContent({
      filename: "result.txt",
      bytes: Uint8Array.of(0, 255),
    }),
    null,
  );
});

test("the download-only action saves the original bytes with an attachment MIME type", async (t) => {
  const link = {
    href: "",
    download: "",
    click: t.mock.fn(),
    remove: t.mock.fn(),
  };
  const append = t.mock.fn();
  Object.assign(globalThis, {
    document: { createElement: () => link, body: { append } },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "document"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const create = t.mock.method(URL, "createObjectURL", () => "blob:test");
  const revoke = t.mock.method(URL, "revokeObjectURL", () => {});
  const filename = "result.svg";
  const result = await openVerifiedFile(
    async () => ({ filename, bytes: deliverable }),
    false,
  );
  assert.equal(result, "downloaded");
  const blob = create.mock.calls[0].arguments[0] as Blob;
  assert.equal(blob.type, "application/octet-stream");
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), deliverable);
  assert.equal(link.download, filename);
  assert.equal(link.href, "blob:test");
  assert.equal(append.mock.callCount(), 1);
  assert.equal(link.click.mock.callCount(), 1);
  assert.equal(link.remove.mock.callCount(), 1);
  t.mock.timers.tick(60_000);
  assert.equal(revoke.mock.callCount(), 1);
});
