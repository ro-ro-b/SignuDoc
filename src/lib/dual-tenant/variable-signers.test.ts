import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  buildSignerEvidenceAt,
  type AgreementFacts,
  type ChainedAuditEvent,
} from "../dual-human/agreement.ts";
import { DualHumanError } from "../dual-human/protocol.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import {
  CONSENT_STATEMENT,
  ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
} from "../electronic-records-disclosure.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { tenantV2ManifestBytes } from "./agreement.ts";
import { deriveInvitationToken, deriveTenantKey } from "./crypto.ts";
import {
  GUEST_FIELD_PLACEMENT,
  guestSignaturePlacement,
  guestsFromForm,
  validateV2Guests,
} from "./draft.ts";
import {
  historyLimitFor,
  templateDefinition,
  templateDigest,
  templateProblems,
} from "./ledger.ts";
import {
  draftRecordVersionOf,
  frozenRoutingOf,
  newBusinessRef,
  positionOfStage,
  signedStageOf,
  templateNameFor,
  TENANT_SNAPSHOT_KEYS,
  TENANT_V2_SNAPSHOT_KEYS,
  TENANT_V2_SNAPSHOT_SCHEMA,
  TenantError,
  tenantRecordOf,
  tenantV2Stages,
  type TenantV2Snapshot,
} from "./protocol.ts";
import {
  buildTenantSnapshot,
  buildTenantV2Snapshot,
  documentBytes,
  isJournalStage,
  orderedStageSnapshot,
  previousStageIn,
  tenantCustomDifferences,
  tenantDataHash,
  tenantV2SnapshotProblems,
  v2CarriesForward,
} from "./snapshot.ts";

// Agreements of 1 to 10 guests (owner-update-v2) without a database or a
// network: the snapshot convention, the discriminator every write and
// release checks first, the template, the composer's guests, where their
// Signature fields go, the invitation link's token, and a parallel
// agreement's routing and evidence. Run with `npm test`.

const hex = (character: string) => character.repeat(64);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ORG = "a".repeat(24);
const OWNER = `0x${"b".repeat(40)}`;
const TEMPLATE = "d".repeat(24);

const refused = (code: string) => (error: unknown) =>
  error instanceof TenantError && error.code === code;

/** Every snapshot of one agreement of `signerCount` guests, in order. */
function chain(signerCount: number) {
  const statics = {
    businessRef: newBusinessRef(),
    manifestSha256: hex("2"),
    organizationId: ORG,
    signerCount,
    sourceSha256: hex("1"),
  };
  const evidence = (position: number) => sha256(`evidence ${String(position)}`);
  const snapshots: TenantV2Snapshot[] = [
    buildTenantV2Snapshot(statics, "issued", {}),
  ];

  for (let position = 1; position <= signerCount; position += 1) {
    snapshots.push(
      buildTenantV2Snapshot(statics, signedStageOf(position), {
        evidence: evidence(position),
        previous: position > 1 ? evidence(position - 1) : undefined,
      }),
    );
  }

  snapshots.push(
    buildTenantV2Snapshot(statics, "completed", {
      evidence: evidence(signerCount),
      final: hex("f"),
      previous: signerCount > 1 ? evidence(signerCount - 1) : undefined,
    }),
  );

  return { evidence, snapshots, statics };
}

