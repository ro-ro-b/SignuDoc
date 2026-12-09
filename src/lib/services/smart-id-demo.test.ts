import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { smartIdFixture } from "./smart-id-demo-test-support.ts";
import { readCms } from "./pdf-ltv.ts";
import { checkSignerSignature } from "./signer-cms.ts";
import { smartDemoEnabled, smartDemoWorkspaceId } from "./smart-id-demo.ts";
const base = {
  state: "0123456789abcdef0123456789abcdef",
  returnUrl: "https://app.example.test/api/signing/provider/return",
  contentDigest: randomBytes(32),
  query: new URLSearchParams(),
};
test("Smart-ID Demo opens only for one exact internal workspace ID", () => {
  const allowed = "ws_" + "a".repeat(24);
  const other = "ws_" + "b".repeat(24);
  for (const id of [undefined, "", " ", "1", "00000000-0000-4000-8000-000000000000", allowed + "," + other]) {
    const env = { SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: id };
    assert.equal(smartDemoWorkspaceId(env), null);
    assert.equal(smartDemoEnabled(allowed, env), false);
  }
  const env = { SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: allowed };
  assert.equal(smartDemoWorkspaceId(env), allowed);
  assert.equal(smartDemoEnabled(allowed, env), true);
  assert.equal(smartDemoEnabled(other, env), false);
});
test("Smart-ID Demo verifies the private signer, both signed OCSP statuses, and the document digest", async () => {
  const f = smartIdFixture(),
    input = {
      ...base,
      documentName: "agreement",
      level: "advanced" as const,
      signer: { name: "OK TEST", email: "fictional@example.test" },
    };
  assert.equal(
    smartDemoEnabled("tenant-a", {
      SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: "tenant-b",
    }),
    false,
  );
  await assert.rejects(
    f.provider.start({
      ...input,
      signer: { ...input.signer, name: "Wrong Guest" },
    }),
  );
  const initial = await f.provider.start(input);
  const next = (data: Record<string, unknown>) =>
    f.provider.resume({ ...base, data });
  const chose = await next(initial.data);
  assert.ok(chose.kind === "redirect");
  f.state.delay = 1;
  assert.deepEqual(await next(chose.data), chose);
  f.state.wrongDocument = true;
  await assert.rejects(next(chose.data));
  f.state.wrongDocument = false;
  f.state.unexpectedChoiceSignature = true;
  await assert.rejects(next(chose.data));
  f.state.unexpectedChoiceSignature = false;
  for (const invalid of ["name", "id"]) {
    f.state.badCertificate = invalid;
    await assert.rejects(next(chose.data));
  }
  f.state.badCertificate = "";
  for (const endpoint of ["leaf", "issuer"]) {
    for (const fault of [
      "expired",
      "revoked",
      "unknown",
      "forged",
      "malformed",
      "malformedStatus",
      "wrongResponder",
      "duplicate",
      "offline",
    ]) {
      f.state.badEndpoint = endpoint;
      f.state.badOcsp = fault;
      await assert.rejects(next(chose.data));
    }
  }
  assert.equal(f.posts.length, 1);
  f.state.badEndpoint = "";
  const signed = await next(chose.data);
  assert.ok(signed.kind === "redirect");
  assert.equal(signed.data.code, "0047");
  f.state.wrongSignature = true;
  await assert.rejects(next(signed.data));
  f.state.wrongSignature = false;
  f.state.unexpectedParameters = true;
  await assert.rejects(next(signed.data));
  f.state.unexpectedParameters = false;
  await assert.rejects(
    f.provider.resume({
      ...base,
      contentDigest: randomBytes(32),
      data: signed.data,
    }),
  );
  const complete = await next(signed.data);
  assert.ok(complete.kind === "signed");
  assert.deepEqual(complete.demoSessions, f.sessions);
  const certificates = readCms(complete.cms).certificates;
  assert.equal(certificates.length, 3);
  assert.deepEqual(certificates, [...certificates].sort(Buffer.compare));
  assert.equal(
    checkSignerSignature(complete.cms, base.contentDigest, {
      level: "advanced",
    }).certificate.x509.toLegacyObject().subject.GN,
    "OK",
  );
  assert.deepEqual(await next(signed.data), complete);
  assert.equal(f.posts.length, 2);
  assert.deepEqual(f.statuses.slice(-2), ["leaf", "issuer"]);
  await assert.rejects(next({ ...signed.data, until: 0 }));
});
test("a lost Smart-ID submission acknowledgement remains held without a new provider call", async () => {
  const f = smartIdFixture(),
    p = f.provider,
    step = await p.start({
      ...base,
      level: "advanced",
      documentName: "agreement",
      signer: { name: "OK TEST", email: "guest@example.test" },
    });
  const choice = await p.resume({ ...base, data: step.data });
  assert.ok(choice.kind === "redirect");
  f.state.loseSigningReply = true;
  const held = await p.resume({ ...base, data: choice.data });
  assert.ok(held.kind === "redirect");
  await assert.rejects(p.resume({ ...base, data: held.data }));
  await assert.rejects(p.resume({ ...base, data: held.data }));
  assert.equal(f.posts.length, 2);
});
