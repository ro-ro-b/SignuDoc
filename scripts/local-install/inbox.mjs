import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

const { host, port } = new URL(process.env.APP_URL);
const outbox = process.env.EMAIL_CAPTURE_DIR;
const appOrigins = new Set([
  process.env.SIGNUDOC_ISSUANCE_URL,
  process.env.SIGNUDOC_AGREEMENTS_URL,
  process.env.SIGNUDOC_AGENTS_URL,
]);
const messageName = /^\d+-capture-[\da-f-]{36}\.json$/;

function escape(value) {
  return String(value).replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        character
      ],
  );
}

function messageText(text) {
  return String(text ?? "")
    .split(/(https?:\/\/[^\s<>"']+)/g)
    .map((part, index) => {
      if (index % 2) {
        const url = URL.parse(part);
        if (
          url &&
          !url.username &&
          !url.password &&
          appOrigins.has(url.origin)
        ) {
          return `<a href="${escape(url.href)}">${escape(part)}</a>`;
        }
      }
      return escape(part);
    })
    .join("");
}

async function capturedMail() {
  const filenames = (await readdir(outbox))
    .filter((filename) => messageName.test(filename))
    .sort()
    .reverse()
    .slice(0, 50);
  return Promise.all(
    filenames.map(async (filename) => {
      const { capturedAt, subject, text, to } = JSON.parse(
        await readFile(join(outbox, filename), "utf8"),
      );
      return `<details><summary>${escape(subject)}</summary>
<p>To ${escape(to)} · ${escape(capturedAt)}</p>
<pre>${messageText(text)}</pre></details>`;
    }),
  );
}

const headers = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

createServer(async (request, response) => {
  if (request.headers.host !== host) {
    response.writeHead(421, headers).end();
    return;
  }
  if (request.method !== "GET" || request.url !== "/") {
    response.writeHead(404, headers).end();
    return;
  }

  try {
    const messages = await capturedMail();
    response.writeHead(200, headers).end(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SignuDoc local inbox</title>
<style>
body{font:1rem/1.5 system-ui,sans-serif;margin:3rem auto;padding:0 1rem;max-width:56rem}
details{border-top:1px solid #8885;padding:1rem 0} summary{cursor:pointer;font-weight:600}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<h1>SignuDoc local inbox</h1>
<p>Messages captured by this installation. Refresh to check for new mail.</p>
${messages.join("\n") || "<p>No messages yet.</p>"}
</html>`);
  } catch (error) {
    console.error("[inbox] Could not read captured messages:", error);
    response.writeHead(500, headers).end("Could not read captured messages.");
  }
}).listen(Number(port), "0.0.0.0", () => {
  console.log(`[install] Local email inbox: ${process.env.APP_URL}`);
});