test("owner-update-v2 snapshots: exactly eleven string keys, counts in canonical decimal, each stage linked to the one before", () => {
  for (const count of [1, 2, 3, 10]) {
    const { evidence, snapshots, statics } = chain(count);
    const stages = tenantV2Stages(count);

    assert.equal(snapshots.length, count + 2);
    assert.deepEqual(stages, [
      "issued",
      ...Array.from({ length: count }, (_, index) => `signed_${String(index + 1)}`),
      "completed",
    ]);

    snapshots.forEach((snapshot, index) => {
      assert.deepEqual(Object.keys(snapshot), [...TENANT_V2_SNAPSHOT_KEYS]);
      assert.ok(Object.values(snapshot).every((value) => typeof value === "string"));
      assert.equal(snapshot.schema, TENANT_V2_SNAPSHOT_SCHEMA);
      assert.equal(snapshot.stage, stages[index]);
      assert.equal(snapshot.signer_count, String(count));
      assert.equal(snapshot.signed_count, String(Math.min(index, count)));
      assert.equal(snapshot.source_sha256, hex("1"));
      assert.equal(snapshot.manifest_sha256, hex("2"));
      assert.deepEqual(tenantV2SnapshotProblems(snapshot, stages[index]!, statics), []);

      if (index > 0) {
        assert.ok(v2CarriesForward(snapshots[index - 1]!, snapshot), stages[index]);
      }
    });

    const issued = snapshots[0]!;
    const first = snapshots[1]!;
    const completed = snapshots.at(-1)!;

    assert.deepEqual(
      [issued.evidence_sha256, issued.previous_evidence_sha256, issued.final_sha256],
      ["", "", ""],
    );
    assert.deepEqual(
      [first.evidence_sha256, first.previous_evidence_sha256, first.final_sha256],
      [evidence(1), "", ""],
    );
    assert.deepEqual(
      [
        completed.evidence_sha256,
        completed.previous_evidence_sha256,
        completed.final_sha256,
      ],
      [evidence(count), count > 1 ? evidence(count - 1) : "", hex("f")],
    );

    // The completion repeats the last guest's evidence and its link.
    const last = snapshots.at(-2)!;

    assert.equal(completed.evidence_sha256, last.evidence_sha256);
    assert.equal(
      completed.previous_evidence_sha256,
      last.previous_evidence_sha256,
    );
  }

  const { snapshots, statics } = chain(3);
  const [, signed1, signed2] = snapshots as [
    TenantV2Snapshot,
    TenantV2Snapshot,
    TenantV2Snapshot,
  ];
  const problemsOf = (value: unknown, stage = "signed_2") =>
    tenantV2SnapshotProblems(value, stage, statics).join("; ");
  const missing: Record<string, string> = { ...signed2 };

  delete missing.final_sha256;

  assert.match(problemsOf({ ...signed2, signer_count: "03" }), /signer_count/);
  assert.match(problemsOf({ ...signed2, signer_count: "4" }), /signer_count/);
  assert.match(problemsOf({ ...signed2, signed_count: "3" }), /signed_count/);
  assert.match(problemsOf({ ...signed2, previous_evidence_sha256: "" }), /previous_evidence_sha256/);
  assert.match(problemsOf({ ...signed2, final_sha256: hex("f") }), /final_sha256 must be empty/);
  assert.match(problemsOf({ ...signed2, evidence_sha256: hex("A") }), /evidence_sha256/);
  assert.match(problemsOf({ ...signed2, extra: "" }), /unexpected "extra"/);
  assert.match(problemsOf(missing), /final_sha256/);
  assert.match(problemsOf({ ...signed2, signer_count: 3 }), /signer_count/);
  assert.match(problemsOf({ ...signed2, organization_id: "e".repeat(24) }), /organization_id/);
  assert.match(problemsOf(signed2, "signed_4"), /not a stage/);
  assert.match(problemsOf(signed2, "second_signed"), /not a stage/);

  // Built only as its stage requires, for a count this app records.
  assert.throws(() => buildTenantV2Snapshot(statics, "signed_4", { evidence: hex("3") }));
  assert.throws(() => buildTenantV2Snapshot(statics, "signed_2", { evidence: hex("3") }));
  assert.throws(() => buildTenantV2Snapshot({ ...statics, signerCount: 11 }, "issued", {}));
  assert.throws(() => buildTenantV2Snapshot({ ...statics, signerCount: 0 }, "issued", {}));

  // A broken link, or anything static changed, is not the stage after.
  assert.ok(!v2CarriesForward(signed1, { ...signed2, previous_evidence_sha256: hex("9") }));
  assert.ok(!v2CarriesForward(signed1, { ...signed2, manifest_sha256: hex("9") }));
  assert.ok(!v2CarriesForward(signed1, { ...signed2, signer_count: "4" }));

  // The object is compared with all eleven, and nothing else.
  assert.deepEqual(tenantCustomDifferences({ ...signed2 }, signed2), []);
  assert.deepEqual(tenantCustomDifferences({ ...signed2, first_sha256: "" }, signed2), [
    'unexpected "first_sha256"',
  ]);
  assert.deepEqual(tenantCustomDifferences({ ...signed2, signed_count: "1" }, signed2), [
    '"signed_count" differs',
  ]);

  // Stored in jsonb, read back in each convention's own key order.
  const reversed = Object.fromEntries(Object.entries(signed2).reverse());
  const v1 = buildTenantSnapshot({ businessRef: statics.businessRef, organizationId: ORG }, "issued", {
    manifest_sha256: hex("2"),
    source_sha256: hex("1"),
  });

  assert.deepEqual(Object.keys(orderedStageSnapshot(reversed)), [...TENANT_V2_SNAPSHOT_KEYS]);
  assert.deepEqual(orderedStageSnapshot(reversed), signed2);
  assert.deepEqual(Object.keys(orderedStageSnapshot(v1)), [...TENANT_SNAPSHOT_KEYS]);

  // The digest Dual commits to: compact, key-sorted {"custom": snapshot}.
  assert.equal(
    tenantDataHash(signed2),
    `0x${sha256(canonicalJson({ custom: signed2 }))}`,
  );
  assert.equal(tenantDataHash(reversed), tenantDataHash(signed2));
});

