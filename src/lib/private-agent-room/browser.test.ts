import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import { test } from "node:test";
import { generateSeller } from "../agent-pilot-browser/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  compareLocalDeliveryFile,
  fileForDelivery,
  previewWithInvite,
  sellerAction,
} from "./browser.ts";
import {
  maxFileBytes,
  privateJobProtocol,
  type SellerRequest,
} from "./protocol.ts";

test("preview leaves the slot open and the independent browser key signs the exact bytes sent to the seller API", async (t) => {
  const jobId = crypto.randomUUID(),
    device = await generateSeller(),
    token = "x".repeat(43);
  assert.equal(device.privateKey.extractable, false);
  const calls: { url: string; init: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Response.json({ ok: true });
  });
  await previewWithInvite(jobId, token);
  assert.equal(calls[0].url, "/api/private-agent-jobs/" + jobId + "/seller");
  assert.equal(calls[0].init.method, undefined);
  assert.equal(
    new Headers(calls[0].init.headers).get("Authorization"),
    "Bearer " + token,
  );
  assert.equal(calls[0].init.credentials, "omit");
  await sellerAction(jobId, device, "open", {}, null, token);
  const text = "id,name\r\n42,Gallery Å\r\n";
  const delivery = await fileForDelivery(new File([text], "job.csv"));
  assert.equal(delivery.contentBase64, Buffer.from(text).toString("base64"));
  assert.equal(
    delivery.sha256,
    createHash("sha256").update(text).digest("hex"),
  );
  await sellerAction(jobId, device, "deliver", delivery, 6);
  for (const [index, call] of calls.slice(1).entries()) {
    const { signature, ...signed } = JSON.parse(
      String(call.init.body),
    ) as SellerRequest;
    assert.equal(call.init.method, "POST");
    assert.equal(call.init.credentials, "omit");
    assert.equal(
      new Headers(call.init.headers).get("Authorization"),
      index === 0 ? "Bearer " + token : null,
    );
    assert.equal(signed.protocol, privateJobProtocol);
    assert.equal(signed.jobId, jobId);
    assert.equal(signed.expectedVersion, index === 0 ? null : 6);
    assert.deepEqual(signed.body, index === 0 ? {} : delivery);
    assert(
      verify(
        null,
        Buffer.from(canonicalJson(signed)),
        device.seller.publicKeyPem,
        Buffer.from(signature, "base64"),
      ),
    );
  }
});

test("local delivery comparison checks the bytes and size without using the filename", async () => {
  const bytes = "delivery-v1";
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const expected = { sha256, size: Buffer.byteLength(bytes) };
  assert.deepEqual(
    await compareLocalDeliveryFile(new File([bytes], "renamed.txt"), expected),
    { filename: "renamed.txt", size: expected.size, sha256, matched: true },
  );
  const edited = await compareLocalDeliveryFile(
    new File(["delivery-v2"], "renamed.txt"),
    expected,
  );
  assert.equal(edited.size, expected.size);
  assert.notEqual(edited.sha256, sha256);
  assert.equal(edited.matched, false);
  const oversized = await compareLocalDeliveryFile(
    new File([new Uint8Array(maxFileBytes + 1)], "large.txt"),
    expected,
  );
  assert.equal(oversized.size, maxFileBytes + 1);
  assert.equal(oversized.sha256, null);
  assert.equal(oversized.matched, false);
});
