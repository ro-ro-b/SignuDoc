import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import test from "node:test";
import forge from "node-forge";
import { type DbPool, replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { createMlDsaSealIdentity } from "./ml-dsa-certificate.ts";
import { createSelfSignedSealIdentity, sha256Hex } from "./pdf-seal.ts";
import {
  encryptPrivateKey,
  getSealIdentity,
  readInstallationSealCertificates,
  resetSealIdentityCache,
  secretKeyFor,
  trustedInstallSealPins,
} from "./seal-identity.ts";

test("a configured RSA predecessor provisions one encrypted database successor and refuses unrelated active keys", async (t) => {
  const db = await openTestDatabase();
  const prevPool = replaceDbPoolForTests(db);
  const active = await db.query<{ id: string }>(
    "SELECT id FROM seal_keys WHERE retired_at IS NULL",
  );
  const own = new Set<string>();
  t.after(async () => {
    resetSealIdentityCache();
    if (prevPool) replaceDbPoolForTests(prevPool);
    try {
      await db.query("DELETE FROM seal_keys WHERE id = ANY($1::text[])", [
        [...own],
      ]);
      if (active.rows[0])
        await db.query("UPDATE seal_keys SET retired_at=NULL WHERE id=$1", [
          active.rows[0].id,
        ]);
    } finally {
      await db.end();
    }
  });
  if (active.rows[0])
    await db.query("UPDATE seal_keys SET retired_at=1 WHERE id=$1", [
      active.rows[0].id,
    ]);
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
  const legacy = createSelfSignedSealIdentity({
    commonName: "Fictional configured predecessor",
    publicKeyPem: pair.publicKey,
    privateKeyPem: pair.privateKey,
  });
  const oldPin = sha256Hex(new X509Certificate(legacy.certificatePem).raw);
  const bundle = forge.pkcs12.toPkcs12Asn1(
    forge.pki.privateKeyFromPem(legacy.privateKeyPem),
    [forge.pki.certificateFromPem(legacy.certificatePem)],
    "fictional",
    { algorithm: "3des" },
  );
  const env = {
    BETTER_AUTH_SECRET: randomUUID(),
    SEAL_P12_BASE64: Buffer.from(
      forge.asn1.toDer(bundle).getBytes(),
      "binary",
    ).toString("base64"),
    SEAL_P12_PASSWORD: "fictional",
    SEAL_REQUIRE_ML_DSA_65: "true",
    SEAL_MIGRATE_FROM_SHA256: oldPin,
  };
  const key = secretKeyFor("signudoc/seal-key/v1", env);
  const insert = async (cert: string, pk: string) => {
    const id = randomUUID();
    own.add(id);
    await db.query(
      "INSERT INTO seal_keys(id,certificate_pem,encrypted_private_key,created_at) VALUES ($1,$2,$3,1)",
      [id, cert, encryptPrivateKey(pk, key)],
    );
    return id;
  };
  const publicOnly = {
    query: async (sql: string, params?: unknown[]) => {
      assert.match(
        sql,
        /^SELECT certificate_pem, retired_at FROM seal_keys(?: WHERE id=\$1)?$/,
      );
      return db.query(sql, params);
    },
  } as unknown as DbPool;
  const beforeCutover = {
    ...env,
    SEAL_REQUIRE_ML_DSA_65: undefined,
    SEAL_MIGRATE_FROM_SHA256: undefined,
  };
  const metadata = () => readInstallationSealCertificates(publicOnly, env);
  assert.equal(
    sha256Hex(new X509Certificate((await metadata()).active!).raw),
    oldPin,
  );
  assert.equal(
    (await db.query("SELECT id FROM seal_keys WHERE retired_at IS NULL")).rows
      .length,
    0,
  );
  const alien = createMlDsaSealIdentity("Fictional unrelated install");
  const otherId = await insert(alien.certificatePem, alien.privateKeyPem);
  const beforeShadow = await getSealIdentity({
    database: db,
    env: beforeCutover,
  });
  assert.equal(
    sha256Hex(new X509Certificate(beforeShadow.certificateChainPem[0]!).raw),
    oldPin,
  );
  const beforePublic = await readInstallationSealCertificates(
    publicOnly,
    beforeCutover,
  );
  assert.equal(beforePublic.requiresPostQuantumSeal, false);
  assert.equal(
    sha256Hex(new X509Certificate(beforePublic.active!).raw),
    oldPin,
  );
  assert.ok(!beforePublic.historical.includes(alien.certificatePem));
  await assert.rejects(metadata(), /not the enrolled successor/);
  await assert.rejects(
    getSealIdentity({ database: db, env }),
    /not the enrolled successor/,
  );
  await db.query("DELETE FROM seal_keys WHERE id=$1", [otherId]);
  const otherClassical = createSelfSignedSealIdentity({
    commonName: "Different RSA certificate",
    publicKeyPem: pair.publicKey,
    privateKeyPem: pair.privateKey,
  });
  const otherRsa = await insert(
    otherClassical.certificatePem,
    otherClassical.privateKeyPem,
  );
  await assert.rejects(metadata(), /not the enrolled successor/);
  await assert.rejects(
    getSealIdentity({ database: db, env }),
    /approved migration/,
  );
  await db.query("DELETE FROM seal_keys WHERE id=$1", [otherRsa]);
  const successorId = "pkcs12-to-ml-dsa-65:" + oldPin;
  own.add(successorId);
  for (const withStoredPredecessor of [false, true]) {
    const rsaId = withStoredPredecessor
      ? await insert(legacy.certificatePem, legacy.privateKeyPem)
      : null;
    const before = await getSealIdentity({ database: db, env: beforeCutover });
    assert.equal(
      sha256Hex(new X509Certificate(before.certificateChainPem[0]!).raw),
      oldPin,
    );
    const oldProcessCache = globalThis.__signudocSealIdentity;
    const [first, retry] = await Promise.all([
      getSealIdentity({ database: db, env }),
      getSealIdentity({ database: db, env }),
    ]);
    assert.equal(retry.certificateChainPem[0], first.certificateChainPem[0]);
    assert.equal(
      new X509Certificate(first.certificateChainPem[0]!).publicKey
        .asymmetricKeyType,
      "ml-dsa-65",
    );
    const stored = await db.query(
      "SELECT id, encrypted_private_key FROM seal_keys WHERE retired_at IS NULL",
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].id, successorId);
    assert.match(stored.rows[0].encrypted_private_key, /^v1\./);
    globalThis.__signudocSealIdentity = oldProcessCache;
    const followed = await getSealIdentity({
      database: db,
      env: beforeCutover,
    });
    assert.equal(followed.certificateChainPem[0], first.certificateChainPem[0]);
    assert.equal(
      (await readInstallationSealCertificates(publicOnly, beforeCutover))
        .active,
      first.certificateChainPem[0],
    );
    await assert.rejects(
      getSealIdentity({
        database: db,
        env: { ...beforeCutover, BETTER_AUTH_SECRET: randomUUID() },
      }),
      /Restore/,
    );
    const offline = await getSealIdentity({ env: beforeCutover });
    assert.equal(
      sha256Hex(new X509Certificate(offline.certificateChainPem[0]!).raw),
      oldPin,
    );
    await db.query(
      "UPDATE seal_keys SET encrypted_private_key='invalid-test-value' WHERE id=$1",
      [successorId],
    );
    await assert.rejects(
      getSealIdentity({ database: db, env: beforeCutover }),
      /Restore/,
    );
    await db.query(
      "UPDATE seal_keys SET encrypted_private_key=$1 WHERE id=$2",
      [stored.rows[0].encrypted_private_key, successorId],
    );
    const state = await metadata();
    assert.equal(state.requiresPostQuantumSeal, true);
    assert.equal(state.active, first.certificateChainPem[0]);
    assert.ok(
      state.historical.some(
        (pem) => sha256Hex(new X509Certificate(pem).raw) === oldPin,
      ),
    );
    assert.ok((await trustedInstallSealPins(db, {})).has(oldPin));
    resetSealIdentityCache();
    const reopened = await getSealIdentity({ database: db, env });
    assert.equal(reopened.privateKeyPem, first.privateKeyPem);
    await db.query("UPDATE seal_keys SET retired_at=2 WHERE id=$1", [
      successorId,
    ]);
    await assert.rejects(metadata(), /no longer the active/);
    await assert.rejects(getSealIdentity({ database: db, env }));
    resetSealIdentityCache();
    await assert.rejects(
      readInstallationSealCertificates(publicOnly, beforeCutover),
      /no longer the active/,
    );
    await assert.rejects(
      getSealIdentity({ database: db, env: beforeCutover }),
      /no longer the active/,
    );
    assert.equal(
      (await db.query("SELECT id FROM seal_keys WHERE retired_at IS NULL")).rows
        .length,
      0,
    );
    await db.query("DELETE FROM seal_keys WHERE id=$1", [successorId]);
    if (rsaId) await db.query("DELETE FROM seal_keys WHERE id=$1", [rsaId]);
    resetSealIdentityCache();
  }
});
