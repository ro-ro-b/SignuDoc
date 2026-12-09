import {
  X509Certificate,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";

import { createMlDsaSealIdentity } from "./ml-dsa-certificate.ts";

import { PDFDocument } from "pdf-lib";

import { getDb, withTransaction, type DbPool } from "../db/connection.ts";
import type { Branding } from "../branding.ts";
import { getBranding } from "../settings.ts";
import {
  isProduction,
  readEnv,
  resolveAuthSecret,
  resolveDatabaseUrl,
  type EnvSource,
} from "../utils/env.ts";
import {
  addLongTermValidation,
  isSelfSigned,
  parseCertificate,
  type ValidationFetch,
} from "./pdf-ltv.ts";
import {
  requestDocumentTimestamp,
  saveSealedPdf,
  sealIdentityFromPkcs12,
  type SealIdentity,
  type SealOptions,
} from "./pdf-seal.ts";

// An enrolled identity keeps its certificate and pin until the operator selects
// a replacement. Fresh installations generate an ML-DSA-65 key under lock.

const KEY_CONTEXT = "signudoc/seal-key/v1";
const SEAL_KEY_LOCK_ID = 746108325;

type CachedIdentity = { identity: SealIdentity; source: string };
type IdentityCache = CachedIdentity & {
  configuration: string;
  database?: DbPool;
  configuredP12Pin?: string;
};

declare global {
  var __signudocSealIdentity: IdentityCache | undefined;
}

function encryptionKey(env: EnvSource, context: string = KEY_CONTEXT): Buffer {
  const secret = resolveAuthSecret(env);

  if (!secret) {
    if (isProduction(env)) {
      throw new Error(
        "Sealing documents needs BETTER_AUTH_SECRET, or a database password of at least 12 characters.",
      );
    }

    // Local development without a password: nothing worth protecting.
    return Buffer.from(
      hkdfSync("sha256", "signudoc-development", "", context, 32),
    );
  }

  return Buffer.from(hkdfSync("sha256", secret, "", context, 32));
}

/**
 * A key for keeping something else secret in the database, derived from the
 * auth secret the same way as the seal key's, for its own purpose.
 */
export function secretKeyFor(
  context: string,
  env: EnvSource = process.env,
): Buffer {
  return encryptionKey(env, context);
}

export function encryptPrivateKey(pem: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(pem, "utf8"), cipher.final()]);

  return [
    "v1",
    iv.toString("base64"),
    cipher.getAuthTag().toString("base64"),
    body.toString("base64"),
  ].join(".");
}

