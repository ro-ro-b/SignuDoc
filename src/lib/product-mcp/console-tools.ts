import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  readOverviewForActor,
  readFundingForActor,
  readListForActor,
} from "../dual-workspace/console.ts";
import { getEnterprisePolicy } from "../dual-workspace/enterprise-policy.ts";
import { readMainnetAgreementReview } from "../dual-tenant/mainnet-review.ts";
import {
  checkClaimForActor,
  claimFaucetForActor,
} from "../dual-workspace/faucet.ts";
import { domainResult, reading } from "./result.ts";
import type { WorkspaceAuthorize } from "./types.ts";

export function registerConsoleTools(
  server: McpServer,
  authorize: WorkspaceAuthorize,
  sandbox: boolean,
  agreements = true,
) {
  if (sandbox) {
    server.registerTool(
      "claim_sandbox_funds",
      {
        description:
          "Claim the exact available test allowance for this organization. Confirm the operation and base-unit amount with the owner. Read funding history after uncertainty.",
        inputSchema: z.strictObject({
          organizationId: z.string().regex(/^[a-f0-9]{24}$/),
          amount: z.string().regex(/^[1-9][0-9]{0,77}$/),
          confirm: z.literal(true),
        }),
        annotations: { ...reading, readOnlyHint: false, idempotentHint: false },
      },
      (args) =>
        domainResult(async () => {
          const { context, presence } = await authorize("workspace:operate");
          return {
            ...(await claimFaucetForActor(context.workspace, presence, args)),
          };
        }),
    );
    server.registerTool(
      "check_sandbox_claim",
      {
        description:
          "Reconcile an existing claim with the Sandbox faucet and balance. This submits no new claim.",
        inputSchema: z.strictObject({
          claimId: z.string().regex(/^claim_[a-f0-9]{24}$/),
        }),
        annotations: { ...reading, readOnlyHint: false },
      },
      (args) =>
        domainResult(async () => {
          const { context, presence } = await authorize("workspace:operate");
          return {
            ...(await checkClaimForActor(context.workspace, presence, args)),
          };
        }),
    );
  }
  if (agreements)
    server.registerTool(
      "review_agreement_network_actions",
      {
        description:
          "Review the exact draft, its recipients, planned network actions and blockers. The owner approves any real fee in the workspace.",
        inputSchema: z.strictObject({ agreementId: z.uuid() }),
        annotations: reading,
      },
      ({ agreementId }) =>
        domainResult(async () => {
          const { context, presence } = await authorize("workspace:read");
          return {
            review: await readMainnetAgreementReview(
              context,
              presence,
              agreementId,
            ),
          };
        }),
    );
  server.registerTool(
    "read_workspace_console",
    {
      description:
        "Read the workspace dashboard, live network balance and permissions, recent activity, objects, or native templates from the workspace's own Dual organization.",
      inputSchema: z.strictObject({
        section: z.enum([
          "overview",
          "funding",
          "activity",
          "objects",
          "templates",
        ]),
      }),
      annotations: reading,
    },
    ({ section }) =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        if (section === "overview")
          return {
            overview: await readOverviewForActor(context.workspace, presence),
          };
        if (section === "funding")
          return {
            funding: await readFundingForActor(context.workspace, presence),
          };
        return {
          list: await readListForActor(context.workspace, presence, section),
        };
      }),
  );
  server.registerTool(
    "read_enterprise_policy",
    {
      description:
        "Inspect enterprise sign-in availability and the workspace’s current membership bindings. Identity-provider setup and policy authorization use the owner interface.",
      inputSchema: z.strictObject({}),
      annotations: reading,
    },
    () =>
      domainResult(async () => {
        const { context, presence } = await authorize("workspace:read");
        return { ...(await getEnterprisePolicy(context, presence)) };
      }),
  );
}
