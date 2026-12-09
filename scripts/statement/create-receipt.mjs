// Create the fictional issuer's detached signature for this sample once.
// Keep the resulting public file and mint its fingerprint on Dual Sandbox.
import { createHash, webcrypto } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const publicAssets = new URL("../../public/verify/statement/", import.meta.url);
const { receiptFingerprint, receiptPayload } = await import(
  new URL("receipt.mjs", publicAssets)
);
const bytes = await readFile(new URL("samples/original.pdf", publicAssets));
const reference = "WCD-6EC6840492CA7742B149";
if (!bytes.includes(reference))
  throw new Error("The original sample must include its reference");

const receipt = {
  issuer: "Wattle Creek Demo Bank",
  reference,
  fileSha256: createHash("sha256").update(bytes).digest("hex"),
};
const { publicKey, privateKey } = await webcrypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  false,
  ["sign", "verify"],
);
const issuerKey = Buffer.from(
  await webcrypto.subtle.exportKey("spki", publicKey),
).toString("base64");
const signature = await webcrypto.subtle.sign(
  { name: "ECDSA", hash: "SHA-256" },
  privateKey,
  receiptPayload(receipt),
);
receipt.signature = Buffer.from(signature).toString("base64");
await writeFile(
  new URL("evidence.mjs", publicAssets),
  [
    "// Public issuer key, detached issuance receipt and Dual Sandbox anchors for one fictional PDF.",
    `export const issuerKey = ${JSON.stringify(issuerKey)};`,
    `export const receipt = ${JSON.stringify(receipt, null, 2)};`,
    "export const sandboxAnchor = null;",
    "",
  ].join("\n"),
  { flag: "wx" },
);
process.stdout.write(
  JSON.stringify({
    fingerprint: await receiptFingerprint(issuerKey, receipt),
  }) + "\n",
);