test("an agreement's policy, number of guests and draft record version must agree; anything else is refused before anything is done", () => {
  const v2 = { policy: "owner-update-v2", recordVersion: 2, signerCount: 3 };

  assert.deepEqual(tenantRecordOf(v2), {
    policy: "owner-update-v2",
    routing: "ordered",
    signerCount: 3,
    stages: ["issued", "signed_1", "signed_2", "signed_3", "completed"],
    version: 2,
  });
  assert.equal(
    tenantRecordOf({ policy: "owner-update-v1", recordVersion: 1, signerCount: null }).version,
    1,
  );
  assert.deepEqual(
    tenantRecordOf({ policy: "legacy", recordVersion: 1, signerCount: null }).stages,
    ["issued", "first_signed", "second_signed", "completed"],
  );
  // A row read before its envelope's record version was known.
  assert.equal(tenantRecordOf({ policy: "legacy", signerCount: null }).version, 1);

  for (const bad of [
    { ...v2, signerCount: null },
    { ...v2, signerCount: 0 },
    { ...v2, signerCount: 11 },
    { ...v2, signerCount: 2.5 },
    { ...v2, recordVersion: 1 },
    { ...v2, recordVersion: 3 },
    { policy: "owner-update-v1", recordVersion: 2, signerCount: null },
    { policy: "owner-update-v1", recordVersion: 1, signerCount: 2 },
    { policy: "legacy", recordVersion: 1, signerCount: 3 },
    { policy: "owner-update-v9", recordVersion: 1, signerCount: null },
    { policy: "OWNER-UPDATE-V2", recordVersion: 2, signerCount: 3 },
    { policy: "", recordVersion: 1, signerCount: null },
  ]) {
    assert.throws(() => tenantRecordOf(bad), refused("mismatch"), JSON.stringify(bad));
  }

  assert.equal(draftRecordVersionOf(1), 1);
  assert.equal(draftRecordVersionOf(2), 2);
  assert.equal(draftRecordVersionOf("2"), 2);

  for (const bad of [0, 3, null, undefined, "v2", 1.5]) {
    assert.throws(() => draftRecordVersionOf(bad), refused("mismatch"), String(bad));
  }

  // Stage names are bounded to ten guests.
  assert.equal(signedStageOf(1), "signed_1");
  assert.equal(signedStageOf(10), "signed_10");
  assert.throws(() => signedStageOf(0), refused("mismatch"));
  assert.throws(() => signedStageOf(11), refused("mismatch"));
  assert.equal(positionOfStage("signed_7"), 7);
  assert.equal(positionOfStage("first_signed"), null);
  assert.equal(positionOfStage("signed_11"), null);
  assert.ok(isJournalStage("signed_10"));
  assert.ok(isJournalStage("first_signed"));
  assert.ok(!isJournalStage("signed_11"));
  assert.ok(!isJournalStage("authority"));

  const stages = tenantV2Stages(3);

  assert.equal(previousStageIn(stages, "issued"), null);
  assert.equal(previousStageIn(stages, "signed_1"), "issued");
  assert.equal(previousStageIn(stages, "signed_3"), "signed_2");
  assert.equal(previousStageIn(stages, "completed"), "signed_3");
  // Another convention's stage is no stage of this agreement.
  assert.equal(previousStageIn(stages, "second_signed"), null);
  assert.equal(previousStageIn(stages, "signed_4"), null);
  assert.throws(() => tenantV2Stages(0), refused("mismatch"));
  assert.throws(() => tenantV2Stages(11), refused("mismatch"));

  // One more history row than the agreement ever writes, inside Dual's limit.
  assert.equal(historyLimitFor(tenantV2Stages(10).length), 13);
});

