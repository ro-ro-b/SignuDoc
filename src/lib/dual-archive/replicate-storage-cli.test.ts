import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { replicateArchiveStorage } from "../../../scripts/replicate-archive-storage.ts";
import { encryptArchivePdf } from "./crypto.ts";
import { archiveDigest, encodeArchiveAsset } from "./proof.ts";

const target = {
  organizationId: "4".repeat(24),
  archiveObjectId: "5".repeat(24),
  previousActionId: "test-head",
  revision: 2,
  ipfsPath: "/ipfs/bafybeid2xoqcmv7rc4l4u4hhliltqswbbup2wyiovwzrei6xghyhz6vh3m",
  assetSha256: "0".repeat(64),
  retainedUntil: 1858222086869,
};
const rpc = "http://127.0.0.1:5011";
const sourceRpc = "http://127.0.0.1:5012";
const peerId = "12D3KooW" + "A".repeat(44);

test("replication validates source selection, target and endpoints before I/O", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw new Error("unexpected request");
  });
  await assert.rejects(replicateArchiveStorage({ target, rpc }));
  await assert.rejects(
    replicateArchiveStorage({ target, rpc, car: "x.car", sourceRpc }),
  );
  await assert.rejects(
    replicateArchiveStorage({
      target,
      rpc,
      sourceRpc: "https://user:secret@example.test",
    }),
  );
  await assert.rejects(
    replicateArchiveStorage({
      target,
      rpc: "http://public.example.test",
      car: "x.car",
    }),
  );
  await assert.rejects(
    replicateArchiveStorage({
      target: { ...target, ipfsPath: target.ipfsPath + "/../key" },
      rpc,
      car: "x.car",
    }),
  );
  assert.equal(fetch.mock.callCount(), 0);
});

test("two endpoint aliases of one peer cannot produce a replica receipt", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    requests.push(url.pathname);
    return Response.json({ ID: peerId });
  });
  await assert.rejects(
    replicateArchiveStorage({ target, rpc, sourceRpc }),
    /same Kubo peer/,
  );
  assert.deepEqual(requests, ["/api/v0/id", "/api/v0/id"]);
});

const kubo = process.env.SIGNUDOC_TEST_KUBO;
test(
  "real offline Kubo rejects the wrong root, corrupt blocks, incomplete DAG, sibling files and the wrong digest before destination import",
  {
    skip: kubo
      ? false
      : "set SIGNUDOC_TEST_KUBO to a Kubo executable to run offline integration",
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "signudoc-replication-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const run = async (...args: string[]) =>
      (
        await promisify(execFile)(kubo!, ["--offline", ...args], {
          encoding: "buffer",
          env: {
            NODE_ENV: process.env.NODE_ENV,
            PATH: process.env.PATH,
            IPFS_PATH: join(dir, "repo"),
            IPFS_CHECK_UPDATE: "false",
            IPFS_TELEMETRY: "off",
          },
        })
      ).stdout;
    await run("init", "--empty-repo");
    await run("config", "--json", "AutoConf.Enabled", "false");
    const asset = encodeArchiveAsset(
      encryptArchivePdf(Buffer.from("%PDF-1.7 synthetic integration fixture"))
        .ciphertext,
    );
    const file = join(dir, "asset.json"),
      car = join(dir, "input.car");
    await writeFile(file, asset);
    const addRoot = async (...files: string[]) =>
      (await run("add", "-Q", "-w", "--cid-version=1", ...files))
        .toString()
        .trim();
    const root = await addRoot(file);
    const bytes = await run("dag", "export", root);
    const actual = {
      ...target,
      ipfsPath: `/ipfs/${root}/asset.json`,
      assetSha256: archiveDigest(asset),
    };
    const requests: string[] = [];
    let pinType = "recursive";
    t.mock.method(
      globalThis,
      "fetch",
      async (url: URL, options: RequestInit) => {
        requests.push(url.pathname);
        switch (url.pathname) {
          case "/api/v0/id":
            return Response.json({ ID: peerId });
          case "/api/v0/dag/import": {
            assert.equal(url.searchParams.get("pin-roots"), "true");
            const blob = (options.body as FormData).get("file") as File;
            assert.deepEqual(Buffer.from(await blob.arrayBuffer()), bytes);
            return Response.json({
              Root: { Cid: { "/": root }, PinErrorMsg: "" },
            });
          }
          case "/api/v0/cat":
            assert.equal(url.searchParams.get("offline"), "true");
            return new Response(Uint8Array.from(asset));
          case "/api/v0/pin/ls":
            return Response.json({ Keys: { [root]: { Type: pinType } } });
          default:
            throw new Error("unexpected RPC");
        }
      },
    );
    const replicate = (overrides = {}) =>
      replicateArchiveStorage({
        rpc,
        car,
        kubo,
        target: { ...actual, ...overrides },
      });
    await writeFile(car, bytes);
    await assert.rejects(replicate({ assetSha256: target.assetSha256 }));
    await assert.rejects(replicate({ ipfsPath: target.ipfsPath }));
    const broken = Buffer.from(bytes);
    broken[broken.length - 1] ^= 1;
    await writeFile(car, broken);
    await assert.rejects(replicate());
    await writeFile(car, bytes.subarray(0, -asset.length));
    await assert.rejects(replicate());
    const sibling = join(dir, "other.txt");
    await writeFile(sibling, "unrelated");
    const otherRoot = await addRoot(file, sibling);
    await writeFile(car, await run("dag", "export", otherRoot));
    await assert.rejects(
      replicate({ ipfsPath: `/ipfs/${otherRoot}/asset.json` }),
      /other content/,
    );
    assert.ok(requests.every((path) => path === "/api/v0/id"));
    await writeFile(car, bytes);
    assert.equal((await replicate()).recursivePin, true);
    pinType = "indirect";
    await assert.rejects(replicate(), /Reconcile/);
  },
);
