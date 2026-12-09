import { z } from "zod";

// The Provider Console access object is built by the server route from a
// fresh authenticated identity and the provider's current, explicit grants.
// It is never read from a browser. This module only re-checks its shape, so a
// malformed or widened object fails closed before any client row is read.

export type ProviderNetwork = "sandbox" | "mainnet";

export type ProviderClient = {
  workspaceId: string;
  organizationId: string;
  name: string;
  acceptedAt: number;
  grantId?: string;
  operationsGranted: boolean;
  billingGranted: boolean;
};

export type ProviderOperationsAccess = {
  providerWorkspaceId: string;
  network: ProviderNetwork;
  clients: ProviderClient[];
};

export const MAX_PROVIDER_CLIENTS = 50;

const identifier = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => value.isWellFormed() && !/[\u0000-\u001f\u007f\s]/u.test(value),
  );

const accessSchema = z.object({
  providerWorkspaceId: identifier,
  network: z.enum(["sandbox", "mainnet"]),
  clients: z
    .array(
      z.object({
        workspaceId: identifier,
        organizationId: z.string().regex(/^[0-9a-f]{24}$/),
        name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine(
            (value) =>
              value.isWellFormed() && !/[\u0000-\u001f\u007f]/u.test(value),
          ),
        acceptedAt: z.number().int().min(0),
        grantId: identifier.optional(),
        operationsGranted: z.boolean().default(false),
        billingGranted: z.boolean().default(false),
      }),
    )
    .max(MAX_PROVIDER_CLIENTS),
});

export type CheckedProviderAccess =
  | { ok: true; access: ProviderOperationsAccess }
  | { ok: false; problem: string };

/**
 * A copy of the access object holding only the fields this lane reads, or the
 * reason it cannot be used. Duplicates, and the provider's own workspace
 * listed as its client, are refused rather than silently dropped.
 */
export function checkProviderAccess(value: unknown): CheckedProviderAccess {
  const parsed = accessSchema.safeParse(value);
  if (!parsed.success)
    return { ok: false, problem: "The provider grant could not be read." };
  const { providerWorkspaceId, network, clients } = parsed.data;
  const workspaces = new Set<string>();
  const organizations = new Set<string>();
  for (const client of clients) {
    if (client.workspaceId === providerWorkspaceId)
      return {
        ok: false,
        problem: "The provider workspace cannot also be its own client.",
      };
    if (
      workspaces.has(client.workspaceId) ||
      organizations.has(client.organizationId)
    )
      return { ok: false, problem: "A client is listed more than once." };
    workspaces.add(client.workspaceId);
    organizations.add(client.organizationId);
  }
  return {
    ok: true,
    access: {
      providerWorkspaceId,
      network,
      clients,
    },
  };
}
