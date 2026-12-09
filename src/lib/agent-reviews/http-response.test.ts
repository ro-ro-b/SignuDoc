import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewResponse } from "./http-response.ts";
import { packedReviewFormat, readReviewResponse } from "./read-response.ts";

test("ordinary and large private review responses both cross an HTTP proxy as JSON", async () => {
  const note = "Long fictional rate reference ".repeat(10);
  for (const size of [2, 20_000]) {
    const data = Array.from({ length: size }, (_, i) => ({
      shipment: i,
      reference: note,
    }));
    const result = await reviewResponse(
      Promise.resolve(
        Response.json(data, {
          headers: { "Cache-Control": "private, no-store" },
        }),
      ),
    );
    assert.equal(result.headers.get("Cache-Control"), "private, no-store");
    assert.equal(result.headers.get("Content-Encoding"), null);
    const wire = await result.clone().json();
    if (size === 2) assert.deepEqual(wire, data);
    else assert.equal(wire.format, packedReviewFormat);
    assert.deepEqual(await readReviewResponse(result), data);
  }
});
