import { z } from "zod";

export const priorVersionSchema = z
  .object({
    businessRef: z.string().regex(/^SDT-[0-9A-Z]{12}$/),
    manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
    correction: z
      .string()
      .regex(
        /^v2:[a-f0-9]{24}:[A-Za-z0-9_-]{1,128}:[a-f0-9]{24}:[A-Za-z0-9_-]{1,128}$/,
      ),
    signatures: z
      .array(
        z
          .object({
            actionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
            evidenceSha256: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict(),
      )
      .min(1)
      .max(9),
  })
  .strict();

export type PriorVersion = z.infer<typeof priorVersionSchema>;

export function describePriorVersion(prior: PriorVersion) {
  return [
    `Original agreement ${prior.businessRef}. The following signatures cover its original recipient manifest. This version continues the same source document for the remaining recipients.`,
    `Original manifest SHA-256: ${prior.manifestSha256}`,
    `Original Dual object: ${prior.correction.split(":")[1]}`,
    ...prior.signatures.flatMap((proof, index) => [
      `Original guest ${index + 1} signature action: ${proof.actionId}`,
      `Evidence SHA-256: ${proof.evidenceSha256}`,
    ]),
  ];
}
