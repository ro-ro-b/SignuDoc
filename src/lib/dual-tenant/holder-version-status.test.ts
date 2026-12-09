import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readVersionStatus,
  versionStatusText,
} from "../../../public/verify/tenant/version-status.js";
import {
  QUOTE_TOTAL_REPLACEMENT_HEADING,
  quoteTotalReplacementTerms,
} from "../dual-contracts/quote-amendment-terms.ts";
import { replacesQuoteTotal } from "./holder-version-status.ts";

const parent = {
  business_ref: "SDT-HT0Q8Y9WQ87P",
  object_id: "6b016c3ab2fb1e5f80e79ac3",
  final_sha256:
    "d249934b6af21edf6d426fe5b7d396350c30ecfe7ee7748c92c0980506c713f8",
};
const successor = "SDT-PPHQSJK3MSMW";
const signedAmendment =
  "aac73cba55cd8560c0089836032cf23717bf41191ef8983ae14fd101103f33f1";
const clause =
  "Once signed, this amendment replaces the total in the original quote. All other terms continue.";
const example = [
  "Amendment · Wattle Studio quote QS-1048 ·",
  "Sandbox demo",
  "Predecessor agreement",
  "Wattle Studio quote QS-1048 · Sandbox demo",
  parent.business_ref,
  "Signed PDF SHA-256: " + parent.final_sha256,
  "Effective date",
  "2026-11-21",
  "Amendment terms",
  "QS-1048, Revision 2. Replace the total.",
  "Revised total: A$1,850",
  clause,
  "Signatures",
];

test("an effective signed quote amendment must explicitly replace the exact original's total", () => {
  const today = "2026-11-30";
  assert.equal(
    replacesQuoteTotal(example, parent, signedAmendment, today),
    true,
  );
  assert.equal(
    replacesQuoteTotal(example, parent, signedAmendment, "2026-11-20"),
    false,
  );
  const changed = (line: string, replacement: string) =>
    example.map((value) => (line === value ? replacement : value));
  assert.equal(
    replacesQuoteTotal(
      changed(clause, "An extra payment of A$600 applies."),
      parent,
      signedAmendment,
      today,
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      changed(parent.business_ref, successor),
      parent,
      signedAmendment,
      today,
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      changed("2026-11-21", "2026-02-30"),
      parent,
      signedAmendment,
      today,
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      changed("Revised total: A$1,850", "A$1,850"),
      parent,
      signedAmendment,
      today,
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      [...example.slice(0, 8), "End date", "2026-11-25", ...example.slice(8)],
      parent,
      signedAmendment,
      today,
    ),
    false,
  );
});

test("a different quote needs an exact generated replacement block", () => {
  const prior = {
    business_ref: "SDT-Z23456789012",
    final_sha256: "a".repeat(64),
  };
  const digest = "b".repeat(64);
  const generated = [
    "Amendment · Quote QS-7738",
    "Predecessor agreement",
    prior.business_ref,
    "Signed PDF SHA-256: " + prior.final_sha256,
    "Effective date",
    "2026-11-21",
    QUOTE_TOTAL_REPLACEMENT_HEADING,
    ...quoteTotalReplacementTerms("QS-7738", "A$1,850"),
    "Signatures",
  ];
  assert.equal(
    replacesQuoteTotal(generated, prior, digest, "2026-11-22"),
    true,
  );
  assert.equal(
    replacesQuoteTotal(
      [
        ...generated.slice(0, 3),
        "Signed PDF SHA-256:",
        prior.final_sha256,
        ...generated.slice(4),
      ],
      prior,
      digest,
      "2026-11-22",
    ),
    true,
  );
  assert.equal(
    replacesQuoteTotal(generated, prior, digest, "2026-11-20"),
    false,
  );
  assert.equal(
    replacesQuoteTotal(example, parent, digest, "2026-11-22"),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      [
        ...generated.slice(0, -1),
        "Subject to approval of the additional hours.",
        "Signatures",
      ],
      prior,
      digest,
      "2026-11-22",
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      [...generated.slice(0, 6), "Amendment terms", ...generated.slice(6)],
      prior,
      digest,
      "2026-11-22",
    ),
    false,
  );
  assert.equal(
    replacesQuoteTotal(
      generated.filter((line) => line !== "All other original terms continue."),
      prior,
      digest,
      "2026-11-22",
    ),
    false,
  );
});

test("the browser and agent status reader allow only an exact public successor link", async () => {
  const get = async (route: string, options: RequestInit) => {
    assert.equal(route, "/api/dual-tenant/verify/version-status");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(String(options.body)), {
      businessRef: parent.business_ref,
    });
    return { status: "quote_total_superseded", successor };
  };
  assert.deepEqual(await readVersionStatus({ record: parent, get }), {
    status: "quote_total_superseded",
    successor,
  });
  for (const status of [
    "current",
    "no_later_version_found",
    "version_status_unavailable",
  ]) {
    assert.deepEqual(
      await readVersionStatus({
        record: parent,
        get: async () => ({ status, successor }),
      }),
      {
        status: "version_status_unavailable",
      },
    );
  }
  assert.deepEqual(
    await readVersionStatus({
      record: parent,
      receiptSha256: "1".repeat(64),
      get: async (_route, options) => {
        assert.deepEqual(JSON.parse(String(options.body)), {
          objectId: parent.object_id,
          receiptSha256: "1".repeat(64),
        });
        return { status: "linked_amendment", successor, hidden: "secret" };
      },
    }),
    { status: "linked_amendment" },
  );
  let reads = 0;
  assert.deepEqual(
    await readVersionStatus({
      record: parent,
      receiptSha256: "1".repeat(64),
      independentReceipt: true,
      get: async () => {
        reads++;
      },
    }),
    { status: "version_status_unavailable" },
  );
  assert.equal(reads, 0);
});

test("a completed search with no later version reports exactly what the holder could see", async () => {
  const status = await readVersionStatus({
    record: parent,
    receiptSha256: "1".repeat(64),
    get: async () => ({ status: "no_later_version_found" }),
  });
  assert.deepEqual(status, { status: "no_later_version_found" });
  const copy = versionStatusText(status);
  assert.equal(copy.title, "No later signed version found");
  assert.match(copy.detail, /only signed versions of this agreement visible to you as the holder/);
  assert.equal(versionStatusText({ status: "version_status_unavailable" }).title, "Current terms unconfirmed");
});
