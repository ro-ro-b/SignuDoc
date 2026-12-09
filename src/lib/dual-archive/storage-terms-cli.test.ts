import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { confirmPinnedArchiveStorage } from "../../../scripts/confirm-archive-storage.ts";
import { encryptArchivePdf } from "./crypto.ts";
import { archiveDigest, encodeArchiveAsset } from "./proof.ts";
import { archiveStorageConfirmationBytes } from "./storage-terms.ts";

test("the operator signs only after reading the exact encrypted file and its recursive root pin on the selected Kubo node", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "signudoc-confirm-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "operator.pem");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await writeFile(
    keyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  const cid = "bafybeia" + "a".repeat(51);
  const file = "/ipfs/" + cid + "/asset.json";
  const asset = encodeArchiveAsset(
    encryptArchivePdf(Buffer.from("%PDF-1.7 local test")).ciphertext,
  );
  const input = {
    operatorId: "keystore-owner",
    rpc: "http://127.0.0.1:5001/api/v0/",
    target: {
      organizationId: "4".repeat(24),
      archiveObjectId: "5".repeat(24),
      previousActionId: "test-head",
      revision: 2,
      assetSha256: archiveDigest(asset),
      ipfsPath: file,
      retainedUntil: Date.now() + 100000,
    },
    keyFile,
  };
  let root = cid,
    pinType = "recursive",
    content: Buffer = asset;
  let localLeafMissing = false;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.origin, "http://127.0.0.1:5001");
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    requests.push(url.pathname);
    if (url.pathname === "/api/v0/cat") {
      assert.equal(url.searchParams.get("arg"), file);
      if (localLeafMissing && url.searchParams.get("offline") === "true")
        return new Response("No local block", { status: 500 });
      assert.equal(url.searchParams.get("offline"), "true");
      return new Response(Uint8Array.from(content));
    }
    assert.equal(url.pathname, "/api/v0/pin/ls");
    assert.equal(url.searchParams.get("arg"), cid);
    assert.equal(url.searchParams.get("type"), "recursive");
    assert.equal(url.searchParams.get("offline"), "true");
    return Response.json({ Keys: { [root]: { Type: pinType } } });
  });
  const signed = await confirmPinnedArchiveStorage(input);
  assert.deepEqual(signed.target, input.target);
  assert.ok(
    verify(
      null,
      archiveStorageConfirmationBytes(signed),
      publicKey,
      Buffer.from(signed.signature, "base64url"),
    ),
  );
  assert.deepEqual(requests, ["/api/v0/cat", "/api/v0/pin/ls"]);
  // Pin metadata and a reachable peer cannot substitute for a missing local
  // leaf. Refuse before even opening the operator's signing key.
  localLeafMissing = true;
  requests.length = 0;
  await assert.rejects(
    confirmPinnedArchiveStorage({ ...input, keyFile: join(dir, "unopened.pem") }),
    /Archive read failed \(HTTP 500\)/,
  );
  assert.deepEqual(requests, ["/api/v0/cat"]);
  localLeafMissing = false;
  pinType = "indirect";
  await assert.rejects(
    confirmPinnedArchiveStorage(input),
    /recursive archive pin/,
  );
  pinType = "recursive";
  root = "someone-elses-root";
  await assert.rejects(
    confirmPinnedArchiveStorage(input),
    /recursive archive pin/,
  );
  root = cid;
  content = Buffer.from("wrong bytes");
  await assert.rejects(confirmPinnedArchiveStorage(input), /SHA-256 mismatch/);
  content = encodeArchiveAsset(Buffer.from("plaintext"));
  await assert.rejects(
    confirmPinnedArchiveStorage({
      ...input,
      target: { ...input.target, assetSha256: archiveDigest(content) },
    }),
    /archive envelope/,
  );
  content = asset;
  await assert.rejects(
    confirmPinnedArchiveStorage({
      ...input,
      target: { ...input.target, retainedUntil: Date.now() - 1 },
    }),
    /expired/,
  );
  await chmod(keyFile, 0o644);
  await assert.rejects(confirmPinnedArchiveStorage(input), /input file/);
});
