import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { recordId } from "../hubspot/client.ts";
import {
  configured,
  createLinkedDraft,
  overview,
  review,
  writeback,
} from "../hubspot/deals.ts";
import {
  createLaunch,
  integrationDraft,
  withCredential,
} from "../dual-tenant/integration.ts";
import { requireTenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { domainResult, reading } from "./result.ts";
import type { WorkspaceAuthorize } from "./types.ts";

export function registerIntegrationTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  request: Request,
) {
  const change = { ...reading, readOnlyHint: false };
  const selection = {
    deal: recordId,
    contact: recordId,
    template: z.string().min(1).max(100),
  };
  server.registerTool(
    "read_hubspot_deals",
    {
      description:
        "Read configured HubSpot deals and eligible SignuDoc templates for the connected workspace.",
      inputSchema: z.strictObject({}),
      annotations: reading,
    },
    () =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return {
          ...(await overview(
            context,
            presence,
            configured(presence.workspace.id),
          )),
        };
      }),
  );
  server.registerTool(
    "review_hubspot_agreement",
    {
      description:
        "Preview the exact deal, associated contact and template before creating a linked draft.",
      inputSchema: z.strictObject(selection),
      annotations: reading,
    },
    (args) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        const crm = configured(presence.workspace.id);
        if (!crm)
          throw new TenantError(
            "not_ready",
            "HubSpot is not connected to this workspace.",
            409,
          );
        return { review: await review(context, presence, args, crm) };
      }),
  );
  server.registerTool(
    "prepare_hubspot_agreement",
    {
      description:
        "Create a deal-linked agreement draft from the exact HubSpot review digest.",
      inputSchema: z.strictObject({
        ...selection,
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        confirm: z.literal(true),
      }),
      annotations: change,
    },
    ({ deal, contact, template, digest }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("agreements:prepare");
        const crm = configured(presence.workspace.id);
        if (!crm)
          throw new TenantError(
            "not_ready",
            "HubSpot is not connected to this workspace.",
            409,
          );
        return {
          envelope: await createLinkedDraft(
            context,
            presence,
            { deal, contact, template },
            digest,
            crm,
          ),
        };
      }),
  );
  server.registerTool(
    "write_hubspot_completion",
    {
      description:
        "Write the verified agreement completion back to its linked HubSpot deal.",
      inputSchema: z.strictObject({ deal: recordId, confirm: z.literal(true) }),
      annotations: change,
    },
    ({ deal }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:operate");
        const crm = configured(presence.workspace.id);
        if (!crm)
          throw new TenantError(
            "not_ready",
            "HubSpot is not connected to this workspace.",
            409,
          );
        return { ...(await writeback(context, presence, deal, crm)) };
      }),
  );
  const embeddedGrant = () => {
    const credential = /^Bearer (sdi_[\w-]{43})$/.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!credential)
      throw new TenantError(
        "forbidden",
        "Use the template integration credential in this connector’s Authorization header.",
        403,
      );
    return credential;
  };
  server.registerTool(
    "create_integration_draft",
    {
      description:
        "Create a one-template application draft using the separate embedded integration bearer credential. Reuse requestKey on retries.",
      inputSchema: z.strictObject({
        requestKey: z.uuid(),
        title: z.string().min(1).max(200),
        name: z.string().min(1).max(160),
        email: z.email(),
      }),
      annotations: change,
    },
    (args) =>
      domainResult(async () => {
        const credential = embeddedGrant(),
          c = requireTenantContext();
        return {
          ...(await withCredential(
            c,
            credential,
            request.headers.get("origin"),
            (db, g) => integrationDraft(c, db, g, args),
          )),
        };
      }),
  );
  server.registerTool(
    "check_embedded_signing",
    {
      description:
        "Check launch eligibility of the named guest on an agreement created by this application’s template grant.",
      inputSchema: z.strictObject({ envelopeId: z.uuid() }),
      annotations: reading,
    },
    (args) =>
      domainResult(async () => {
        const credential = embeddedGrant(),
          c = requireTenantContext();
        return {
          ...(await withCredential(
            c,
            credential,
            request.headers.get("origin"),
            (db, g) => createLaunch(c, db, g, args, "preflight"),
          )),
        };
      }),
  );
  server.registerTool(
    "launch_embedded_signing",
    {
      description:
        "Create a short-lived, single-use private launch for the authenticated guest in the configured embedding app. Give the launch only to that guest’s session. The guest performs identity and consent.",
      inputSchema: z.strictObject({
        envelopeId: z.uuid(),
        confirm: z.literal(true),
      }),
      annotations: { ...change, idempotentHint: false },
    },
    ({ envelopeId }) =>
      domainResult(async () => {
        const credential = embeddedGrant(),
          c = requireTenantContext();
        return {
          ...(await withCredential(
            c,
            credential,
            request.headers.get("origin"),
            (db, g) => createLaunch(c, db, g, { envelopeId }, "launch"),
          )),
        };
      }),
  );
}
