import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import {
  uploadDualArchiveAsset,
  findDualArchiveAsset,
  verifyDualArchiveAsset,
  MAX_DUAL_ARCHIVE_ASSET_BYTES,
  type ArchiveProvider,
} from "./storage.ts";

const ORG = "6afd77445fb3ffbe9d765828";
const ID = "000000000000000000000001";
const CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3ftevgilx77dewu7u4sx2ua5q";
const NAME = "archive-0001.json";
const BYTES = Buffer.from('{"ciphertext":"cXVlc3Rpb24="}\n');
const SHA = createHash("sha256").update(BYTES).digest("hex");
const session = {
  access: {
    credential: () => ({
      kind: "access" as const,
      organizationId: ORG,
      token: "fictional-session",
    }),
  },
  workspace: { organizationId: ORG },
};
const API = DUAL_SANDBOX_ORIGIN + "/assets";

function context(fetch: typeof globalThis.fetch) {
  return {
    transport: {
      bases: {
        identity: "https://api.dual.network",
        sandbox: DUAL_SANDBOX_ORIGIN,
      },
      fetch,
    },
  };
}
function metadata(provider: ArchiveProvider) {
  const path = provider === "gcs" ? ORG + "/assets/" + ID : CID + "/" + NAME;
  const url =
    (provider === "gcs"
      ? "https://storage.googleapis.com/bucket/"
      : "https://gateway.pinata.cloud/ipfs/") + path;
  return {
    id: ID,
    name: NAME,
    folder: "assets",
    provider,
    is_public: provider === "ipfs",
    path,
    url,
    hash: provider === "ipfs" ? CID : "abc",
    size: BYTES.length,
  };
}
const input = (provider: ArchiveProvider) => ({
  provider,
  name: NAME,
  id: ID,
  sha256: SHA,
});

for (const provider of ["gcs", "ipfs"] as const) {
  test("uploads one exact JSON envelope using " + provider, async () => {
    let posts = 0;
    const ctx = context(async (url, init) => {
      posts++;
      assert.equal(url, API);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer fictional-session",
      );
      const form = init?.body as FormData;
      assert.deepEqual([...form.keys()].sort(), [
        "file",
        "folder",
        "is_public",
        "provider",
      ]);
      assert.equal(form.get("provider"), provider);
      assert.equal(form.get("folder"), "assets");
      assert.equal(form.get("is_public"), String(provider === "ipfs"));
      const part = form.get("file") as File;
      assert.equal(part.name, NAME);
      assert.deepEqual(Buffer.from(await part.arrayBuffer()), BYTES);
      return Response.json(metadata(provider));
    });
    assert.deepEqual(
      await uploadDualArchiveAsset(ctx, session, {
        provider,
        name: NAME,
        bytes: BYTES,
      }),
      { id: ID },
    );
    assert.equal(posts, 1);
  });
  test("rereads exact metadata, URL, and bytes on " + provider, async () => {
    const asset = metadata(provider);
    const link =
      asset.url + (provider === "gcs" ? "?X-Goog-Signature=fictional" : "");
    const calls: string[] = [];
    const ctx = context(async (url, init) => {
      calls.push(String(url));
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      const auth = new Headers(init?.headers).get("authorization");
      if (url === API + "/" + ID) {
        assert.ok(auth);
        return Response.json({
          ...asset,
          is_public: provider === "gcs" ? undefined : true,
        });
      }
      if (url === API + "/" + ID + "/download?noRedirect=true") {
        assert.ok(auth);
        return Response.json({ url: link });
      }
      assert.equal(auth, null);
      if (init?.method === "HEAD") {
        assert.equal(url, asset.url);
        return new Response(null, { status: 403 });
      }
      assert.equal(url, link);
      return new Response(BYTES);
    });
    assert.deepEqual(
      await verifyDualArchiveAsset(ctx, session, input(provider)),
      { id: ID, ipfsPath: provider === "ipfs" ? CID + "/" + NAME : null },
    );
    assert.equal(calls.length, provider === "gcs" ? 4 : 3);
  });
}