test("an owner-update-v2 template is the owner rule over the eleven-key snapshot, and its digest names its policy", () => {
  const ref = newBusinessRef();
  const name = templateNameFor(ref);
  const v2 = templateDefinition({
    businessRef: ref,
    policy: "owner-update-v2",
    recordVersion: 2,
    signerCount: 3,
    templateName: name,
  });
  const v1 = templateDefinition({
    businessRef: ref,
    policy: "owner-update-v1",
    templateName: name,
  });
  const object = v2.object as {
    custom: Record<string, string>;
    metadata: Record<string, string>;
  };

  assert.deepEqual(v2.actions, v1.actions);
  assert.deepEqual(v2.factory, { max_supply: 1 });
  assert.deepEqual((v2.public_access as { custom: string[] }).custom, [
    ...TENANT_V2_SNAPSHOT_KEYS,
  ]);
  assert.deepEqual(
    object.custom,
    Object.fromEntries(TENANT_V2_SNAPSHOT_KEYS.map((key) => [key, ""])),
  );
  assert.deepEqual(object.metadata, (v1.object as { metadata: unknown }).metadata);
  assert.throws(
    () =>
      templateDefinition({
        businessRef: ref,
        policy: "owner-update-v2",
        signerCount: null,
        templateName: name,
      }),
    refused("mismatch"),
  );

  const mint = { access: { type: "private" }, name: "mint" };
  // As Dual answers for a template just made under the owner rule.
  const fresh = {
    actions: [
      { access: null, name: "update" },
      { access: "private", name: "mint" },
    ],
    custom: object.custom,
    id: TEMPLATE,
    maxSupply: 1,
    metadata: object.metadata,
    mintedCount: 0,
    name,
    owner: OWNER,
    publicCustom: [...TENANT_V2_SNAPSHOT_KEYS],
    rawActions: [{ name: "update" }, mint] as unknown[],
  };
  const expected = {
    businessRef: ref,
    id: TEMPLATE,
    name,
    owner: OWNER,
    policy: "owner-update-v2" as const,
  };

  assert.deepEqual(templateProblems(fresh, expected, { publicView: false }), []);
  assert.deepEqual(
    templateProblems(
      { ...fresh, custom: null, metadata: null, owner: null, publicCustom: null },
      expected,
      { publicView: true },
    ),
    [],
  );
  // The two-guest snapshot's keys are not this template's.
  assert.match(
    templateProblems({ ...fresh, publicCustom: [...TENANT_SNAPSHOT_KEYS] }, expected, {
      publicView: false,
    }).join(";"),
    /publish exactly/,
  );
  assert.match(
    templateProblems(
      {
        ...fresh,
        custom: Object.fromEntries(TENANT_SNAPSHOT_KEYS.map((key) => [key, ""])),
      },
      expected,
      { publicView: false },
    ).join(";"),
    /starting custom/,
  );
  // Nor is anything but the owner rule.
  assert.match(
    templateProblems(
      { ...fresh, rawActions: [mint, { access: { type: "private" }, name: "update" }] },
      expected,
      { publicView: true },
    ).join(";"),
    /owner rule/,
  );

  const digest = templateDigest(fresh, "owner-update-v2");

  assert.notEqual(digest, templateDigest(fresh, "owner-update-v1"));
  assert.equal(
    digest,
    sha256(
      canonicalJson({
        actions: [mint, { name: "update" }],
        custom: object.custom,
        id: TEMPLATE,
        max_supply: 1,
        metadata: object.metadata,
        name,
        owner: OWNER,
        policy: "owner-update-v2",
        public_custom: [...TENANT_V2_SNAPSHOT_KEYS].sort(),
      }),
    ),
  );
});

