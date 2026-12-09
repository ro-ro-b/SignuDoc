import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

import { settlementPath } from "./settle-agreements.mjs";

const origins = {
  issuance: "http://localhost:3000",
  agreements: "http://localhost:3001",
  agents: "http://localhost:3002",
};
const inbox = "http://localhost:3003";
const resource = "/api/mcp/connect";
const metadata = "/.well-known/oauth-protected-resource" + resource;

const execute = promisify(execFile);

// Keep the event loop running while Docker replaces containers so HTTP
// clients observe the previous server closing its connections.
async function compose(...args) {
  const { stdout } = await execute("docker", ["compose", ...args], {
    encoding: "utf8",
    timeout: 240_000,
  });
  return stdout.trim();
}

async function request(address, status, options = {}) {
  const response = await fetch(address, {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    ...options,
    headers: { ...options.headers, connection: "close" },
  });
  assert.equal(
    response.status,
    status,
    `${options.method ?? "GET"} ${new URL(address).pathname}`,
  );
  return response;
}

for (const [app, origin] of Object.entries(origins)) {
  const landing = await request(origin, 200);
  const frontDoor = await landing.text();
  assert.ok(frontDoor.includes(`data-product="${app}"`));
  assert.ok(frontDoor.includes('href="/docs"'));
  assert.doesNotMatch(frontDoor, /href="https:\/\/[^"]+\.vercel\.app/);
  const directory = await request(origin + "/apps", 200);
  const page = await directory.text();
  assert.ok(page.includes('href="/docs"'));
  const verifier =
    (app === "issuance" ? "" : origins.issuance) +
    "/verify/statement/index.html";
  assert.ok(page.includes(`href="${verifier}?demo=original"`));
  for (const sibling of Object.values(origins)) {
    if (sibling !== origin) assert.ok(page.includes(`href="${sibling}"`));
  }
  const discovery = await request(origin + metadata, 200);
  assert.equal((await discovery.json()).resource, origin + resource);
  const oauth = await request(
    origin + "/.well-known/oauth-authorization-server",
    200,
  );
  assert.equal((await oauth.json()).issuer, origin);
  const challenge = await request(origin + resource, 401);
  assert.ok(
    challenge.headers.get("www-authenticate")?.includes(origin + metadata),
  );
}
await request(origins.issuance + "/setup", 404);
await request(origins.agents + "/setup", 404);
await request(origins.agents + "/api/workspace/restart", 403, {
  method: "POST",
  headers: { origin: origins.issuance, "content-type": "application/json" },
  body: "{}",
});

const agreement = origins.agreements;
for (const origin of [origins.issuance, origins.agents]) {
  await request(origin + settlementPath, 404, { method: "POST" });
}
const outsideWorker = await fetch(agreement + settlementPath, {
  method: "POST",
  redirect: "error",
  signal: AbortSignal.timeout(10_000),
});
assert.ok([401, 404].includes(outsideWorker.status));
await compose(
  "exec", "-T", "agreements", "node", "--input-type=module", "--eval",
  `
    import assert from "node:assert/strict";
    import { readFile } from "node:fs/promises";

    const url = new URL(${JSON.stringify(settlementPath)}, process.env.APP_URL);
    const options = { method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000) };
    assert.equal((await fetch(url, options)).status, 401);
    const key = (await readFile("/run/signudoc/agreement-worker/secret", "utf8")).trim();
    const success = await fetch(url, { ...options, headers: { authorization: "Bearer " + key } });
    assert.equal(success.status, 200);
    assert.deepEqual((await success.json()).agreements, []);
  `,
);

const setupToken = await compose(
  "exec",
  "-T",
  "agreements",
  "cat",
  "/run/signudoc/keys/setup-token",
);
assert.match(setupToken, /^[a-f0-9]{64}$/);
assert.ok(
  (await compose("logs", "--no-color", "migrate")).includes(agreement + "/setup"),
);
assert.match(
  await (await request(agreement + "/setup", 200)).text(),
  /Setup token/,
);
const credentials = {
  email: "administrator@example.test",
  password: randomBytes(24).toString("hex"),
};
const profile = {
  ...credentials,
  fullName: "Local Operator",
  organizationName: "Local Signing Smoke",
  supportAddress: "support@example.test",
};
function json(data, cookie) {
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: agreement,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(data),
  };
}
await request(
  agreement + "/api/setup",
  403,
  json({ ...profile, setupToken: "incorrect" }),
);
await request(agreement + "/api/setup", 201, json({ ...profile, setupToken }));
await request(agreement + "/api/setup", 409, json({ ...profile, setupToken }));
const login = await request(
  agreement + "/api/auth/sign-in/email",
  200,
  json(credentials),
);
const session = login.headers
  .getSetCookie()
  .find((entry) => entry.startsWith("better-auth.session_token="));
assert.ok(session?.includes("HttpOnly"));
assert.ok(!/; secure(?:;|$)/i.test(session));
const cookie = session.split(";")[0];
await request(agreement + "/dashboard", 200, { headers: { cookie } });

const mail = await request(
  agreement + "/api/admin/email",
  200,
  json({ action: "send_test" }, cookie),
);
assert.equal((await mail.json()).status.state, "capture");
assert.match(
  await (await request(inbox, 200)).text(),
  /Test email from Local Signing Smoke/,
);

const fixture = await readFile(
  "public/quote-demo/first-quote-QS-1048-unsigned.pdf",
);
const upload = new FormData();
upload.set("title", "First local PDF");
upload.set(
  "file",
  new Blob([fixture], { type: "application/pdf" }),
  "fixture.pdf",
);
const draft = await request(agreement + "/api/envelopes", 201, {
  method: "POST",
  headers: { origin: agreement, cookie },
  body: upload,
});
const { envelopeId } = await draft.json();
assert.match(envelopeId, /^[a-f0-9-]{36}$/);
const storageKey = await compose(
  "exec",
  "-T",
  "db",
  "psql",
  "-U",
  "signudoc",
  "-Atc",
  `select source_pdf_key from public.envelopes where id = '${envelopeId}'`,
);
assert.ok(storageKey && !storageKey.includes(".."));
const fixtureHash = createHash("sha256").update(fixture).digest("hex");
for (const app of Object.keys(origins)) {
  const stored = await compose(
    "exec",
    "-T",
    app,
    "sha256sum",
    `/var/lib/signudoc/files/${storageKey}`,
  );
  assert.equal(stored.split(/\s+/)[0], fixtureHash);
}

// Recreate the installation from the existing volumes. A cookie from the
// original server must still open the exact document after container recreation.
await compose("down");
await compose("up", "--wait", "--wait-timeout", "150");
assert.equal(
  await compose("exec", "-T", "agreements", "cat", "/run/signudoc/keys/setup-token"),
  setupToken,
);
assert.match(
  await compose("logs", "--no-color", "migrate"),
  /Applied 0 of \d+ migrations\./,
);
const readback = await request(
  agreement + `/api/envelopes/${envelopeId}/document`,
  200,
  {
    headers: { cookie },
  },
);
assert.deepEqual(Buffer.from(await readback.arrayBuffer()), fixture);
assert.match(
  await (await request(inbox, 200)).text(),
  /Test email from Local Signing Smoke/,
);
console.log(
  "Passed clean startup, product and connector origins, first-run setup, local mail, shared PDFs and restart.",
);
