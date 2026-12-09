import assert from "node:assert/strict";
import test from "node:test";
import { encryptArchivePdf, MAX_ARCHIVE_CIPHERTEXT_BYTES } from "./crypto.ts";
import { ARCHIVE_ENVELOPE_OVERHEAD, ARCHIVE_MAGIC } from "./envelope.ts";
import {
  archiveAssetPathIsValid,
  archiveCidIsValid,
  createArchiveIpfs,
  readArchiveIpfsAsset,
} from "./ipfs.ts";

const raw = "bafkreih" + "7".repeat(50) + "4";
const dag = "bafybeia" + "a".repeat(51);
const archive = encryptArchivePdf(Buffer.from("%PDF-1.7 Synthetic."));
const rpc = createArchiveIpfs({ apiUrl: "http://127.0.0.1:5001" });

test("the archive accepts canonical supported CIDv1 bytes and codecs", () => {
  for (const cid of [raw, dag]) assert.ok(archiveCidIsValid(cid));
  for (const cid of [
    null,
    raw.toUpperCase(),
    raw + "\n",
    raw.slice(0, -1) + "5",
    raw.slice(0, 7) + "i" + raw.slice(8),
    raw + "/file",
    "/ipfs/" + raw,
    "Qm" + "a".repeat(44),
  ]) {
    assert.equal(archiveCidIsValid(cid), false);
  }
});

test("RPC permits server-configured HTTPS and loopback HTTP and rejects URL credentials, paths, and query arguments", () => {
  for (const url of [
    "https://archive.example/api/v0/",
    "http://localhost:5001",
    "http://[::1]:5001/api/v0",
  ]) {
    assert.ok(createArchiveIpfs({ apiUrl: url }));
  }
  for (const url of [
    "http://remote.example",
    "file:///etc",
    "https://user:pass@archive.example",
    "https://archive.example/foo",
    "https://archive.example/?token=secret",
    "http://127.0.0.1/#fragment",
  ]) {
    assert.throws(() => createArchiveIpfs({ apiUrl: url }));
  }
});

test("local identification matches Kubo 0.43.1 raw and balanced UnixFS CIDs", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Local identification attempted an RPC.");
  });
  const vectors = [
    [48, "bafkreigxnxb4sp6cxbnrfxal3jnypg6wg35wxzfmja6mmq2hhie34px6k4"],
    [262144, "bafkreiatrhlg6gzvumg4rgwnmo2wbujfmnggwokuzp2jqimgderpb7ngg4"],
    [262145, "bafybeick6egiefv4d4y2gxqnsl6unjahmheijiurvrf5zjlmk5wavozp3y"],
    [524288, "bafybeig2i7y3aepyvqtkl2bsrfewr72anpdnsqahznubvtai6azbp7ugym"],
    [2097192, "bafybeib3zp3uwcsbet2vbjjj6mxdej5umwf3susb6tugmg4pfacdyiofhq"],
    [
      MAX_ARCHIVE_CIPHERTEXT_BYTES,
      "bafybeihjtv4sbdu5nsp63bp7gkxdpinhnboz5e6pheav6ledmt2klgrnjq",
    ],
  ] as const;
  // These synthetic envelopes were hashed with ipfs add --only-hash using
  // the same import arguments as put.
  for (const [size, expected] of vectors) {
    const envelope = Buffer.alloc(size);
    for (let i = 0; i < size; i++) envelope[i] = (i * 31 + (i >>> 16)) % 256;
    envelope.set(ARCHIVE_MAGIC);
    envelope.writeUInt32BE(
      size - ARCHIVE_ENVELOPE_OVERHEAD,
      ARCHIVE_MAGIC.length,
    );
    assert.equal(await rpc.identify(envelope), expected);
  }
  await assert.rejects(rpc.identify(Buffer.from("invalid envelope")));
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("put posts only the ciphertext with an opaque filename, and get returns the envelope", async (t) => {
  const client = createArchiveIpfs({
    apiUrl: "https://archive.example/api/v0",
    authorization: "Bearer synthetic",
  });
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (url: URL, options: RequestInit) => {
      assert.equal(url.origin, "https://archive.example");
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert.ok(options.signal instanceof AbortSignal);
      assert.equal(
        new Headers(options.headers).get("authorization"),
        "Bearer synthetic",
      );
      if (url.pathname === "/api/v0/add") {
        assert.equal(url.searchParams.get("pin"), "true");
        assert.equal(url.searchParams.get("cid-version"), "1");
        assert.ok(options.body instanceof FormData);
        const file = options.body.get("file");
        assert.ok(file instanceof File);
        assert.equal(file.name, "archive.bin");
        assert.deepEqual(Array.from(options.body.keys()), ["file"]);
        assert.deepEqual(
          Buffer.from(await file.arrayBuffer()),
          archive.ciphertext,
        );
        return Response.json({ Hash: raw });
      }
      assert.equal(url.pathname, "/api/v0/cat");
      assert.equal(url.searchParams.get("arg"), raw);
      assert.equal(options.body, undefined);
      return new Response(new Uint8Array(archive.ciphertext));
    },
  );
  assert.equal(await client.put(archive.ciphertext), raw);
  assert.deepEqual(await client.get(raw), archive.ciphertext);
  await assert.rejects(client.put(Buffer.from("%PDF-1.7 raw plaintext")));
  await assert.rejects(client.get(raw + "/file"));
  assert.equal(fetchMock.mock.callCount(), 2);
});

