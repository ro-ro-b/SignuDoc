import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { signuDocAppAllowsPath, type SignuDocApp } from "../signudoc-app.ts";
import { reviewCapabilities } from "./review-capabilities.ts";
import { hostedReviewerToolNames } from "./hosted-reviewer-tools.ts";
import { reading, result } from "./result.ts";

const journeys = {
  documents: [
    "/workspace/issue",
    "Issue a PDF, PNG or JPEG from an eligible Sandbox workspace with the documents:issue permission. SignuDoc derives the issuer from the workspace. Choose the signed purpose: student transcript, artwork approval, rental condition, construction inspection, image licence, insurance claim, product recall or art certificate. For an original that stays with the issuer, issue a proof using the SHA-256 of the exact file and share the file with the returned verifier URL. The optional documentType labels the issuance and defaults to other. Anyone can check the issued copy locally in the public verifier or submit its reference and SHA-256 to the anonymous MCP verification tool. Version 3 receipts require both NIST FIPS 204 ML-DSA-65 and ECDSA P-256 signatures and a matching Dual Sandbox issuance record. Earlier receipts verify with their original ECDSA P-256 signature. Read the file match, issuer identity and document status separately. Use documents:manage to replace a status-enabled document with another issued copy or to withdraw it. A demo or changed file never provides a verified organization identity.",
  ],
  workspace: [
    "/workspace",
    "Open the workspace dashboard. An owner grants an agent selected permissions under More → Agent access.",
  ],
  connect: [
    "/workspace/agent-access",
    "The signed-in owner creates or revokes a scoped connection. Set its bearer token in the MCP client’s secret configuration.",
  ],
  onboarding: [
    "/workspace/start",
    "A person creates or joins an organization, verifies their email and chooses their workspace.",
  ],
  agreements: [
    "/workspace/agreements",
    "Prepare, record, send, monitor, correct, amend or withdraw an agreement. The workspace shows the current version and exact available actions.",
  ],
  templates: [
    "/workspace/agreements/templates",
    "Use a saved signing layout, guest order and approval rules. A connected client that handles automatic pickup watches one template through list_agent_draft_requests and fulfils its assigned request IDs. The owner's workspace opens each requested draft for review.",
  ],
  signer: [
    "/electronic-signatures",
    "A named guest uses their own private invitation, verifies identity and gives consent. The sender connector cannot sign for them.",
  ],
  sample: [
    "/quote/sample",
    "Sign the fictional A$1,250 QS-1048 in your browser and compare it with the changed A$1,850 copy.",
  ],
  proof: [
    "/verify/tenant",
    "Open the .signudoc verification bundle in the public verifier, or add the holder receipt before choosing the sealed PDF. Check the PDF seal and the corresponding agreement record on Dual separately. The result names the seal algorithm, including NIST FIPS 204 ML-DSA-65 and legacy RSA. Read the agreement's version status before relying on its terms. The local connector can verify files from an authorized document folder.",
  ],
  archive: [
    "/workspace/proof-and-recovery",
    "Archive an encrypted agreement to IPFS and recover with the owner key, including from Filebase when configured. Keep the key on the owner’s device.",
  ],
  costs: [
    "/workspace/costs",
    "Inspect fee estimates and completed examples. The network rate and exact action receipt tools can read live costs.",
  ],
  network: [
    "/workspace/mainnet",
    "Review the signing network and organization. A person approves real fees on the selected installation.",
  ],
  contracts: [
    "/workspace/contracts",
    "Search signed contracts, obligations and renewals.",
  ],
  negotiations: [
    "/workspace/negotiations",
    "Open work orders, exchange terms and review exact counterpart decisions.",
  ],
  bulk: [
    "/workspace/bulk-send",
    "Review a batch, validate each row and inspect dispatch results.",
  ],
  intake: [
    "/workspace/intake",
    "Manage intake forms, review submissions and their native receipts.",
  ],
  governance: [
    "/workspace/team",
    "Manage membership, named approvals and delegation. Each human decision stays with its named actor.",
  ],
  retention: [
    "/workspace/retention",
    "Review the document retention period and the authorized policy.",
  ],
  funding: [
    "/workspace/funding",
    "Inspect the workspace balance, network activity and any Sandbox faucet allowance.",
  ],
  events: [
    "/workspace/verified-events",
    "Manage completion subscriptions, inspect deliveries and reconcile signed events.",
  ],
  integrations: [
    "/workspace/integrations",
    "Grant one template to an embedding application, then prepare drafts and launch its guest flow with an application credential.",
  ],
  crm: [
    "/workspace/hubspot",
    "Link a deal and contact to a template, compare the review digest, then write back completion.",
  ],
  work: [
    "/workspace/agent-access",
    "Use preview_work_plan with your own checks and cited facts to see what passes, needs attention or lacks evidence. Supply revised facts to try a what-if. Connect with workspace:read and verify the citations separately.",
  ],
  freight: [
    "/workspace/agent-access",
    "Use preview_freight_review with your shipment and rate CSVs in AUD. Connect with workspace:read. Supply a dated rate revision to see which charges and totals would change.",
  ],
  jobs: [
    "/workspace/agent-jobs",
    "Issue buyer briefs, review signed quotes and deliveries, accept work and check receipts. The independently operated seller uses its own key.",
  ],
  enterprise: [
    "/workspace/enterprise",
    "The organization’s identity provider performs enterprise authentication. Console passwords are managed through Console access.",
  ],
  repeat: [
    "/workspace/agent-jobs",
    "Read an existing repeat order or revoke its approval. The owner reviews the named seller, price limit, delivery date and expiry before creating a new spending authority.",
  ],
  notarization: [
    "/workspace/notarization",
    "The test notarization workflow is available only to configured Sandbox workspaces and their authorized participants.",
  ],
  classic: [
    "/dashboard",
    "Self-hosted SignuDoc’s separate account has its own address book, envelopes, templates, reports and administrator settings. Its browser sign-in is separate from a Dual workspace grant.",
  ],
} as const;
const topics = Object.keys(journeys) as (keyof typeof journeys)[];
const jobReviewTools = ["get_agent_work_queue", "verify_agent_delivery"];
const suggestedTools: Partial<Record<keyof typeof journeys, string[]>> = {
  documents: ["issue_document_proof", "issue_document", "resume_document_issuance", "replace_issued_document", "withdraw_issued_document", "list_issued_documents", "read_issued_document", "verify_issued_document"],
  workspace: [
    "get_connection_identity",
    "read_workspace_console",
    "list_workspace_agreements",
  ],
  connect: ["get_connection_identity"],
  agreements: [
    "list_workspace_agreements",
    "create_document_draft",
    "create_agreement_draft",
    "get_draft_fields",
    "update_draft_recipient",
    "review_agreement_network_actions",
    "record_agreement",
    "send_agreement",
    "get_workspace_agreement",
  ],
  templates: [
    "list_agent_draft_requests",
    "fulfil_agent_draft_request",
    "list_agreement_templates",
    "create_draft_from_template",
    "save_agreement_template",
  ],
  proof: ["read_public_object", "confirm_holder_receipt", "read_action_fees"],
  archive: [
    "get_agreement_archive",
    "archive_agreement",
    "get_archive_recovery",
  ],
  costs: [
    "review_agreement_network_actions",
    "read_network_fee_rate",
    "read_action_fees",
  ],
  network: [
    "get_connection_identity",
    "read_workspace_console",
    "review_agreement_network_actions",
  ],
  contracts: [
    "list_contracts",
    "get_contract",
    "open_contract_item",
    "prepare_contract_successor",
  ],
  negotiations: [
    "list_negotiations",
    "open_negotiation",
    "get_negotiation",
    "prepare_negotiated_agreement",
  ],
  bulk: [
    "create_bulk_agreement_plan",
    "get_bulk_agreement_plan",
    "authorize_bulk_agreement_plan",
    "advance_bulk_agreement_row",
  ],
  intake: [
    "list_intake_forms",
    "create_intake_form",
    "convert_intake_application",
  ],
  governance: [
    "get_workspace_team",
    "list_agreement_approvers",
    "get_reminder_delegation",
  ],
  retention: ["get_workspace_retention", "change_workspace_retention"],
  funding: ["read_workspace_console"],
  events: [
    "get_verified_event_delivery",
    "scan_verified_events",
    "replay_verified_event",
  ],
  integrations: [
    "create_integration_draft",
    "check_embedded_signing",
    "launch_embedded_signing",
  ],
  crm: [
    "read_hubspot_deals",
    "review_hubspot_agreement",
    "prepare_hubspot_agreement",
    "write_hubspot_completion",
  ],
  work: ["preview_work_plan"],
  freight: ["preview_freight_review"],
  jobs: [
    "prepare_quote_request",
    "issue_agent_job",
    "list_agent_jobs",
    "read_agent_job",
    "decide_agent_job",
    "record_agent_acceptance_proof",
  ],
  repeat: ["read_repeat_orders"],
  enterprise: ["read_enterprise_policy"],
};
export function registerGuide(
  server: McpServer,
  origin: string,
  network: WorkspaceNetwork,
  app: SignuDocApp | null = null,
  hostedJobs = false,
) {
  const agreements = app === null || app === "agreements";
  const reviews = reviewCapabilities(app, network);
  const savedReviewPaths = {
    work: "/workspace/agent-reviews",
    freight: "/workspace/agent-reviews/freight",
  } as const;
  function path(topic: keyof typeof journeys) {
    return reviews.savedReviews && (topic === "work" || topic === "freight")
      ? savedReviewPaths[topic]
      : journeys[topic][0];
  }
  function reviewInstructions(topic: keyof typeof journeys) {
    if (topic === "jobs" && reviews.jobs) {
      const tools =
        " Use get_agent_work_queue to find open questions, decisions and deadlines. Use verify_agent_delivery to check an exact signed delivery and receive evidence metadata.";
      const saved = reviews.savedReviews
        ? " Open Work to review evidence privately before requesting a delivery."
        : "";
      const assigned = hostedJobs
        ? " For an unpaid assigned job, the buyer lists approved reviewers and dispatches through SignuDoc. The reviewer lists their assigned jobs, claims one and submits the structured delivery. SignuDoc signs with a key dedicated to that job. The buyer verifies the delivery with verify_agent_delivery."
        : "";
      return journeys.jobs[1] + tools + saved + assigned;
    }
    if (reviews.savedReviews && topic === "work")
      return (
        journeys.work[1] + " Open Work to save a private case and review its history."
      );
    if (reviews.savedReviews && topic === "freight")
      return (
        journeys.freight[1] +
        " Open Freight reviews to save a batch, compare earlier reviews or start a weekly watch."
      );
    return journeys[topic][1];
  }
  const activeTopics = topics.filter(
    (topic) =>
      (topic !== "documents" || network === "sandbox") &&
      ((topic !== "work" && topic !== "freight") || reviews.previews) &&
      signuDocAppAllowsPath(app, path(topic), network) &&
      (agreements || !["archive", "proof", "signer"].includes(topic)) &&
      (agreements || topic !== "funding" || network === "sandbox"),
  );
  server.registerTool(
    "get_signudoc_guide",
    {
      description:
        "Discover SignuDoc workflows, installation and access requirements. Follow the URL where a human identity, device key or administrator is required. Use tools/list for executable agent operations.",
      inputSchema: z.strictObject({ topic: z.enum(topics).optional() }),
      annotations: reading,
    },
    ({ topic }) =>
      result({
        installation: origin,
        network,
        connector: origin + "/api/mcp",
        nativeConnector: origin + "/api/mcp/connect",
        manageAccess: origin + "/workspace/agent-access",
        workflows: activeTopics
          .filter((key) => !topic || key === topic)
          .map((key) => ({
            topic: key,
            url: origin + path(key),
            instructions:
              app && key === "workspace"
                ? "Open the workspace dashboard. The owner grants selected permissions in Agent access."
                : !agreements && key === "governance"
                  ? "Manage workspace membership. Each human decision stays with its named actor."
                  : reviewInstructions(key),
            ...(reviews.savedReviews && key === "work"
              ? { related: { jobs: origin + path("jobs") } }
              : {}),
            ...(reviews.savedReviews && key === "jobs"
              ? { related: { work: origin + path("work") } }
              : {}),
            suggestedTools:
              !agreements && key === "workspace"
                ? ["get_connection_identity", "read_workspace_console"]
                : !agreements && key === "governance"
                  ? []
                  : key === "jobs" && reviews.jobs
                    ? [...jobReviewTools, ...(suggestedTools.jobs ?? []), ...(hostedJobs ? hostedReviewerToolNames : [])]
                    : (suggestedTools[key] ?? []),
          })),
      }),
  );
}
