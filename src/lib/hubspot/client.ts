import { z } from "zod";
import { emailSchema } from "../schemas/common.ts";
import { TenantError } from "../dual-tenant/protocol.ts";

export const recordId = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const REVIEW_FIELDS = [
  "signudoc_public_reference",
  "signudoc_completion_receipt",
] as const;
const [publicRef, receipt] = REVIEW_FIELDS;
const host = "https://api.hubapi.com";
const crm = "/crm/objects/2026-09";
const blocked = (message: string) => new TenantError("not_ready", message, 409);
type Config = { workspaceId: string; portalId: string; token: string };
export type Binding = { workspaceId: string; portalId: string };
export function deployment(): Config | null {
  const workspaceId = process.env.SIGNUDOC_HUBSPOT_WORKSPACE_ID?.trim(),
    portalId = process.env.SIGNUDOC_HUBSPOT_PORTAL_ID?.trim(),
    token = process.env.SIGNUDOC_HUBSPOT_SERVICE_KEY?.trim();
  return workspaceId &&
    portalId &&
    recordId.safeParse(portalId).success &&
    token
    ? { workspaceId, portalId, token }
    : null;
}
export type Deal = { name: string; reference: string; receipt: string };
export type Customer = { name: string; email: string };
export type Crm = {
  binding: Binding;
  account: () => Promise<void>;
  deal: (deal: string, contact: string) => Promise<Deal>;
  contact: (id: string) => Promise<Customer>;
  write: (id: string, reference: string, receipt: string) => Promise<void>;
};
const row = z.object({
  id: recordId,
  archived: z.literal(false),
  properties: z.record(z.string(), z.string().nullable()),
});
const associations = z.object({
  contacts: z.object({ results: z.array(z.object({ id: recordId })) }),
});
export function hubspot(config: Config, send: typeof fetch = fetch): Crm {
  async function api(path: string, properties?: Record<string, string>) {
    let res: Response;
    try {
      res = await send(host + path, {
        method: properties ? "PATCH" : "GET",
        headers: {
          authorization: "Bearer " + config.token,
          ...(properties ? { "content-type": "application/json" } : {}),
        },
        ...(properties ? { body: JSON.stringify({ properties }) } : {}),
        signal: AbortSignal.timeout(6000),
        cache: "no-store",
        redirect: "error",
      });
    } catch {
      throw blocked("HubSpot could not confirm the request.");
    }
    if (!res.ok)
      throw blocked(
        "HubSpot did not confirm the requested record or permissions.",
      );
    try {
      return (await res.json()) as unknown;
    } catch {
      throw blocked("HubSpot returned an unreadable record.");
    }
  }
  const valid = (v: string) => {
    if (!recordId.safeParse(v).success)
      throw blocked("Enter the numeric CRM record ID.");
    return v;
  };
  const exact = (json: unknown, id: string) => {
    const p = row.safeParse(json);
    if (!p.success || p.data.id !== id)
      throw blocked("HubSpot did not return the exact active record.");
    return p.data.properties;
  };
  return {
    binding: { workspaceId: config.workspaceId, portalId: config.portalId },
    async account() {
      const json = await api("/account-info/2026-09/details");
      const info = z
        .object({
          portalId: z.union([recordId, z.number().int().positive().safe()]),
        })
        .safeParse(json);
      if (
        !info.success ||
        String(info.data.portalId) !== valid(config.portalId)
      )
        throw blocked(
          "The credential does not verify the configured HubSpot account.",
        );
    },
    async deal(id, contact) {
      valid(contact);
      const json = await api(
        crm +
          "/deals/" +
          valid(id) +
          "?associations=contacts&properties=dealname," +
          REVIEW_FIELDS.join(","),
      );
      const p = exact(json, id),
        a = z.object({ associations }).safeParse(json);
      if (
        !a.success ||
        !a.data.associations.contacts.results.some((r) => r.id === contact)
      )
        throw blocked("The selected contact is not confirmed on this deal.");
      if (
        !p.dealname?.trim() ||
        p.dealname.trim().length > 160 ||
        !Object.hasOwn(p, publicRef) ||
        !Object.hasOwn(p, receipt)
      )
        throw blocked(
          "Verify the deal name and the two SignuDoc deal properties in HubSpot.",
        );
      return {
        name: p.dealname.trim(),
        reference: p[publicRef] ?? "",
        receipt: p[receipt] ?? "",
      };
    },
    async contact(id) {
      const p = exact(
        await api(
          crm +
            "/contacts/" +
            valid(id) +
            "?properties=firstname,lastname,email",
        ),
        id,
      );
      const name = [p.firstname?.trim(), p.lastname?.trim()]
          .filter(Boolean)
          .join(" "),
        email = emailSchema.safeParse(p.email);
      if (!name || name.length > 100 || !email.success)
        throw blocked(
          "The selected contact needs a name and a valid signing email.",
        );
      return { name, email: email.data };
    },
    async write(id, reference, proof) {
      exact(
        await api(crm + "/deals/" + valid(id), {
          [publicRef]: reference,
          [receipt]: proof,
        }),
        id,
      );
    },
  };
}
