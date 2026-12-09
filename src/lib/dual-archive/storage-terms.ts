import { createPublicKey, verify } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519";
import { z } from "zod";
import {
  ACTION_ID_PATTERN,
  DUAL_ID_PATTERN,
  HEX64_PATTERN,
} from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { archiveAssetPathIsValid } from "./ipfs.ts";

export const MAX_ARCHIVE_STORAGE_OPERATORS = 8;

const timestamp = z.number().int().positive().max(8_640_000_000_000_000);
const operatorId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const unsignedSchemaName = "signudoc-archive-storage-confirmation-v1";

export const archiveStorageTargetSchema = z.strictObject({
  network: z.enum(["mainnet", "sandbox"]).optional(),
  organizationId: z.string().regex(DUAL_ID_PATTERN),
  archiveObjectId: z.string().regex(DUAL_ID_PATTERN),
  previousActionId: z.string().regex(ACTION_ID_PATTERN),
  revision: z.number().int().min(2),
  ipfsPath: z.string().refine(archiveAssetPathIsValid),
  assetSha256: z.string().regex(HEX64_PATTERN),
  retainedUntil: timestamp,
});

function base64UrlBytes(bytes: number) {
  return z
    .string()
    .length(Math.ceil((bytes * 4) / 3))
    .refine((value) => {
      const decoded = Buffer.from(value, "base64url");
      return (
        decoded.length === bytes && decoded.toString("base64url") === value
      );
    });
}

const unsignedSchema = z.strictObject({
  schema: z.literal(unsignedSchemaName),
  operatorId,
  confirmedAt: timestamp,
  target: archiveStorageTargetSchema,
});
export const archiveStorageConfirmationSchema = unsignedSchema.extend({
  signature: base64UrlBytes(64),
});
export type ArchiveStorageTarget = z.infer<typeof archiveStorageTargetSchema>;
export type ArchiveStorageConfirmation = z.infer<
  typeof archiveStorageConfirmationSchema
>;

const operatorSchema = z.strictObject({
  id: operatorId,
  publicKey: base64UrlBytes(32),
});
export type ArchiveStorageOperator = z.infer<typeof operatorSchema>;

/** The operator promises to retain the exact IPFS asset through retainedUntil. */
export function archiveStorageConfirmationBytes(
  body: Omit<ArchiveStorageConfirmation, "signature">,
): Buffer {
  const { schema, operatorId, confirmedAt, target } = body;
  const parsed = unsignedSchema.safeParse({
    schema,
    operatorId,
    confirmedAt,
    target,
  });
  if (!parsed.success) throw new Error("Invalid archive storage confirmation.");
  return Buffer.from(canonicalJson(parsed.data), "utf8");
}

function validPublicKey(value: string) {
  const raw = Buffer.from(value, "base64url");
  try {
    const point = ed25519.ExtendedPoint.fromHex(raw);
    return (
      !point.isSmallOrder() &&
      point.isTorsionFree() &&
      raw.equals(point.toRawBytes())
    );
  } catch {
    return false;
  }
}

function parseOperators(input: unknown): ArchiveStorageOperator[] {
  const parsed = z
    .array(operatorSchema)
    .min(2)
    .max(MAX_ARCHIVE_STORAGE_OPERATORS)
    .safeParse(input);
  const error =
    "Archive storage requires distinct configured operator IDs and Ed25519 keys.";
  if (!parsed.success) throw new Error(error);
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const { id, publicKey } of parsed.data) {
    if (ids.has(id) || keys.has(publicKey) || !validPublicKey(publicKey))
      throw new Error(error);
    ids.add(id);
    keys.add(publicKey);
  }
  return parsed.data;
}

export function readArchiveStorageOperators(
  env: NodeJS.ProcessEnv = process.env,
): ArchiveStorageOperator[] {
  const raw = env.DUAL_ARCHIVE_STORAGE_OPERATORS;
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid archive storage operator configuration.");
  }
  return parseOperators(parsed);
}

export function verifyArchiveStorageConfirmations(
  target: ArchiveStorageTarget,
  confirmations: unknown,
  operators: ArchiveStorageOperator[],
  now: number,
): ArchiveStorageConfirmation[] {
  const expected = archiveStorageTargetSchema.safeParse(target);
  if (
    !expected.success ||
    !timestamp.safeParse(now).success ||
    expected.data.retainedUntil <= now
  )
    throw new Error("Invalid or expired archive storage target.");

  const configured = parseOperators(operators);
  const parsed = z
    .array(archiveStorageConfirmationSchema)
    .length(configured.length)
    .safeParse(confirmations);
  if (!parsed.success)
    throw new Error(
      "All configured archive operators must confirm the storage term.",
    );
  const remaining = new Map(
    configured.map(({ id, publicKey }) => [id, publicKey]),
  );
  const canonicalTarget = canonicalJson(expected.data);
  for (const confirmation of parsed.data) {
    const rawKey = remaining.get(confirmation.operatorId);
    if (
      !rawKey ||
      confirmation.confirmedAt > now ||
      canonicalJson(confirmation.target) !== canonicalTarget
    )
      throw new Error(
        "Archive storage confirmation does not match the requested term.",
      );
    const key = createPublicKey({
      format: "jwk",
      key: { kty: "OKP", crv: "Ed25519", x: rawKey },
    });
    if (
      !verify(
        null,
        archiveStorageConfirmationBytes(confirmation),
        key,
        Buffer.from(confirmation.signature, "base64url"),
      )
    )
      throw new Error("Archive storage operator signature is invalid.");
    remaining.delete(confirmation.operatorId);
  }
  return parsed.data.sort((a, b) =>
    a.operatorId < b.operatorId ? -1 : a.operatorId > b.operatorId ? 1 : 0,
  );
}