test("failed and excessive add and cat responses are rejected without retaining diagnostics", async (t) => {
  for (const response of [
    Response.json({ Hash: raw.toUpperCase() }),
    new Response("private diagnostic"),
    new Response(
      JSON.stringify({ Hash: raw }) + "\n" + JSON.stringify({ Hash: raw }),
    ),
    new Response("x".repeat(4097)),
    new Response("private diagnostic", { status: 502 }),
    new Response(null, { status: 200 }),
  ]) {
    const spy = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(
      rpc.put(archive.ciphertext),
      (error: Error) => !error.message.includes("private diagnostic"),
    );
    spy.mock.restore();
  }
  for (const response of [
    new Response(new Uint8Array(archive.ciphertext), {
      headers: { "Content-Length": String(MAX_ARCHIVE_CIPHERTEXT_BYTES + 1) },
    }),
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(MAX_ARCHIVE_CIPHERTEXT_BYTES));
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
      }),
    ),
    new Response("unsealed bytes"),
  ]) {
    const spy = t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(rpc.get(raw));
    spy.mock.restore();
  }
});

test("pin readback accepts only a direct or recursive pin for the exact CID", async (t) => {
  for (const [keys, expected] of [
    [{ [raw]: { Type: "direct" } }, true],
    [{ [raw]: { Type: "recursive" } }, true],
    [{ [raw]: { Type: "indirect" } }, false],
    [{ [dag]: { Type: "recursive" } }, false],
    [{}, false],
  ] as const) {
    const spy = t.mock.method(
      globalThis,
      "fetch",
      async (url: URL, options: RequestInit) => {
        assert.equal(url.pathname, "/api/v0/pin/ls");
        assert.equal(url.searchParams.get("arg"), raw);
        assert.equal(url.searchParams.get("cid-base"), "base32");
        assert.equal(options.body, undefined);
        return Response.json({ Keys: keys });
      },
    );
    assert.equal(await rpc.isPinned(raw), expected);
    await assert.rejects(rpc.isPinned(`${raw}/file`));
    assert.equal(spy.mock.callCount(), 1);
    spy.mock.restore();
  }
});

test("Dual storage paths allow canonical CIDv0 and CIDv1 and validated nested directory entries", () => {
  const v0 = "QmYwAPJzv5CZsnAzt8auVZRnGi2C7hTx8xKcz8n2PNW2UK";
  const sha512Root =
    "bafybgqaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  for (const path of [
    "/ipfs/" + sha512Root + "/dir/file.json",
    "/ipfs/" + v0 + "/file.json",
    "/ipfs/" + dag + "/signed/agreements/archive.bin",
    "/ipfs/" + raw,
  ]) {
    assert.ok(archiveAssetPathIsValid(path));
  }
  for (const path of [
    "/ipns/" + v0,
    "/ipfs/" + v0 + "/..",
    "/ipfs/" + dag + "/%2f",
    "/ipfs/" + raw + "/file",
    "/ipfs/" + dag + "/a//b",
    "/ipfs/" + dag + "/a/./b",
    "/ipfs/" + dag + "/.hidden/b",
    "/ipfs/" + dag + "/a/../b",
    "/ipfs/" + dag + "/" + "x".repeat(256),
    "/ipfs/" + dag + ("/" + "x".repeat(100)).repeat(21),
    "/ipfs/" + sha512Root.slice(0, -1),
    "/ipfs/" + sha512Root.slice(0, -1) + "b",
    "/ipfs/" + raw + "?key=secret",
    "/ipfs/" + raw + "\n",
    "/ipfs/Qm" + "z".repeat(44),
  ]) {
    assert.equal(archiveAssetPathIsValid(path), false);
  }
});

test("both external asset readers request only the exact IPFS file and reject oversized responses", async (t) => {
  const path = "/ipfs/" + dag + "/signed/agreements/archive.json";
  const asset = Buffer.from('{"ciphertext":"opaque"}');
  const spy = t.mock.method(
    globalThis,
    "fetch",
    async (url: URL, options: RequestInit) => {
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
      if (url.hostname === "127.0.0.1") {
        assert.equal(options.method, "POST");
        assert.equal(url.pathname, "/api/v0/cat");
        assert.equal(url.searchParams.get("arg"), path);
      } else {
        assert.equal(options.method, "GET");
        assert.equal(url.origin, "https://independent.example");
        assert.equal(url.pathname, path);
        assert.equal(url.search, "");
      }
      return new Response(new Uint8Array(asset));
    },
  );
  assert.deepEqual(
    await readArchiveIpfsAsset(
      { rpc: "http://127.0.0.1:5001" },
      path,
      asset.length,
    ),
    asset,
  );
  assert.deepEqual(
    await readArchiveIpfsAsset(
      { gateway: "https://independent.example" },
      path,
      asset.length,
    ),
    asset,
  );
  await assert.rejects(
    readArchiveIpfsAsset({ gateway: "https://independent.example" }, path, 1),
  );
  await assert.rejects(
    readArchiveIpfsAsset({ gateway: "http://remote.example" }, path, 100),
  );
  await assert.rejects(
    readArchiveIpfsAsset({ rpc: "http://127.0.0.1:5001" }, path + "/..", 100),
  );
  assert.equal(spy.mock.callCount(), 3);
});
