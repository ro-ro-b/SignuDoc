import assert from "node:assert/strict";
import { test } from "node:test";
import { DUAL_SANDBOX_ORIGIN } from "../../../public/verify/tenant/record-check.js";
import { captureArchiveEvidence, openArchiveEvidence } from "./evidence.ts";
import {
  ARCHIVE_KIT_SCHEMA,
  ARCHIVE_SCHEMA,
  archiveDigest,
  archiveRecoveryManifestSchema,
  archiveRecoveryKitSchema,
  type ArchiveRecoveryKit,
} from "./proof.ts";

const archiveId = "a".repeat(24);
const actionId = "b".repeat(24);
const ownerAddress = "0x" + "c".repeat(40);
const object = `${DUAL_SANDBOX_ORIGIN}/public/objects/${archiveId}`;
const action = `${DUAL_SANDBOX_ORIGIN}/public/action-logs`;
const kit: ArchiveRecoveryKit = {
  schema: ARCHIVE_KIT_SCHEMA,
  ownerAddress,
  agreementRecord: { business_ref: "SDT-TEST" },
  copies: {
    dualStorageId: "d".repeat(24),
    dualIpfsId: "e".repeat(24),
    ipfsPath: "/ipfs/bafybeia" + "a".repeat(52) + "/archive.json",
  },
  receipt: {
    objectId: archiveId,
    actionId,
    templateId: "1".repeat(24),
    nonce: 1,
    stateHash: "0x" + "f".repeat(64),
    previousStateHash: null,
    stateChangeId: "2".repeat(24),
    feeWei: "1",
    snapshot: {
      schema: ARCHIVE_SCHEMA,
      organization_id: "3".repeat(24),
      agreement_object_id: "4".repeat(24),
      completion_action_id: "5".repeat(24),
      sealed_pdf_sha256: "6".repeat(64),
      asset_sha256: "7".repeat(64),
      ciphertext_sha256: "8".repeat(64),
      storage_receipt_sha256: "9".repeat(64),
      revision: 1,
      retained_until: 1_800_000_000_000,
    },
  },
  recoveryKey: "K".repeat(43),
};

test("archive evidence exports public replies without the key and replays exact requests", async () => {
  const capture = captureArchiveEvidence(async (url) => ({
    status: 200,
    json: url.includes("action-logs")
      ? { actions: [actionId] }
      : { id: archiveId },
  }));
  await capture.read(object + "?_cb=one");
  await capture.read(action + "?limit=1&_cb=two&id=" + actionId);
  const bytes = capture.bytes(kit);
  assert.doesNotMatch(bytes.toString(), /recoveryKey|_cb/);
  assert.ok(!bytes.includes(kit.recoveryKey));
  const evidence = openArchiveEvidence(bytes, archiveDigest(bytes), kit);
  assert.match(evidence.observedAt, /Z$/);
  assert.throws(evidence.assertComplete, /unrelated/);
  assert.deepEqual(await evidence.read(object + "?_cb=fresh"), {
    status: 200,
    json: { id: archiveId },
  });
  await assert.rejects(evidence.read(object + "/state-changes"), /not saved/);
  await assert.rejects(
    evidence.read("https://different.invalid/public/objects/" + archiveId),
    /Unexpected/,
  );
  assert.deepEqual(
    await evidence.read(action + "?id=" + actionId + "&limit=1"),
    { status: 200, json: { actions: [actionId] } },
  );
  evidence.assertComplete();
});

test("archive evidence rejects an altered snapshot or a different kit", async () => {
  const capture = captureArchiveEvidence(async () => ({
    status: 200,
    json: {},
  }));
  await capture.read(object);
  const bytes = capture.bytes(kit);
  assert.throws(
    () =>
      openArchiveEvidence(
        Buffer.concat([bytes, Buffer.from(" ")]),
        archiveDigest(bytes),
        kit,
      ),
    /fingerprint/,
  );
  assert.throws(
    () =>
      openArchiveEvidence(bytes, archiveDigest(bytes), {
        ...kit,
        agreementRecord: { business_ref: "SDT-OTHER" },
      }),
    /different recovery kit/,
  );
});

test("archive capture rejects changing replies for the same public read", async () => {
  let readCount = 0;
  const capture = captureArchiveEvidence(async () => ({
    status: 200,
    json: { readCount: readCount++ },
  }));
  await capture.read(object + "?_cb=one");
  await assert.rejects(
    capture.read(object + "?_cb=two"),
    /changed during capture/,
  );
});

test("the same recorded evidence serves the workspace manifest and the original full kit", async () => {
  const { recoveryKey, ...publicFields } = kit;
  const manifest = archiveRecoveryManifestSchema.parse(publicFields);
  assert.equal(archiveRecoveryManifestSchema.safeParse(kit).success, false);
  assert.equal(archiveRecoveryKitSchema.safeParse(manifest).success, false);
  assert.deepEqual(
    archiveRecoveryKitSchema.parse({ ...manifest, recoveryKey }),
    kit,
  );
  const capture = captureArchiveEvidence(async () => ({
    status: 200,
    json: { id: archiveId },
  }));
  await capture.read(object);
  const bytes = capture.bytes(manifest);
  const historical = openArchiveEvidence(bytes, archiveDigest(bytes), kit);
  assert.deepEqual(await historical.read(object), {
    status: 200,
    json: { id: archiveId },
  });
  historical.assertComplete();
});

test("Mainnet evidence and historical Sandbox evidence cannot be mixed or replayed across networks", async () => {
  const mainnetKit = structuredClone(kit);
  mainnetKit.receipt.snapshot.network = "mainnet";
  mainnetKit.agreementRecord.dual_origin = "https://api.dual.network";
  let reads = 0;
  const capture = captureArchiveEvidence(async () => {
    reads++;
    return { status: 200, json: {} };
  }, "mainnet");
  await assert.rejects(capture.read(object), /Unexpected/);
  assert.equal(reads, 0);
  const mainnetObject = object.replace(
    DUAL_SANDBOX_ORIGIN,
    "https://api.dual.network",
  );
  await capture.read(mainnetObject);
  assert.throws(() => capture.bytes(kit), /network/);
  const bytes = capture.bytes(mainnetKit);
  const replay = openArchiveEvidence(bytes, archiveDigest(bytes), mainnetKit);
  await assert.rejects(replay.read(object), /Unexpected/);
  await replay.read(mainnetObject);
  replay.assertComplete();
  const corrupted = JSON.parse(bytes.toString());
  corrupted.origin = DUAL_SANDBOX_ORIGIN;
  const swapped = Buffer.from(JSON.stringify(corrupted));
  assert.throws(
    () => openArchiveEvidence(swapped, archiveDigest(swapped), mainnetKit),
    /network/,
  );
});