function form(entries: Array<[string, Blob | string]>): FormData {
  const data = new FormData();

  for (const [name, value] of entries) {
    data.append(name, value);
  }

  return data;
}

const named = (count: number): Array<[string, string]> =>
  Array.from({ length: count }, (_, index): Array<[string, string]> => [
    ["guestName", `Guest ${String(index + 1)}`],
    ["guestEmail", `guest${String(index + 1)}@example.test`],
  ]).flat();

test("the composer names 1 to 10 guests one by one (record version 2); the older two-guest form also uses version 2; the two are never mixed", () => {
  const v1 = guestsFromForm(
    form([
      ["firstName", "Fern"],
      ["firstEmail", "fern@example.test"],
      ["secondName", "Sol"],
      ["secondEmail", "sol@example.test"],
    ]),
  );

  assert.equal(v1.recordVersion, 2);
  assert.deepEqual(v1.guests, [
    { email: "fern@example.test", name: "Fern" },
    { email: "sol@example.test", name: "Sol" },
  ]);
  // Neither: the two-guest form, as before (whose own checks refuse it).
  assert.equal(guestsFromForm(form([["title", "x"]])).recordVersion, 2);

  const three = guestsFromForm(form(named(3)));

  assert.equal(three.recordVersion, 2);
  assert.deepEqual(
    three.guests.map((guest) => [guest.name, guest.email]),
    [
      ["Guest 1", "guest1@example.test"],
      ["Guest 2", "guest2@example.test"],
      ["Guest 3", "guest3@example.test"],
    ],
  );
  // Two named one by one are a record version 2 draft too.
  assert.equal(guestsFromForm(form(named(2))).recordVersion, 2);
  assert.equal(guestsFromForm(form(named(10))).guests.length, 10);

  const invalid = (error: unknown) =>
    error instanceof TenantError &&
    error.code === "invalid_request" &&
    error.status === 400;

  // Mixed with the two-guest form's fields.
  assert.throws(() => guestsFromForm(form([...named(2), ["secondName", "Sol"]])), invalid);
  assert.throws(() => guestsFromForm(form([...named(1), ["firstEmail", "x@example.test"]])), invalid);
  // Not paired one to one.
  assert.throws(() => guestsFromForm(form([...named(2), ["guestName", "Extra"]])), invalid);
  assert.throws(() => guestsFromForm(form([["guestEmail", "a@example.test"]])), invalid);
  // More than ten.
  assert.throws(() => guestsFromForm(form(named(11))), invalid);

  // A file is no name.
  const withFile = guestsFromForm(
    form([
      ["guestName", new Blob(["Ada"])],
      ["guestEmail", "ada@example.test"],
    ]),
  );

  assert.equal(withFile.guests[0]!.name, undefined);
  assert.throws(() => validateV2Guests(withFile.guests), invalid);
});

