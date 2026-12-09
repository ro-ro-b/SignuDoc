import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import {
  fairfaxBinding,
  FairfaxReadbackError,
  maxQaPdfBytes,
  verifyFairfaxPdf,
} from "../src/lib/notarization/fairfax.ts";

async function readFileUnderLimit(path: string, limit: number) {
  const file = await open(path, "r");
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > limit) throw new Error();
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      const bytes = Buffer.from(chunk);
      length += bytes.length;
      if (length > limit) throw new Error();
      chunks.push(bytes);
    }
    return Buffer.concat(chunks, length);
  } finally {
    await file.close();
  }
}

async function main() {
  const [phase, bindingPath, pdfPath, ...extra] = process.argv.slice(2);
  if (
    (phase !== "draft" && phase !== "completed") ||
    !bindingPath ||
    !pdfPath ||
    extra.length
  )
    throw new FairfaxReadbackError(
      "Usage: npm run proof:fairfax:readback -- <draft|completed> <private-binding.json> <independently obtained PDF>",
    );
  const binding = fairfaxBinding.safeParse(
    JSON.parse(
      (await readFileUnderLimit(bindingPath, 16 * 1024)).toString("utf8"),
    ),
  );
  if (!binding.success)
    throw new FairfaxReadbackError(
      "The private Fairfax binding is incomplete or invalid.",
    );
  const pdf = await readFileUnderLimit(pdfPath, maxQaPdfBytes);
  const key = process.env.SIGNUDOC_FAIRFAX_READ_KEY;
  if (!key)
    throw new FairfaxReadbackError("A Fairfax read credential is required.");
  const result = await verifyFairfaxPdf({
    binding: binding.data,
    phase,
    expectedPdfSha256: createHash("sha256").update(pdf).digest("hex"),
    key,
  });
  process.stdout.write(JSON.stringify(result) + "\n");
}
main().catch((error) => {
  process.stderr.write(
    (error instanceof FairfaxReadbackError
      ? error.message
      : "Private binding or PDF could not be read.") + "\n",
  );
  process.exitCode = 1;
});
