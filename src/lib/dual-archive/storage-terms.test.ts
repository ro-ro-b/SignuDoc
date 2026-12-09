import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
  MAX_ARCHIVE_STORAGE_OPERATORS,
  archiveStorageConfirmationBytes,
  archiveStorageTargetSchema,
  readArchiveStorageOperators,
  verifyArchiveStorageConfirmations,
  type ArchiveStorageConfirmation,
  type ArchiveStorageTarget,
} from "./storage-terms.ts";

function operatorEnv(value?: string): NodeJS.ProcessEnv {
  return { NODE_ENV: "test", DUAL_ARCHIVE_STORAGE_OPERATORS: value };
}

const now = 1_800_000_000_000;
const cid = "bafybeia" + "a".repeat(51);
const target: ArchiveStorageTarget = {
  organizationId: "1".repeat(24),
  archiveObjectId: "2".repeat(24),
  previousActionId: "previous-action-id",
  revision: 3,
  ipfsPath: "/ipfs/" + cid + "/asset.json",
  assetSha256: "a".repeat(64),
  retainedUntil: now + 1000,
};

function operator(id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    config: { id, publicKey: publicKey.export({ format: "jwk" }).x! },
    confirm(request = target, confirmedAt = now): ArchiveStorageConfirmation {
      const body = {
        schema: "signudoc-archive-storage-confirmation-v1" as const,
        operatorId: id,
        confirmedAt,
        target: request,
      };
      return {
        ...body,
        signature: sign(
          null,
          archiveStorageConfirmationBytes(body),
          privateKey,
        ).toString("base64url"),
      };
    },
  };
}

const a = operator("operator-a"),
  b = operator("operator-b");
const config = [a.config, b.config];
const confirmations = [a.confirm(), b.confirm()];

test("each configured public key confirms one term, returned in stable operator order", () => {
  const env = operatorEnv(JSON.stringify(config));
  assert.deepEqual(readArchiveStorageOperators(env), config);
  assert.deepEqual(
    verifyArchiveStorageConfirmations(
      target,
      [...confirmations].reverse(),
      [...config].reverse(),
      now,
    ),
    confirmations,
  );
  assert.equal(
    archiveStorageConfirmationBytes(confirmations[0]).toString(),
    JSON.stringify({
      confirmedAt: now,
      operatorId: a.config.id,
      schema: "signudoc-archive-storage-confirmation-v1",
      target: {
        archiveObjectId: target.archiveObjectId,
        assetSha256: target.assetSha256,
        ipfsPath: target.ipfsPath,
        organizationId: target.organizationId,
        previousActionId: target.previousActionId,
        retainedUntil: target.retainedUntil,
        revision: target.revision,
      },
    }),
  );
});

test("operator configuration fails closed on malformed, weak, missing or duplicate keys without echoing input", () => {
  assert.deepEqual(readArchiveStorageOperators(operatorEnv()), []);
  const key = a.config.publicKey;
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const alternate =
    key.slice(0, -1) + alphabet[alphabet.indexOf(key.slice(-1)) + 1];
  assert.equal(Buffer.from(alternate, "base64url").toString("base64url"), key);
  for (const invalid of [
    "",
    null,
    {},
    [],
    [a.config],
    [a.config, a.config],
    [a.config, { ...b.config, publicKey: key }],
    [a.config, { ...b.config, id: a.config.id }],
    [a.config, { ...b.config, publicKey: alternate }],
    [a.config, { ...b.config, publicKey: key + "=" }],
    [
      a.config,
      { ...b.config, publicKey: Buffer.alloc(32).toString("base64url") },
    ],
    [
      a.config,
      {
        ...b.config,
        publicKey: Buffer.concat([Buffer.from([1]), Buffer.alloc(31)]).toString(
          "base64url",
        ),
      },
    ],
    [a.config, { ...b.config, privateKey: "sensitive-example" }],
  ])
    assert.throws(
      () => readArchiveStorageOperators(operatorEnv(JSON.stringify(invalid))),
      (err: Error) => !err.message.includes("sensitive-example"),
    );
  assert.throws(
    () => readArchiveStorageOperators(operatorEnv("{sensitive-example")),
    /^Error: Invalid archive storage operator configuration\.$/,
  );
  assert.throws(() => verifyArchiveStorageConfirmations(target, [], [], now));
});

test("unknown, missing, duplicate, edited and malformed confirmations are refused", () => {
  const stranger = operator("unknown");
  const first = confirmations[0];
  for (const input of [
    null,
    {},
    [],
    [first],
    [...confirmations, first],
    [first, first],
    [first, stranger.confirm()],
    [first, { ...confirmations[1], signature: first.signature }],
    [first, { ...confirmations[1], confirmedAt: now - 1 }],
    [first, { ...confirmations[1], schema: "other" }],
    [first, { ...confirmations[1], target: { ...target, extra: true } }],
    [
      first,
      { ...confirmations[1], signature: confirmations[1].signature + "=" },
    ],
    [first, { ...confirmations[1], extra: true }],
  ])
    assert.throws(() =>
      verifyArchiveStorageConfirmations(target, input, config, now),
    );
});

test("reusing a valid signature for another archive, organisation, revision, predecessor, path, digest or term fails", () => {
  const changes = {
    organizationId: "3".repeat(24),
    archiveObjectId: "4".repeat(24),
    previousActionId: "later-action",
    revision: 4,
    ipfsPath: "/ipfs/" + cid + "/other.json",
    assetSha256: "b".repeat(64),
    retainedUntil: target.retainedUntil + 1,
  };
  for (const [name, value] of Object.entries(changes)) {
    const replacement = { ...target, [name]: value };
    assert.ok(archiveStorageTargetSchema.safeParse(replacement).success);
    assert.throws(() =>
      verifyArchiveStorageConfirmations(
        replacement,
        confirmations,
        config,
        now,
      ),
    );
    const forged = confirmations.map((confirmation) => ({
      ...confirmation,
      target: replacement,
    }));
    assert.throws(() =>
      verifyArchiveStorageConfirmations(replacement, forged, config, now),
    );
  }
});

test("future operator confirmations, closed terms and invalid clocks or targets are refused", () => {
  assert.throws(() =>
    verifyArchiveStorageConfirmations(
      target,
      [a.confirm(target, now + 1), b.confirm()],
      config,
      now,
    ),
  );
  for (const clock of [
    NaN,
    Infinity,
    0,
    target.retainedUntil,
    target.retainedUntil + 1,
  ]) {
    assert.throws(() =>
      verifyArchiveStorageConfirmations(target, confirmations, config, clock),
    );
  }
  for (const bad of [
    { revision: 1 },
    { revision: 2.5 },
    { ipfsPath: "/ipfs/" + cid + "/../other" },
    { assetSha256: "A".repeat(64) },
    { retainedUntil: NaN },
  ]) {
    assert.equal(
      archiveStorageTargetSchema.safeParse({ ...target, ...bad }).success,
      false,
    );
  }
});

test("the configured operator limit accepts eight distinct keys and refuses the ninth", () => {
  const members = Array.from(
    { length: MAX_ARCHIVE_STORAGE_OPERATORS + 1 },
    (_, i) => operator("member-" + i).config,
  );
  const read = (list: typeof members) =>
    readArchiveStorageOperators(operatorEnv(JSON.stringify(list)));
  assert.equal(MAX_ARCHIVE_STORAGE_OPERATORS, 8);
  assert.deepEqual(read(members.slice(0, 8)), members.slice(0, 8));
  assert.throws(() => read(members));
});