test("record version 2 guests: 1 to 10, each named, each address valid and different whatever its case or spacing", () => {
  const guest = (position: number) => ({
    email: `guest${String(position)}@example.test`,
    name: `Guest ${String(position)}`,
  });
  const invalid = (error: unknown) =>
    error instanceof TenantError && error.code === "invalid_request";

  assert.deepEqual(validateV2Guests([guest(1)]), [guest(1)]);
  assert.equal(
    validateV2Guests(Array.from({ length: 10 }, (_, index) => guest(index + 1))).length,
    10,
  );

  for (const bad of [
    [],
    Array.from({ length: 11 }, (_, index) => guest(index + 1)),
    [guest(1), { ...guest(2), email: "  GUEST1@EXAMPLE.TEST " }],
    [guest(1), { email: "not-an-address", name: "Ben" }],
    [guest(1), { email: "ben@example.test", name: "   " }],
    [guest(1), { email: undefined, name: "Ben" }],
  ]) {
    assert.throws(() => validateV2Guests(bad), invalid, JSON.stringify(bad));
  }

  assert.throws(
    () => validateV2Guests([guest(1), guest(2), { email: "x", name: "Cy" }]),
    /guest 3/,
  );
});

test("each record version 2 guest's Signature field has a fixed place: one or two as before, ten in a grid inside any page", () => {
  assert.deepEqual(guestSignaturePlacement(0, 1), { ...GUEST_FIELD_PLACEMENT[0] });
  assert.deepEqual(guestSignaturePlacement(0, 2), { ...GUEST_FIELD_PLACEMENT[0] });
  assert.deepEqual(guestSignaturePlacement(1, 2), { ...GUEST_FIELD_PLACEMENT[1] });

  for (const count of [3, 4, 7, 10]) {
    const boxes = Array.from({ length: count }, (_, index) =>
      guestSignaturePlacement(index, count),
    );

    assert.deepEqual(
      boxes,
      Array.from({ length: count }, (_, index) => guestSignaturePlacement(index, count)),
      "the same every time",
    );

    for (const [index, box] of boxes.entries()) {
      assert.ok(
        box.x >= 0 && box.y >= 0 && box.x + box.width <= 1 && box.y + box.height <= 1,
        `guest ${String(index + 1)} of ${String(count)} is on the page`,
      );
      assert.ok(box.width > 0.3 && box.height > 0.05, "big enough to sign in");

      for (const other of boxes.slice(index + 1)) {
        assert.ok(
          box.x + box.width <= other.x ||
            other.x + other.width <= box.x ||
            box.y + box.height <= other.y ||
            other.y + other.height <= box.y,
          "no two overlap",
        );
      }
    }

    // In signing order: left to right, then top to bottom.
    for (let index = 1; index < count; index += 1) {
      const before = boxes[index - 1]!;
      const after = boxes[index]!;

      assert.ok(after.y > before.y || (after.y === before.y && after.x > before.x));
    }

    // The last row is where the two-guest fields are.
    assert.equal(
      Math.max(...boxes.map((box) => box.y)),
      GUEST_FIELD_PLACEMENT[0].y,
    );
  }

  assert.throws(() => guestSignaturePlacement(10, 10), refused("invalid_request"));
  assert.throws(() => guestSignaturePlacement(0, 11), refused("invalid_request"));
  assert.throws(() => guestSignaturePlacement(0, 0), refused("invalid_request"));
  assert.throws(() => guestSignaturePlacement(-1, 3), refused("invalid_request"));
});

test("an invitation link's token is derived again, the same each time, and only with the workspace secret", () => {
  const key = deriveTenantKey(deriveWorkspaceKey("dedicated:variable-signers-0123456789").key);
  const binding = {
    envelopeId: "00000000-0000-4000-8000-000000000001",
    nonce: "a".repeat(64),
    position: 2,
    signerId: "00000000-0000-4000-8000-0000000000aa",
  };
  const token = deriveInvitationToken(key, binding);

  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(deriveInvitationToken(key, binding), token);

  for (const changed of [
    { ...binding, position: 3 },
    { ...binding, nonce: "b".repeat(64) },
    { ...binding, signerId: "00000000-0000-4000-8000-0000000000bb" },
    { ...binding, envelopeId: "00000000-0000-4000-8000-000000000002" },
  ]) {
    assert.notEqual(deriveInvitationToken(key, changed), token);
  }

  const rotated = deriveTenantKey(
    deriveWorkspaceKey("dedicated:another-secret-0123456789").key,
  );

  assert.notEqual(deriveInvitationToken(rotated, binding), token);
});

