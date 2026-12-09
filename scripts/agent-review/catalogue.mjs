// Run in a clean checkout with Node 24 and dependencies installed. Uses public GETs only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  reviewCatalogue,
  filesUrl,
} from "../../src/lib/agent-pilot-dual/public-review.ts";
const signed = await reviewCatalogue();
const response = await fetch(filesUrl + "csv", {
  credentials: "omit",
  redirect: "error",
  signal: AbortSignal.timeout(20_000),
});
assert.equal(response.status, 200);
const original = Buffer.from(await response.arrayBuffer());
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert.equal(sha(original), signed.csvBytesHash);
const altered = Buffer.from(original);
assert(altered.length > 1);
altered[altered.length - 2] ^= 1;
assert.notEqual(sha(altered), signed.csvBytesHash);
console.log(
  JSON.stringify(
    {
      checkedAt: new Date().toISOString(),
      ...signed,
      originalFileMatches: true,
      changedBytes: 1,
      alteredFileMatches: false,
      alteredFileSha256: sha(altered),
      workspaceCredentialsUsed: false,
    },
    null,
    2,
  ),
);
