import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { PDFDocument } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { checkSeal } from "../../../public/verify/dual/lib/seal-check.js";
import { checkSample, signSample } from "./sample.ts";

const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function pageText(bytes: Uint8Array): Promise<string> {
  const pdf = await getDocument({ data: bytes.slice(), useSystemFonts: true })
    .promise;
  try {
    assert.equal(pdf.numPages, 1);
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    return content.items.map((item: { str?: string }) => item.str).join(" ");
  } finally {
    await pdf.destroy();
  }
}

test("a signed quote and its edited copy both open and display their actual prices", async () => {
  const receipt = await signSample(png);
  const original = await pageText(receipt.original);
  const altered = await pageText(receipt.altered);
  for (const value of [
    "QS-1048",
    "Wattle Studio",
    "Banksia Goods",
    "Brand identity concepts",
    "Artwork handover",
    "A$300",
  ]) {
    assert.ok(original.includes(value));
    assert.ok(altered.includes(value));
  }
  assert.match(original, /A\$950\b/);
  assert.match(original, /A\$1,250\b/);
  assert.doesNotMatch(original, /A\$1,850/);
  assert.match(altered, /A\$1,550\b/);
  assert.match(altered, /A\$1,850\b/);
  assert.doesNotMatch(altered, /A\$1,250/);
  const pdf = await PDFDocument.load(receipt.original);
  assert.equal(
    pdf.getForm().getSignature("Signature1").getName(),
    "Signature1",
  );
});

test("the check requires the full file hash and the embedded signature under this quote's certificate", async () => {
  const receipt = await signSample(png);
  assert.equal(
    receipt.fingerprint,
    createHash("sha256").update(receipt.original).digest("hex"),
  );
  assert.deepEqual(await checkSample(receipt.original, receipt), {
    verified: true,
  });
  assert.deepEqual(await checkSample(receipt.altered, receipt), {
    verified: false,
  });

  // The PDF is structurally intact. Even a receipt containing the changed
  // file's digest cannot make its original CMS signature verify over the edit.
  const alteredSeal = await checkSeal({
    bytes: receipt.altered,
    pinSha256: receipt.certificateSha256,
  });
  assert.equal(alteredSeal.reason, "CHANGED_OR_INVALID");
  const alteredHash = createHash("sha256")
    .update(receipt.altered)
    .digest("hex");
  assert.deepEqual(
    await checkSample(receipt.altered, {
      ...receipt,
      fingerprint: alteredHash,
    }),
    { verified: false },
  );

  // Modifying the case of the CMS hex leaves the decoded signature intact;
  // exact-file matching must still fail for this otherwise valid PDF seal.
  const text = Buffer.from(receipt.original).toString("latin1");
  const cms = /\/Contents <([a-f0-9]+)>/.exec(text);
  assert.ok(cms);
  const firstLetter = cms[1].search(/[a-f]/);
  assert.ok(firstLetter >= 0);
  const recased = receipt.original.slice();
  const at = cms.index + "/Contents <".length + firstLetter;
  recased[at] -= 32;
  const recasedSeal = await checkSeal({
    bytes: recased,
    pinSha256: receipt.certificateSha256,
  });
  assert.equal(recasedSeal.verdict, "SEAL_VALID_PINNED");
  assert.deepEqual(await checkSample(recased, receipt), { verified: false });

  const other = await signSample(png);
  assert.notEqual(receipt.certificateSha256, other.certificateSha256);
  assert.deepEqual(
    await checkSample(receipt.original, {
      ...receipt,
      certificateSha256: other.certificateSha256,
    }),
    { verified: false },
  );
  assert.deepEqual(
    await checkSample(receipt.original.subarray(0, 100), receipt),
    { verified: false },
  );
});

test("only a local signature PNG is accepted", async () => {
  await assert.rejects(
    signSample("https://example.invalid/image.png"),
    /PNG signature/,
  );
});