/** Two guests' facts, as an agreement holds them; `signedAt` per guest, or null. */
function twoGuestFacts(signedAt: [number | null, number | null]): AgreementFacts {
  const ids = ["guest-1", "guest-2"] as const;

  return {
    copyRecipients: 0,
    envelope: {
      completedAt: null,
      id: "00000000-0000-4000-8000-000000000001",
      pageCount: 1,
      part11: false,
      sentAt: 100,
      signatureLevel: "simple",
      signedPdfKey: null,
      signedPdfSha256: null,
      sourcePdfFilename: "agreement.pdf",
      sourcePdfHash: hex("1"),
      sourcePdfKey: "users/workspace/agreement.pdf",
      sourcePdfSizeBytes: 1000,
      status: "sent",
      title: "Fictional supply agreement",
      userId: "workspace:test",
    },
    fields: ids.map((signerId, index) => ({
      checked: null,
      groupId: null,
      height: 0.07,
      id: `field-${String(index + 1)}`,
      imageKey: null,
      inputMethod: signedAt[index] === null ? null : "typed",
      label: "Signs here",
      options: null,
      page: 1,
      required: true,
      signerId,
      submittedAt: signedAt[index],
      type: "signature",
      value: signedAt[index] === null ? null : `Guest ${String(index + 1)}`,
      width: 0.38,
      x: index === 0 ? 0.08 : 0.54,
      y: 0.84,
    })),
    pages: [{ heightPt: 792, pageNumber: 1, widthPt: 612 }],
    signers: ids.map((id, index) => ({
      consentedAt: 0,
      email: `guest${String(index + 1)}@example.test`,
      hasAccessCode: false,
      id,
      name: `Guest ${String(index + 1)}`,
      requireEmailCode: true,
      signOrder: index + 1,
      signedAt: signedAt[index],
      status: signedAt[index] === null ? "notified" : "signed",
    })),
  };
}

test("a parallel agreement's routing is frozen in its manifest only: every ordered manifest builds exactly as before, and a routing that drifts from the draft's is refused", () => {
  const facts = twoGuestFacts([null, null]);
  const input = {
    businessRef: newBusinessRef(),
    organizationId: ORG,
    salt: hex("5"),
  };
  const before = tenantV2ManifestBytes(facts, input);
  const ordered = tenantV2ManifestBytes(facts, { ...input, routing: "ordered" });
  const parallel = tenantV2ManifestBytes(facts, { ...input, routing: "parallel" });

  // Ordered names no routing: byte for byte the manifest of every agreement
  // recorded before.
  assert.ok(ordered.equals(before));
  assert.ok(!Object.hasOwn(JSON.parse(ordered.toString("utf8")) as object, "routing"));

  // Parallel adds exactly one key; everything else is the same document.
  const named = JSON.parse(parallel.toString("utf8")) as Record<string, unknown>;

  assert.equal(named.routing, "parallel");
  delete named.routing;
  assert.ok(documentBytes(named).equals(before));

  assert.equal(frozenRoutingOf(before), "ordered");
  assert.equal(frozenRoutingOf(parallel), "parallel");
  assert.equal(frozenRoutingOf(Buffer.from('{"routing":"sequential"}')), null);
  assert.equal(frozenRoutingOf(Buffer.from('{"routing":null}')), null);
  assert.equal(frozenRoutingOf(Buffer.from("not a manifest")), null);

  const v2 = { policy: "owner-update-v2", recordVersion: 2, signerCount: 2 };

  assert.equal(
    tenantRecordOf({ ...v2, draftRouting: "parallel", manifest: parallel }).routing,
    "parallel",
  );
  assert.equal(
    tenantRecordOf({ ...v2, draftRouting: "ordered", manifest: before }).routing,
    "ordered",
  );
  // A row read before the draft's routing was known: the manifest decides.
  assert.equal(tenantRecordOf({ ...v2, manifest: parallel }).routing, "parallel");

  const drifted: Array<Parameters<typeof tenantRecordOf>[0]> = [
    { ...v2, draftRouting: "ordered", manifest: parallel },
    { ...v2, draftRouting: "parallel", manifest: before },
    { ...v2, draftRouting: "sequential", manifest: before },
    { ...v2, draftRouting: null, manifest: before },
    { ...v2, manifest: Buffer.from('{"routing":"sequential"}') },
    {
      draftRouting: "parallel",
      manifest: parallel,
      policy: "owner-update-v1",
      recordVersion: 1,
      signerCount: null,
    },
  ];

  for (const [index, bad] of drifted.entries()) {
    assert.throws(() => tenantRecordOf(bad), refused("mismatch"), `case ${String(index)}`);
  }
});

