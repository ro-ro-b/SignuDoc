import assert from "node:assert/strict";
import { test } from "node:test";
import { readAttachedPdf, quoteAttachmentInput } from "./attachment.ts";

const file = {
  download_url: "https://files.oaiusercontent.com/file_demo?sig=synthetic",
  file_id: "file_demo",
};
const bytes = Buffer.from("%PDF-1.7 test bytes");
const reference = "PUR-00003";

test("uses only the ChatGPT file origin, never follows a redirect, and reads exact bounded bytes", async () => {
  let started = 0;
  const fetcher: typeof fetch = async (url, options) => {
    started += 1;
    assert.equal(String(url), file.download_url);
    assert.equal(options?.method, "GET");
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.headers, undefined);
    return new Response(Uint8Array.from(bytes), {
      headers: { "content-type": "application/pdf" },
    });
  };
  for (const download_url of [
    "https://files.oaiusercontent.com.example.org/x",
    "https://files.oaiusercontent.com@www.example.org/x",
    "https://user:pass@files.oaiusercontent.com/x",
    "http://files.oaiusercontent.com/x",
    "https://files.oaiusercontent.com:1234/x",
  ]) {
    await assert.rejects(
      readAttachedPdf({ reference, file: { ...file, download_url } }, fetcher),
      /Choose a PDF/,
    );
  }
  assert.equal(started, 0);
  assert.deepEqual(await readAttachedPdf({ reference, file }, fetcher), {
    bytes,
    filename: "Attached PDF",
  });
  assert.equal(started, 1);
  await assert.rejects(
    readAttachedPdf({ reference, file }, async () =>
      Response.redirect("https://www.example.org"),
    ),
    /could not be read/,
  );
  await assert.rejects(
    readAttachedPdf({ reference, file }, async () => new Response("text")),
    /could not be read/,
  );
  await assert.rejects(
    readAttachedPdf(
      { reference, file },
      async () => new Response(new Uint8Array(8 * 1024 * 1024 + 1)),
    ),
    /up to 8 MB/,
  );
});

test("chooses one of ChatGPT file params or the local PDF picker", async () => {
  const pdf = {
    filename: "candidate.pdf",
    contentBase64: bytes.toString("base64"),
  };
  const noFetch: typeof fetch = async () =>
    assert.fail("A locally picked PDF needs no remote request");
  assert.equal(quoteAttachmentInput.safeParse({ reference }).success, false);
  assert.equal(
    quoteAttachmentInput.safeParse({ reference, file, pdf }).success,
    false,
  );
  assert.deepEqual(
    await readAttachedPdf(
      quoteAttachmentInput.parse({ reference, pdf }),
      noFetch,
    ),
    { bytes, filename: pdf.filename },
  );
  await assert.rejects(
    readAttachedPdf(
      { reference, pdf: { ...pdf, contentBase64: ` ${pdf.contentBase64}` } },
      noFetch,
    ),
    /valid PDF/,
  );
  await assert.rejects(
    readAttachedPdf(
      {
        reference,
        pdf: {
          ...pdf,
          contentBase64: Buffer.alloc(1024 * 1024 + 1).toString("base64"),
        },
      },
      noFetch,
    ),
    /up to 1 MB/,
  );
  await assert.rejects(
    readAttachedPdf(
      {
        reference,
        pdf: {
          ...pdf,
          contentBase64: Buffer.from("not pdf").toString("base64"),
        },
      },
      noFetch,
    ),
    /attachment is not a PDF/,
  );
});
