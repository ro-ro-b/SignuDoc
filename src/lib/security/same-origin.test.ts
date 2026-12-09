import assert from "node:assert/strict";
import { test } from "node:test";

import { hasJsonBody, isSameOriginRequest } from "./same-origin.ts";

function request(
  headers: Record<string, string>,
  url = "https://sign.example.com/api/address-book",
) {
  return new Request(url, { headers, method: "POST" });
}

const env = { APP_URL: "https://sign.example.com" };

test("a request from this site's own page is accepted", () => {
  assert.equal(
    isSameOriginRequest(request({ "sec-fetch-site": "same-origin" }), env),
    true,
  );
  // Older browsers: Origin only.
  assert.equal(
    isSameOriginRequest(request({ origin: "https://sign.example.com" }), env),
    true,
  );
  // Behind a proxy the app may see itself as localhost; APP_URL still counts.
  assert.equal(
    isSameOriginRequest(
      request(
        { origin: "https://sign.example.com" },
        "http://localhost:3000/api/address-book",
      ),
      env,
    ),
    true,
  );
  // Not from a browser page at all: nothing for a forgery to ride on.
  assert.equal(isSameOriginRequest(request({}), env), true);
});

test("a request from another site, or a sibling one, is refused", () => {
  for (const fetchSite of ["cross-site", "same-site", "none"]) {
    assert.equal(
      isSameOriginRequest(
        request({
          origin: "https://sign.example.com",
          "sec-fetch-site": fetchSite,
        }),
        env,
      ),
      false,
      fetchSite,
    );
  }

  for (const origin of [
    "https://evil.example",
    "null",
    "https://sign.example.com.evil.example",
    "not a url",
  ]) {
    assert.equal(isSameOriginRequest(request({ origin }), env), false, origin);
  }
});

test("only a JSON body counts as one of this app's requests", () => {
  assert.equal(
    hasJsonBody(request({ "content-type": "application/json" })),
    true,
  );
  assert.equal(
    hasJsonBody(request({ "content-type": "application/json; charset=utf-8" })),
    true,
  );

  for (const contentType of [
    "text/plain",
    "application/x-www-form-urlencoded",
    "multipart/form-data; boundary=x",
    "",
  ]) {
    assert.equal(hasJsonBody(request({ "content-type": contentType })), false);
  }
});