test("a parallel guest's turn begins when the agreement is sent, so they may verify before a guest earlier in role order signs; an ordered guest's still begins with the signature before theirs", () => {
  // Guest 2 confirms their code, consents and signs before guest 1 does.
  const facts = twoGuestFacts([300, 200]);
  const at = (sequence: number, event: string, signer?: "guest-1" | "guest-2") =>
    ({
      actorEmail: signer ? `${signer.replace("-", "")}@example.test` : null,
      actorType: signer ? "signer" : "sender",
      createdAt: sequence === 5 ? 200 : sequence === 8 ? 300 : 100 + sequence,
      envelopeId: facts.envelope.id,
      event,
      id: `event-${String(sequence)}`,
      ipAddress: null,
      metadata: signer
        ? {
            authMethods: ["email_code"],
            disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
            method: "email_code",
            signerId: signer,
            statement: CONSENT_STATEMENT,
          }
        : null,
      prevHash: null,
      rowHash: `row-${String(sequence)}`,
      sequence,
      userAgent: null,
    }) satisfies ChainedAuditEvent;
  const events = [
    at(1, "created"),
    at(2, "sent"),
    at(3, "verified", "guest-2"),
    at(4, "consented", "guest-2"),
    at(5, "signed", "guest-2"),
    at(6, "verified", "guest-1"),
    at(7, "consented", "guest-1"),
    at(8, "signed", "guest-1"),
  ];
  const businessRef = newBusinessRef();
  const evidenceOf = (index: number, turnStart?: "sent") =>
    buildSignerEvidenceAt({
      businessRef,
      events,
      facts,
      index,
      label: `guest in position ${String(index + 1)}`,
      manifestSha256: hex("2"),
      predecessorSha256: index === 0 ? "" : hex("3"),
      salt: hex("4"),
      ...(turnStart ? { turnStart } : {}),
    });

  // Ordered: guest 2's turn began with guest 1's signature, after their code.
  assert.throws(
    () => evidenceOf(1),
    (error: unknown) =>
      error instanceof DualHumanError &&
      /before the signer's turn began/.test(error.message),
  );

  // Parallel: their turn began at Send; the evidence keeps their true,
  // earlier signature and the link to the evidence before theirs.
  const second = evidenceOf(1, "sent") as {
    predecessor_evidence_sha256: string;
    signature: { at: number; audit_sequence: number };
    verification: { audit_sequence: number };
  };
  const first = evidenceOf(0, "sent") as { signature: { audit_sequence: number } };

  assert.equal(second.verification.audit_sequence, 3);
  assert.equal(second.signature.audit_sequence, 5);
  assert.equal(second.signature.at, 200);
  assert.equal(second.predecessor_evidence_sha256, hex("3"));
  assert.ok(second.signature.audit_sequence < first.signature.audit_sequence);

  // The first guest's turn begins at Send either way.
  assert.deepEqual(evidenceOf(0, "sent"), evidenceOf(0));
});
