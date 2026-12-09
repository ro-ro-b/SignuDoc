import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readLabelledPdfQuote } from "../../src/lib/dual-contracts/quote-version.ts";
import { VERDICT } from "../../public/verify/dual/lib/seal-check.js";
import {
  checkAgainstDual,
  checkTenantFileSeal,
  DUAL_SANDBOX_ORIGIN,
} from "../../public/verify/tenant/record-check.js";

// PDF bytes stay on the reviewing agent's machine. The only outbound requests
// are for the supplied installation's public references and Dual public data.
async function readJson(url) {
  const response = await fetch(url, {
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  return { status: response.status, json: await response.json() };
}
const [site, quoteId, originalRef, originalPath, revisionRef, revisionPath] =
  process.argv.slice(2);
async function check(ref, path, revised) {
  if (!/^SDT-[0-9A-Z]{12}$/.test(ref))
    throw Error("A valid agreement reference is required.");
  const bytes = await readFile(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const { status, json: record } = await readJson(
    new URL("/api/dual-tenant/verify/" + ref, site),
  );
  if (status !== 200 || record.business_ref !== ref)
    throw Error("Agreement record unavailable.");
  const seal = await checkTenantFileSeal(
    record,
    bytes,
    "installation's published pin",
  );
  if (
    seal.verdict !== VERDICT.VALID_PINNED ||
    !seal.pin?.matches ||
    !seal.coverage?.covers_whole_file
  )
    throw Error("The selected PDF failed its seal check: " + ref);
  const dual = await checkAgainstDual({
    record,
    fileSha256: sha256,
    sealHolds: true,
    getJson: (href) => {
      const url = new URL(href);
      if (
        url.origin !== DUAL_SANDBOX_ORIGIN ||
        !url.pathname.startsWith("/public/")
      )
        throw Error("Unexpected record origin.");
      return readJson(url);
    },
  });
  if (dual.outcome !== "pass")
    throw Error("The exact Dual history did not verify: " + ref);
  const label = await readLabelledPdfQuote(bytes, quoteId, revised);
  const amount = /^(?:A\$|AU\$|AUD\s+)\s*([0-9,]+)(?:\.(\d{2}))?$/.exec(
    label ?? "",
  );
  if (!amount)
    throw Error(
      "The signed file does not contain an unambiguous labelled AUD total for " +
        quoteId,
    );
  const totalMinor = Number(
    amount[1].replaceAll(",", "") + (amount[2] ?? "00"),
  );
  if (!Number.isSafeInteger(totalMinor))
    throw Error("Quote total out of range.");
  return {
    ref,
    sha256,
    totalMinor,
    predecessor: record.stages[0].snapshot.predecessor,
    objectId: record.object_id,
    completionId: record.stages.at(-1).action_id,
  };
}
try {
  if (
    !revisionPath ||
    new URL(site).protocol !== "https:" ||
    !/^(?:QS|QT|QTE|QUOTE)-\d+$/.test(quoteId)
  )
    throw Error(
      "Usage: node scripts/agent-workflows/quote-evidence.mjs HTTPS_SITE QUOTE_ID ORIGINAL_REF ORIGINAL.pdf REVISION_REF REVISION.pdf",
    );
  const [original, revision] = await Promise.all([
    check(originalRef, originalPath, false),
    check(revisionRef, revisionPath, true),
  ]);
  if (
    revision.predecessor !==
    [
      "amendment",
      original.ref,
      original.objectId,
      original.completionId,
      original.sha256,
    ].join(":")
  )
    throw Error(
      "The signed revision does not name this exact signed original.",
    );
  console.log(
    JSON.stringify(
      {
        quoteId,
        originalRef,
        originalSha256: original.sha256,
        originalMinor: original.totalMinor,
        revisionRef,
        revisionSha256: revision.sha256,
        revisionMinor: revision.totalMinor,
        changeMinor: revision.totalMinor - original.totalMinor,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error("Quote comparison incomplete:", error.message);
  process.exitCode = 1;
}