test("a lost upload response is never retried; recovery reads all pages with the exact folder/name filter", async () => {
  let posts = 0,
    gets = 0;
  const asset = metadata("gcs");
  const ctx = context(async (value, init) => {
    if (init?.method === "POST") {
      posts++;
      throw new Error("network reset");
    }
    const url = new URL(String(value));
    gets++;
    assert.equal(url.searchParams.get("name"), NAME);
    assert.equal(url.searchParams.get("folder"), "assets");
    if (!url.searchParams.has("next"))
      return Response.json({
        assets: [
          { ...asset, provider: "ipfs" },
          { ...asset, folder: "avatars" },
          { ...asset, name: "earlier-" + NAME },
          { ...asset, is_public: true },
        ],
        next: "next page/2",
      });
    assert.equal(url.searchParams.get("next"), "next page/2");
    return Response.json({ assets: [asset] });
  });
  await assert.rejects(
    uploadDualArchiveAsset(ctx, session, { ...input("gcs"), bytes: BYTES }),
    /confirmed response/,
  );
  assert.deepEqual(await findDualArchiveAsset(ctx, session, input("gcs")), {
    id: ID,
  });
  assert.equal(posts, 1);
  assert.equal(gets, 2);
});
test("absence, ambiguous matches and repeated cursors are distinguished", async () => {
  const asset = metadata("gcs");
  const find = (page: object) =>
    findDualArchiveAsset(
      context(async () => Response.json(page)),
      session,
      input("gcs"),
    );
  assert.equal(await find({ assets: [] }), null);
  await assert.rejects(
    find({ assets: [asset, { ...asset, id: "000000000000000000000002" }] }),
    /More than one/,
  );
  await assert.rejects(find({ assets: [], next: "cycle" }), /incomplete/);
});
test("invalid names, raw bytes, size and organization bindings cannot dispatch", async () => {
  let calls = 0;
  const ctx = context(async () => {
    calls++;
    return Response.error();
  });
  for (const bytes of [
    Buffer.from("plaintext"),
    Buffer.from([255]),
    Buffer.alloc(MAX_DUAL_ARCHIVE_ASSET_BYTES + 1),
  ]) {
    await assert.rejects(
      uploadDualArchiveAsset(ctx, session, { ...input("ipfs"), bytes }),
    );
  }
  await assert.rejects(
    uploadDualArchiveAsset(ctx, session, {
      ...input("ipfs"),
      name: "../x.json",
      bytes: BYTES,
    }),
  );
  await assert.rejects(
    findDualArchiveAsset(
      ctx,
      { ...session, workspace: { organizationId: ID } },
      input("gcs"),
    ),
  );
  await assert.rejects(
    findDualArchiveAsset(
      {
        transport: {
          ...ctx.transport,
          bases: { ...ctx.transport.bases, sandbox: "https://example.org" },
        },
      },
      session,
      input("gcs"),
    ),
  );
  assert.equal(calls, 0);
});
test("rejects a substituted download host or object path before an external request", async () => {
  for (const provider of ["gcs", "ipfs"] as const) {
    const asset = metadata(provider);
    for (const link of [
      "https://someone.example/ipfs/" + asset.path,
      asset.url + "/other",
      asset.url + "#fragment",
    ]) {
      let calls = 0;
      const ctx = context(async (url) => {
        calls++;
        return Response.json(url === API + "/" + ID ? asset : { url: link });
      });
      await assert.rejects(
        verifyDualArchiveAsset(ctx, session, input(provider)),
      );
      assert.equal(calls, 2);
    }
  }
});
test("accepts a signed virtual-hosted URL for exactly the stored GCS bucket and key", async () => {
  const asset = metadata("gcs");
  const signed =
    "https://bucket.storage.googleapis.com/" +
    asset.path +
    "?X-Goog-Signature=fictional";
  const ctx = context(async (url, init) => {
    if (url === API + "/" + ID) return Response.json(asset);
    if (url === API + "/" + ID + "/download?noRedirect=true")
      return Response.json({ url: signed });
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    if (url === asset.url && init?.method === "HEAD")
      return new Response(null, { status: 403 });
    assert.equal(url, signed);
    return new Response(BYTES);
  });
  assert.deepEqual(await verifyDualArchiveAsset(ctx, session, input("gcs")), {
    id: ID,
    ipfsPath: null,
  });
});
test("rejects a public ordinary asset even if metadata defaults to private, and rejects wrong SHA or byte count", async () => {
  const asset = metadata("gcs");
  for (const [unsigned, body, reason] of [
    [200, BYTES, /privacy/],
    [403, Buffer.alloc(BYTES.length), /SHA-256/],
    [403, Buffer.alloc(BYTES.length + 1), /response could not/],
  ] as const) {
    const ctx = context(async (url, init) => {
      if (url === API + "/" + ID) return Response.json(asset);
      if (String(url).startsWith(API + "/"))
        return Response.json({
          url: asset.url + "?X-Goog-Signature=fictional",
        });
      if (init?.method === "HEAD")
        return new Response(null, { status: unsigned });
      return new Response(body);
    });
    await assert.rejects(
      verifyDualArchiveAsset(ctx, session, input("gcs")),
      reason,
    );
  }
});
test("an unrecognized IPFS gateway is never contacted; an altered CID or directory path fails", async () => {
  const source = metadata("ipfs");
  const asset = { ...source, url: "https://127.0.0.1/ipfs/" + source.path };
  const urls: string[] = [];
  const ctx = context(async (value) => {
    const url = String(value);
    urls.push(url);
    if (url === API + "/" + ID) return Response.json(asset);
    if (url.startsWith(API + "/")) return Response.json({ url: asset.url });
    assert.equal(url, "https://ipfs.io/ipfs/" + asset.path);
    return new Response(BYTES);
  });
  await verifyDualArchiveAsset(ctx, session, input("ipfs"));
  assert.equal(urls.length, 3);
  for (const mutated of [
    { ...asset, hash: "other" },
    { ...asset, path: CID + "/../x" },
  ]) {
    await assert.rejects(
      verifyDualArchiveAsset(
        context(async (url) =>
          Response.json(url === API + "/" + ID ? mutated : { url: asset.url }),
        ),
        session,
        input("ipfs"),
      ),
      /path|CID/,
    );
  }
});

