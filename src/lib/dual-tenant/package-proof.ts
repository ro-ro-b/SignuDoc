import { z } from "zod";
import { MAX_PACKET_DOCUMENTS } from "../types/domain.ts";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const page = z.number().int().positive();
const packageSchema = z.strictObject({
  version: z.literal(1),
  combined_sha256: hash,
  brand: z.strictObject({
    workspace: z.string().min(1).max(200),
    color: z.string().regex(/^#[0-9a-f]{6}$/),
    logo_sha256: hash.optional(),
    title: z.string().min(1).max(160),
  }),
  documents: z
    .array(
      z.strictObject({
        filename: z.string().min(1).max(255),
        original_sha256: hash,
        size_bytes: page,
        first_page: page,
        last_page: page,
      }),
    )
    .min(2)
    .max(MAX_PACKET_DOCUMENTS),
});

export type WorkspaceDocumentPackage = z.infer<typeof packageSchema>;

/** Page one is the branded contents sheet. Original pages begin at two. */
export function readDocumentPackage(
  value: unknown,
  sourceHash: string,
  pageCount: number,
) {
  if (value == null) return undefined;
  const pack = packageSchema.parse(value);
  let next = 2;
  for (const doc of pack.documents) {
    if (doc.first_page !== next || doc.last_page < next)
      throw Error("The document package page order is inconsistent.");
    next = doc.last_page + 1;
  }
  if (pack.combined_sha256 !== sourceHash || next !== pageCount + 1)
    throw Error("The document package differs from the source PDF.");
  return pack;
}