export function decryptPrivateKey(value: string, key: Buffer): string | null {
  const [version, iv, tag, body] = value.split(".");

  if (version !== "v1" || !iv || !tag || !body) {
    return null;
  }

  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(iv, "base64"),
    );

    decipher.setAuthTag(Buffer.from(tag, "base64"));

    return Buffer.concat([
      decipher.update(Buffer.from(body, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}

function identityPolicy(env: EnvSource) {
  const required = readEnv(env, "SEAL_REQUIRE_ML_DSA_65");
  if (required && required !== "true" && required !== "false") {
    throw new Error("SEAL_REQUIRE_ML_DSA_65 must be true or false.");
  }
  const migrateFrom = readEnv(env, "SEAL_MIGRATE_FROM_SHA256")?.toLowerCase();
  if (
    migrateFrom &&
    (required !== "true" || !/^[a-f0-9]{64}$/.test(migrateFrom))
  ) {
    throw new Error(
      "SEAL_MIGRATE_FROM_SHA256 requires the 64-digit previous certificate fingerprint and SEAL_REQUIRE_ML_DSA_65=true.",
    );
  }
  return { required: required === "true", migrateFrom };
}

function requirePostQuantumIdentity(identity: SealIdentity) {
  const keyType = new X509Certificate(identity.certificateChainPem[0]!)
    .publicKey.asymmetricKeyType;
  if (keyType !== "ml-dsa-65") {
    throw new Error(
      "ML-DSA-65 is required. Enrol an ML-DSA-65 installation identity or approve the current database certificate fingerprint for migration.",
    );
  }
}

const rolloverRowPrefix = "pkcs12-to-ml-dsa-65:";

function certificatePin(pem: string) {
  return new X509Certificate(pem).fingerprint256
    .replaceAll(":", "")
    .toLowerCase();
}

function usesDatabaseSuccessor(
  env: EnvSource,
  policy: ReturnType<typeof identityPolicy>,
) {
  return Boolean(
    policy.migrateFrom &&
    readEnv(env, "SEAL_P12_BASE64") &&
    !readEnv(env, "SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64") &&
    !readEnv(env, "SEAL_ML_DSA_PRIVATE_KEY_BASE64"),
  );
}

function identityFromEnvironment(
  env: EnvSource,
  policy: ReturnType<typeof identityPolicy>,
): {
  identity: SealIdentity;
  predecessorPin?: string;
  predecessorCertificate?: string;
} | null {
  const bundle = readEnv(env, "SEAL_P12_BASE64");
  const chain = readEnv(env, "SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64");
  const privateKey = readEnv(env, "SEAL_ML_DSA_PRIVATE_KEY_BASE64");
  if (!bundle && !chain && !privateKey) return null;
  const password = readEnv(env, "SEAL_P12_PASSWORD");
  if (policy.migrateFrom && !bundle)
    throw new Error(
      "A configured seal rollover needs the original PKCS#12 bundle.",
    );
  if (
    (chain || privateKey) &&
    (bundle || password) &&
    !(bundle && policy.required && policy.migrateFrom)
  )
    throw new Error(
      "Overlapping PKCS#12 and ML-DSA settings require strict mode and the approved predecessor fingerprint.",
    );
  const predecessor = bundle
    ? sealIdentityFromPkcs12(Buffer.from(bundle, "base64"), password ?? "")
    : undefined;
  const predecessorCertificate = predecessor?.certificateChainPem[0];
  const previous: { predecessorPin?: string; predecessorCertificate?: string } =
    {};
  if (policy.migrateFrom && predecessorCertificate) {
    const certificate = new X509Certificate(predecessorCertificate);
    if (
      certificate.publicKey.asymmetricKeyType !== "rsa" ||
      certificate.ca ||
      !isSelfSigned(parseCertificate(certificate.raw))
    )
      throw new Error(
        "Configured rollover requires a self-signed RSA end-entity predecessor. Preserve the issuer and trust requirements of a CA-issued seal.",
      );
    if (certificatePin(predecessorCertificate) !== policy.migrateFrom)
      throw new Error(
        "The configured PKCS#12 certificate differs from the approved predecessor fingerprint.",
      );
    previous.predecessorPin = policy.migrateFrom;
    previous.predecessorCertificate = predecessorCertificate;
  }
  if (chain || privateKey) {
    if (!chain || !privateKey) {
      throw new Error("Supply both ML-DSA PEM settings.");
    }
    const bundleText = Buffer.from(chain, "base64").toString("utf8").trim();
    const certificateChainPem =
      bundleText.match(
        /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g,
      ) ?? [];
    if (
      !certificateChainPem.length ||
      certificateChainPem.join("").replace(/\s/g, "") !==
        bundleText.replace(/\s/g, "")
    ) {
      throw new Error(
        "The ML-DSA seal needs a PEM certificate chain, signing certificate first.",
      );
    }
    const privateKeyPem = Buffer.from(privateKey, "base64").toString("utf8");
    const certificates = certificateChainPem.map(
      (pem) => new X509Certificate(pem),
    );
    const key = createPrivateKey(privateKeyPem);
    if (
      key.asymmetricKeyType !== "ml-dsa-65" ||
      !certificates[0]!.checkPrivateKey(key)
    ) {
      throw new Error(
        "The ML-DSA-65 installation key and signing certificate must match.",
      );
    }
    return { identity: { certificateChainPem, privateKeyPem }, ...previous };
  }
  return { identity: predecessor!, ...previous };
}

async function activeConfiguredSuccessor(
  database: DbPool,
  predecessorPin: string,
) {
  const rows = await database.query<{
    certificate_pem: string;
    retired_at: number | string | null;
  }>("SELECT certificate_pem, retired_at FROM seal_keys WHERE id=$1", [
    rolloverRowPrefix + predecessorPin,
  ]);
  const row = rows.rows[0];
  if (!row) return null;
  if (
    rows.rows.length !== 1 ||
    row.retired_at !== null ||
    new X509Certificate(row.certificate_pem).publicKey.asymmetricKeyType !==
      "ml-dsa-65"
  ) {
    throw new Error(
      "The enrolled successor is no longer the active ML-DSA installation certificate.",
    );
  }
  return row.certificate_pem;
}

/** Reports enrolled certificates without loading a database private key or provisioning a seal. */
export async function readInstallationSealCertificates(
  database: DbPool,
  env: EnvSource = process.env,
) {
  const policy = identityPolicy(env);
  const configured = identityFromEnvironment(env, policy);
  const certificates = await database.query<{
    certificate_pem: string;
    retired_at: string | number | null;
  }>("SELECT certificate_pem, retired_at FROM seal_keys");
  const activeRows = certificates.rows.filter((row) => row.retired_at === null);
  if (activeRows.length > 1)
    throw new Error("Ambiguous active installation seal certificates.");
  const databaseCertificate = activeRows[0]?.certificate_pem;
  let active =
    configured?.identity.certificateChainPem[0] ?? databaseCertificate ?? null;
  const p12Only = Boolean(
    configured &&
    readEnv(env, "SEAL_P12_BASE64") &&
    !readEnv(env, "SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64") &&
    !readEnv(env, "SEAL_ML_DSA_PRIVATE_KEY_BASE64"),
  );
  if (p12Only && active) {
    const linked = await activeConfiguredSuccessor(
      database,
      certificatePin(active),
    );
    if (linked) {
      if (databaseCertificate !== linked)
        throw new Error("Ambiguous active installation seal certificates.");
      active = linked;
    } else if (
      configured?.predecessorPin &&
      databaseCertificate &&
      certificatePin(databaseCertificate) !== certificatePin(active)
    ) {
      throw new Error(
        "The active database seal is not the enrolled successor of the configured predecessor.",
      );
    }
  }
  const historical = new Map<string, string>();
  for (const pem of [
    ...certificates.rows
      .filter((row) => row.retired_at !== null)
      .map((row) => row.certificate_pem),
    configured?.predecessorCertificate,
    configured?.identity.certificateChainPem[0],
  ]) {
    if (pem) historical.set(certificatePin(pem), pem);
  }
  if (active) historical.delete(certificatePin(active));
  return {
    active,
    historical: [...historical.values()],
    requiresPostQuantumSeal: policy.required,
  };
}

/** Public certificates the operator enrolled for historical PDF verification.
 * Reading these never generates, rotates or decrypts a database signing key.
 */
export async function trustedInstallSealPins(
  database: DbPool,
  env: EnvSource = process.env,
): Promise<Set<string>> {
  const retired = readEnv(env, "SEAL_HISTORICAL_CERTIFICATE_SHA256");
  const pins = new Set<string>();
  for (const entry of retired ? retired.split(",") : []) {
    const pin = entry.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(pin)) {
      throw new Error(
        "SEAL_HISTORICAL_CERTIFICATE_SHA256 accepts comma-separated 64-digit certificate fingerprints.",
      );
    }
    pins.add(pin);
  }
  const rows = await database.query<{ id: string; certificate_pem: string }>(
    "SELECT id, certificate_pem FROM seal_keys",
  );
  for (const row of rows.rows) {
    if (row.id.startsWith(rolloverRowPrefix)) {
      const previous = row.id.slice(rolloverRowPrefix.length);
      if (!/^[a-f0-9]{64}$/.test(previous))
        throw new Error("Invalid installation rollover reference.");
      pins.add(previous);
    }
  }
  const configured = identityFromEnvironment(env, identityPolicy(env));
  if (configured?.predecessorPin) pins.add(configured.predecessorPin);
  const pem = configured?.identity.certificateChainPem[0];
  const certificates = rows.rows.map((row) => row.certificate_pem);
  if (pem) certificates.push(pem);
  for (const certificate of certificates) {
    pins.add(
      new X509Certificate(certificate).fingerprint256
        .replaceAll(":", "")
        .toLowerCase(),
    );
  }
  return pins;
}

type SealKeyRow = {
  certificatePem: string;
  encryptedPrivateKey: string;
  id: string;
};

function openStoredSealKey(row: SealKeyRow, key: Buffer) {
  const privateKeyPem = decryptPrivateKey(row.encryptedPrivateKey, key);
  const certificate = new X509Certificate(row.certificatePem);
  if (
    !privateKeyPem ||
    !certificate.checkPrivateKey(createPrivateKey(privateKeyPem))
  )
    throw new Error(
      "The active installation seal could not be opened with its matching key. Restore its encryption secret and key backup.",
    );
  return {
    certificate,
    identity: { certificateChainPem: [row.certificatePem], privateKeyPem },
  };
}

async function identityFromDatabase(
  env: EnvSource,
  database: DbPool,
  policy: ReturnType<typeof identityPolicy>,
  configuredPredecessorPin?: string,
  followExisting?: string,
): Promise<CachedIdentity> {
  const key = encryptionKey(env);
  const successorId =
    configuredPredecessorPin && rolloverRowPrefix + configuredPredecessorPin;
  if (followExisting) {
    // Compatibility writers can only reopen the specific, still-active mapped
    // certificate. They never enter the provisioning transaction.
    const result = await database.query<SealKeyRow>(
      'SELECT id, certificate_pem AS "certificatePem", encrypted_private_key AS "encryptedPrivateKey" FROM seal_keys WHERE id=$1 AND retired_at IS NULL',
      [successorId],
    );
    const row = result.rows[0];
    if (result.rows.length !== 1 || row?.certificatePem !== followExisting)
      throw new Error(
        "The approved successor changed before its signing key could be loaded.",
      );
    return {
      identity: openStoredSealKey(row, key).identity,
      source: "database:" + row.id,
    };
  }
  // Read before the transaction: settings come through another connection,
  // which a full pool could not give while this one waits on the lock.
  const branding = await getBranding(env);

  return withTransaction(async (tx) => {
    // One instance makes the key; any other waits here and then reads it.
    await tx.query("SELECT pg_advisory_xact_lock($1)", [SEAL_KEY_LOCK_ID]);

    const existing = await tx.query<SealKeyRow>(
      `
        SELECT
          id,
          certificate_pem AS "certificatePem",
          encrypted_private_key AS "encryptedPrivateKey"
        FROM seal_keys
        WHERE retired_at IS NULL
        LIMIT 1
      `,
    );
    const row = existing.rows[0];

    if (row) {
      const { certificate, identity } = openStoredSealKey(row, key);
      const classical = certificate.publicKey.asymmetricKeyType === "rsa";
      if (
        successorId &&
        !classical &&
        (certificate.publicKey.asymmetricKeyType !== "ml-dsa-65" ||
          row.id !== successorId)
      )
        throw new Error(
          "The active database seal is not the enrolled successor of the configured predecessor.",
        );
      const migrating = classical && policy.migrateFrom;
      if (
        migrating &&
        certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
          policy.migrateFrom
      ) {
        throw new Error(
          "The active installation certificate or decryption key differs from the approved migration.",
        );
      }
      if (!migrating) {
        return {
          identity,
          source: `database:${row.id}`,
        };
      }
    } else if (policy.migrateFrom && !successorId) {
      throw new Error(
        "No active installation certificate matches the approved migration.",
      );
    }

    const generated = createMlDsaSealIdentity(
      `${branding.organizationName ?? branding.productName} document seal`,
      branding.organizationName,
    );
    const now = Math.floor(Date.now() / 1000);
    const id = successorId ?? randomUUID();

    await tx.query(
      `UPDATE seal_keys SET retired_at = $1 WHERE retired_at IS NULL`,
      [now],
    );
    await tx.query(
      `
        INSERT INTO seal_keys (id, certificate_pem, encrypted_private_key, created_at)
        VALUES ($1, $2, $3, $4)
      `,
      [
        id,
        generated.certificatePem,
        encryptPrivateKey(generated.privateKeyPem, key),
        now,
      ],
    );

    return { identity: generated, source: `database:${id}` };
  }, database);
}

export async function getSealIdentity({
  database,
  env = process.env,
}: { database?: DbPool; env?: EnvSource } = {}): Promise<SealIdentity> {
  const policy = identityPolicy(env);
  const p12 = Boolean(readEnv(env, "SEAL_P12_BASE64"));
  const pqConfigured = Boolean(
    readEnv(env, "SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64") ||
    readEnv(env, "SEAL_ML_DSA_PRIVATE_KEY_BASE64"),
  );
  const managed = usesDatabaseSuccessor(env, policy);
  const followsP12 = p12 && !pqConfigured && !managed;
  const pool =
    (!p12 && !pqConfigured) || managed
      ? (database ?? getDb())
      : followsP12
        ? (database ??
          (env === process.env && resolveDatabaseUrl(env)
            ? getDb()
            : undefined))
        : undefined;
  const configuration = createHash("sha256")
    .update(
      JSON.stringify([
        ...[
          "SEAL_P12_BASE64",
          "SEAL_P12_PASSWORD",
          "SEAL_ML_DSA_CERTIFICATE_CHAIN_BASE64",
          "SEAL_ML_DSA_PRIVATE_KEY_BASE64",
        ].map((name) => readEnv(env, name)),
        policy,
        pool ? resolveAuthSecret(env) : null,
      ]),
    )
    .digest("hex");
  const cached = globalThis.__signudocSealIdentity;
  const sameCache =
    cached?.configuration === configuration && cached.database === pool;
  let supplied: ReturnType<typeof identityFromEnvironment> | undefined;
  let configuredP12Pin = sameCache ? cached.configuredP12Pin : undefined;
  let follow: string | undefined;
  if (followsP12 && pool) {
    if (!configuredP12Pin) {
      supplied = identityFromEnvironment(env, policy);
      configuredP12Pin = certificatePin(
        supplied!.identity.certificateChainPem[0]!,
      );
    }
    // A compatible instance with unchanged environment must observe another
    // writer's activation even when its old configured key is warm.
    const linked = await activeConfiguredSuccessor(pool, configuredP12Pin);
    follow = linked ?? undefined;
    if (sameCache) {
      if (!linked && cached.source === "environment") return cached.identity;
      if (!linked && cached.source.startsWith("database:"))
        throw new Error("The enrolled successor is missing.");
    }
  } else if (sameCache) {
    if (
      !pool ||
      (
        await pool.query(
          "SELECT 1 FROM seal_keys WHERE id = $1 AND retired_at IS NULL",
          [cached.source.slice("database:".length)],
        )
      ).rowCount === 1
    )
      return cached.identity;
  }
  supplied ??= identityFromEnvironment(env, policy);
  const resolved =
    pool && (!followsP12 || follow)
      ? await identityFromDatabase(
          env,
          pool,
          policy,
          follow ? configuredP12Pin : supplied?.predecessorPin,
          follow,
        )
      : { identity: supplied!.identity, source: "environment" };
  if (policy.required) requirePostQuantumIdentity(resolved.identity);
  globalThis.__signudocSealIdentity = {
    ...resolved,
    configuration,
    database: pool,
    configuredP12Pin,
  };
  return resolved.identity;
}

/** Forgets the loaded key, for tests. */
export function resetSealIdentityCache() {
  globalThis.__signudocSealIdentity = undefined;
}

export type SealPurpose = "signed-document" | "certificate";

/**
 * Saves a finished PDF sealed with the install's key, so any later change to
 * it shows in a PDF reader.
 */
export async function saveInstallSealedPdf(
  pdfDocument: PDFDocument,
  purpose: SealPurpose,
  {
    branding: givenBranding,
    database,
    env = process.env,
    identity,
  }: {
    branding?: Branding;
    database?: DbPool;
    env?: EnvSource;
    identity?: SealIdentity;
  } = {},
): Promise<Uint8Array> {
  const sealIdentity = identity ?? (await getSealIdentity({ database, env }));
  if (identity && identityPolicy(env).required)
    requirePostQuantumIdentity(identity);
  const branding = givenBranding ?? (await getBranding(env));
  const timestampUrl = readEnv(env, "SEAL_TIMESTAMP_URL") ?? null;
  const options: SealOptions = {
    contactInfo: branding.supportAddress ?? "",
    name: branding.organizationName ?? branding.productName,
    reason:
      purpose === "signed-document"
        ? `Signed with ${branding.productName}; sealed so that later changes are detectable`
        : `${branding.productName} audit certificate`,
    timestampUrl,
  };

  return sealForTheLongTerm(pdfDocument, sealIdentity, options);
}

/**
 * Seals the document (PAdES B-B, or B-T with a time-stamping service), then
 * adds what keeps the seal checkable for years: the certificates and
 * revocation answers (B-LT) and an archive timestamp over them (B-LTA).
 * Each step after the first only adds to the file, and is skipped with a
 * logged reason when a service it needs cannot be reached.
 */
export async function sealForTheLongTerm(
  pdfDocument: PDFDocument,
  identity: SealIdentity,
  options: SealOptions,
  { fetch }: { fetch?: ValidationFetch } = {},
): Promise<Uint8Array> {
  const timestampUrl = options.timestampUrl ?? null;
  // A self-made certificate has no issuer to ask about, so without a
  // timestamp there is nothing to add for it.
  const fromAuthority = isCertificateAuthoritySeal(identity);

  if (!timestampUrl) {
    const sealed = await saveSealedPdf(pdfDocument, identity, options);

    return fromAuthority ? withLongTermValidation(sealed, null, fetch) : sealed;
  }

  let sealed: Uint8Array;

  try {
    sealed = await saveSealedPdf(
      await clonePdf(pdfDocument),
      identity,
      options,
    );
  } catch (error) {
    // A time-stamping service that is down must not stop a signing. The
    // document is still sealed, only without the independent time.
    console.error("[seal] Timestamping failed; sealing without it.", error);
    sealed = await saveSealedPdf(pdfDocument, identity, {
      ...options,
      timestampUrl: null,
    });

    return fromAuthority ? withLongTermValidation(sealed, null, fetch) : sealed;
  }

  return withLongTermValidation(sealed, timestampUrl, fetch);
}

/** Whether the seal certificate was issued by someone else. */
function isCertificateAuthoritySeal(identity: SealIdentity): boolean {
  try {
    return !isSelfSigned(
      parseCertificate(
        new X509Certificate(identity.certificateChainPem[0]!).raw,
      ),
    );
  } catch {
    return false;
  }
}

/**
 * Adds long-term validation (PAdES B-LT) and, with a time-stamping service,
 * an archive timestamp (B-LTA). It only adds to a seal already made, so
 * when a certificate authority or the time-stamping service cannot be
 * reached the document keeps the seal it has, and the reason is logged.
 */
async function withLongTermValidation(
  sealed: Uint8Array,
  timestampUrl: string | null,
  fetch: ValidationFetch | undefined,
  whose: "seal" | "signers" = "seal",
): Promise<Uint8Array> {
  try {
    const result = await addLongTermValidation(sealed, {
      fetch,
      timestamp: timestampUrl
        ? (digest) => requestDocumentTimestamp(digest, timestampUrl)
        : null,
    });

    if (result.revoked.length > 0) {
      console.error(
        whose === "seal"
          ? `[seal] A certificate authority says these certificates are revoked: ${result.revoked.join("; ")}. Readers will not accept the seal. Replace SEAL_P12_BASE64.`
          : `[seal] A certificate authority says these signers' certificates are revoked: ${result.revoked.join("; ")}. Readers will not accept those signatures.`,
      );
    }

    if (result.problems.length > 0) {
      console.warn(
        `[seal] Long-term validation is incomplete: ${result.problems.join(" ")}`,
      );
    }

    return result.bytes;
  } catch (error) {
    console.error(
      "[seal] Adding long-term validation failed; keeping the seal without it.",
      error,
    );
    return sealed;
  }
}

/**
 * The finished PDF of an envelope whose signers signed with certificates in
 * their own names: the last signer's revision, with the validation data of
 * every signature in it (PAdES B-LT), and with SEAL_TIMESTAMP_URL an archive
 * timestamp over all of it (B-LTA). The signers' signatures already protect
 * the document, so the install adds no seal of its own here.
 */
export async function finishSignerSignedPdf(
  revision: Uint8Array,
  {
    env = process.env,
    fetch,
  }: { env?: EnvSource; fetch?: ValidationFetch } = {},
): Promise<Uint8Array> {
  return withLongTermValidation(
    revision,
    readEnv(env, "SEAL_TIMESTAMP_URL") ?? null,
    fetch,
    "signers",
  );
}

async function clonePdf(pdfDocument: PDFDocument): Promise<PDFDocument> {
  return PDFDocument.load(await pdfDocument.save({ useObjectStreams: false }));
}