test("Mainnet storage uses its own credential endpoint and requires archive-specific consent", async () => {
  const calls: string[] = [];
  const ctx = {
    transport: {
      bases: {
        identity: "https://api.dual.network",
        sandbox: DUAL_SANDBOX_ORIGIN,
        network: "mainnet" as const,
      },
      mainnetAgreementWrites: { organizationId: ORG },
      mainnetOperationWrites: undefined as
        | { organizationId: string; operation: string; digest: string }
        | undefined,
      fetch: (async (raw, init) => {
        const url = String(raw);
        calls.push(url);
        assert.equal(new URL(url).origin, "https://api.dual.network");
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer fictional-session",
        );
        return Response.json(
          init?.method === "POST"
            ? metadata("gcs")
            : { assets: [], next: null },
        );
      }) as typeof fetch,
    },
  };
  const upload = { provider: "gcs" as const, name: NAME, bytes: BYTES };
  await assert.rejects(
    uploadDualArchiveAsset(ctx, session, upload),
    /exact owner/,
  );
  assert.equal(calls.length, 0);
  ctx.transport.mainnetOperationWrites = {
    organizationId: ORG,
    operation: "withdrawal",
    digest: "a".repeat(64),
  };
  await assert.rejects(
    uploadDualArchiveAsset(ctx, session, upload),
    /exact owner/,
  );
  assert.equal(calls.length, 0);
  await findDualArchiveAsset(ctx, session, upload);
  ctx.transport.mainnetOperationWrites.operation = "archive";
  await uploadDualArchiveAsset(ctx, session, upload);
  assert.equal(calls.length, 2);
  ctx.transport.bases = {
    ...ctx.transport.bases,
    ...{ mainnet: DUAL_SANDBOX_ORIGIN },
  };
  await assert.rejects(findDualArchiveAsset(ctx, session, upload), /session/);
  assert.equal(
    calls.length,
    2,
    "misconfigured cross-network endpoint dispatches nothing",
  );
});

test("a native IPFS gateway from the other network is rejected before download", async () => {
  let downloads = 0;
  const asset = {
    ...metadata("ipfs"),
    url: `https://ipfs.dual.network/ipfs/${CID}/${NAME}`,
  };
  const ctx = context(async (raw) => {
    const url = String(raw);
    if (url.startsWith(API))
      return Response.json(
        url.includes("/download") ? { url: asset.url } : asset,
      );
    downloads++;
    throw new Error("Cross-network download");
  });
  await assert.rejects(
    verifyDualArchiveAsset(ctx, session, input("ipfs")),
    /different network/,
  );
  assert.equal(downloads, 0);
});
