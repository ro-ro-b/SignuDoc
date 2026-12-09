// Open a private workflow receipt on the holder's machine. Nothing is uploaded.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { verifyWorkflowProof } from "../../src/lib/agent-workflows/native-proof.ts";
import { workflowPublicReader } from "./public-reader.ts";

const [receiptFile, deliveryFile, issuer] = process.argv.slice(2);
if (process.argv.length !== 5 || !/^0x[a-f\d]{40}$/i.test(issuer)) {
  throw Error(
    "Usage: node scripts/agent-workflows/inspect.ts RECEIPT.json DELIVERY.json TRUSTED_OWNER_ADDRESS",
  );
}
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const style = `
:root{color-scheme:light;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#1c2133;background:#f5f5fa}
*{box-sizing:border-box}body{margin:0}header{background:white;border-bottom:1px solid #dedfea}
.bar,main{max-width:940px;margin:auto;padding:20px 24px}.bar{display:flex;align-items:center;justify-content:space-between;gap:1em}
.brand{font-size:22px;font-weight:750;letter-spacing:-.06em}.context{font-size:14px;color:#555b70}
main{padding-top:42px;padding-bottom:50px}h1{font-size:clamp(32px,5vw,50px);line-height:1.06;letter-spacing:-.05em;margin:12px 0 16px}
h2{font-size:23px;letter-spacing:-.035em;margin:0 0 12px}p,li,summary{line-height:1.55}
section{background:white;border:1px solid #dddfea;border-radius:16px;padding:24px;margin:20px 0}
code,pre{font-family:ui-monospace,monospace;overflow-wrap:anywhere}code{color:#393d52;font-size:.9em}
pre{white-space:pre-wrap;background:#f6f6fa;padding:16px;border-radius:8px;font-size:13px}summary{cursor:pointer}
dt{font-weight:650;margin-top:12px}dd{margin:4px 0 0;overflow-wrap:anywhere;line-height:1.5}ul{padding-left:20px}a{color:#3f38a5;text-underline-offset:.17em}
.action{display:inline-block;background:#473ecc;color:white;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600}
.status{color:#17614a;font-weight:650}.failed{color:#962633}time{font-variant-numeric:tabular-nums}footer{color:#555b70;font-size:14px}
`;
const page = (heading: string, body: string) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(heading)} · SignuDoc</title><style>${style}</style><header><div class="bar"><span class="brand">SignuDoc</span><span class="context">Local receipt verifier</span></div></header><main><h1>${escape(heading)}</h1>${body}</main></html>`;

async function inspect() {
  const [text, bytes] = await Promise.all([
    readFile(receiptFile, "utf8"),
    readFile(deliveryFile),
  ]);
  const proof = JSON.parse(text);
  const { reader, read, responses, origin, network } = workflowPublicReader(proof.network);
  const verified = await verifyWorkflowProof(proof, bytes, issuer, reader, network);
  const objectPath = "/objects/" + verified.objectId;
  const object = z
    .object({
      custom: z.strictObject({
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      }),
      owner: z.string(),
    })
    .parse(responses.get(objectPath));
  const attributes = await read(objectPath + "/attributes?limit=1");
  // A nonempty continuation cursor would leave more attributes unchecked.
  const attrPage = z
    .object({ attributes: z.array(z.unknown()), next: z.string().nullish() })
    .parse(attributes);
  if (attrPage.attributes.length || attrPage.next)
    throw Error("This object has additional public attributes.");
  const links = new Map([
    [objectPath, "Object"],
    ["/templates/" + proof.native.templateId, "Template"],
    ["/action-logs?id=" + verified.actionId + "&limit=1", "Mint action"],
    [objectPath + "/state-changes?limit=2", "Object history"],
    [objectPath + "/attributes?limit=1", "Public attributes"],
  ]);
  const raw = Array.from(
    links,
    ([path, label]) =>
      `<details><summary>${label}</summary><p><a href="${escape(origin + path)}" target="_blank" rel="noreferrer">Open on Dual</a></p><pre>${escape(JSON.stringify(responses.get(path), null, 2))}</pre></details>`,
  ).join("");
  const answer = JSON.parse(bytes.toString("utf8"));
  const findings = Object.entries(answer.outputs)
    .map(
      ([key, value]) =>
        `<dt>${escape(key.replaceAll("_", " "))}</dt><dd>${escape(String(value))}</dd>`,
    )
    .join("");
  return page(
    "Private receipt verified",
    `
    <p class="status">The signed delivery matches the acceptance recorded on Dual.</p>
    <section><h2>${escape(proof.claim.workflow.definition.title)}</h2><p>The signed review contains these findings. They are visible here on your computer.</p><dl>${findings}</dl></section>
    <section><h2>What anyone can see</h2><p>The object publishes one application field. Its value is the salted SHA-256 fingerprint of the private receipt claim.</p>
    <pre>fingerprint\n${object.custom.fingerprint}</pre><p>Dual also exposes the owner's wallet address and wallet ID, transaction fees, timestamps and integrity hashes. The history contains one mint. The public attributes list is empty.</p>
    <a href="${origin + objectPath}" target="_blank" rel="noreferrer">Open the public object on Dual ↗</a></section>
    <section><h2>What the private files prove</h2><p>SignuDoc checked the reviewer's signature over the delivered file, the workflow rules, and the fingerprint against a mint by the expected workspace owner.</p>
    <p>Expected issuer<br><code>${escape(issuer)}</code></p><p>Verified delivery SHA-256<br><code>${escape(verified.sha256)}</code></p>
    <p>The receipt and delivery were read on this computer. Only public identifiers were sent to Dual.</p></section>
    <section><h2>Inspect the public responses</h2>${raw}</section>
    <footer><p>Checked at <time>${escape(new Date().toISOString())}</time></p><a class="action" href="/">Verify again</a></footer>`,
  );
}
const server = createServer(async (req, res) => {
  const address = server.address();
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (
    typeof address !== "object" ||
    !address ||
    req.headers.host !== "127.0.0.1:" + address.port ||
    req.method !== "GET" ||
    req.url !== "/"
  ) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  try {
    res.end(await inspect());
  } catch (error) {
    const reason =
      error instanceof z.ZodError
        ? "The receipt or public response has an unexpected format."
        : error instanceof Error
          ? error.message
          : "Verification failed.";
    res
      .writeHead(422)
      .end(
        page(
          "Verification incomplete",
          '<p class="failed">' +
            escape(reason) +
            '</p><a href="/">Check again</a>',
        ),
      );
  }
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address === "object")
    console.log("http://127.0.0.1:" + address.port + "/");
});
