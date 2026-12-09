import assert from "node:assert/strict";
import { test } from "node:test";

import {
  deriveWorkspaceKey,
  isWellFormedSessionToken,
  newSessionToken,
  openJson,
  sealJson,
  sessionIdFor,
} from "./crypto.ts";

test("sealed values open for their own row and purpose only", () => {
  const { key } = deriveWorkspaceKey("derived:secret-one");
  const sealed = sealJson(key, { accessToken: "a.b.c" }, "row-1", "session");

  assert.deepEqual(openJson(key, sealed, "row-1", "session"), {
    accessToken: "a.b.c",
  });
  // Copied into another row, or read for another purpose: nothing.
  assert.equal(openJson(key, sealed, "row-2", "session"), null);
  assert.equal(openJson(key, sealed, "row-1", "other"), null);

  // The token is not readable in what is stored.
  assert.equal(sealed.toString("utf8").includes("a.b.c"), false);
});

test("a changed byte, another key or another format does not open", () => {
  const { key } = deriveWorkspaceKey("derived:secret-one");
  const other = deriveWorkspaceKey("derived:secret-two").key;
  const sealed = sealJson(key, { ok: true }, "row", "session");
  const tampered = Buffer.from(sealed);

  tampered[tampered.length - 1] ^= 0x01;

  assert.equal(openJson(key, tampered, "row", "session"), null);
  assert.equal(openJson(other, sealed, "row", "session"), null);
  assert.equal(
    openJson(key, Buffer.from([2, ...sealed.subarray(1)]), "row", "session"),
    null,
  );
  assert.equal(openJson(key, Buffer.alloc(3), "row", "session"), null);
});

test("the key is derived with its own label, never the secret itself", () => {
  const derived = deriveWorkspaceKey("derived:secret-one");
  const dedicated = deriveWorkspaceKey("dedicated:secret-one");

  assert.equal(derived.key.length, 32);
  assert.notDeepEqual(derived.key, dedicated.key);
  assert.notEqual(derived.keyId, dedicated.keyId);
  assert.equal(derived.key.toString("utf8").includes("secret-one"), false);
  assert.deepEqual(deriveWorkspaceKey("derived:secret-one").key, derived.key);
});

test("session cookies are random and only their hash is stored", () => {
  const first = newSessionToken();
  const second = newSessionToken();

  assert.notEqual(first, second);
  assert.equal(isWellFormedSessionToken(first), true);
  assert.equal(isWellFormedSessionToken("short"), false);
  assert.equal(isWellFormedSessionToken(`${first}=`), false);
  assert.match(sessionIdFor(first), /^[0-9a-f]{64}$/);
  assert.notEqual(sessionIdFor(first), first);
});
