import { z } from "zod";
export const orgId = z.string().regex(/^or_[a-zA-Z0-9-]{1,100}$/);
export const acts = z.enum([
  "acknowledgement",
  "copy_certification",
  "jurat",
  "oath_affirmation",
  "verification_of_fact",
]);
export const casePolicy = z
  .object({
    caseId: z.uuid(),
    workspaceId: z.string().min(1).max(100),
    organizationId: orgId,
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    signerEmail: z.email(),
    notaryName: z.string().trim().min(1).max(200),
    notaryRegistration: z.string().trim().min(1).max(200),
    act: acts,
  })
  .strict();
export type Policy = z.infer<typeof casePolicy>;
export function configured(
  env: Record<string, string | undefined> = process.env,
) {
  if (
    env.SIGNUDOC_FAIRFAX_ENABLED !== "1" ||
    !env.SIGNUDOC_FAIRFAX_KEY ||
    !env.SIGNUDOC_FAIRFAX_CASE_JSON
  )
    return null;
  try {
    const result = casePolicy.safeParse(
      JSON.parse(env.SIGNUDOC_FAIRFAX_CASE_JSON),
    );
    return result.success
      ? { policy: result.data, key: env.SIGNUDOC_FAIRFAX_KEY }
      : null;
  } catch {
    return null;
  }
}
