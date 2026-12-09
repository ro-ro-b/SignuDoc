import { z } from "zod";
import {
  changeContractItem,
  checkContractItem,
  openContractItem,
} from "../dual-contracts/items.ts";
import {
  proveContract,
  readContractRegister,
  readContractView,
} from "../dual-contracts/register.ts";
import { createContractSuccessor } from "../dual-contracts/successors.ts";
import { isReplacementQuoteTotal } from "../dual-contracts/quote-amendment-terms.ts";
import { proveSender } from "../dual-tenant/authority.ts";
import {
  advanceBulkSendBatch,
  cancelBulkSendBatch,
  createBulkSendBatch,
  readBulkSendBatch,
  type BulkSendView,
} from "../dual-tenant/bulk-send.ts";
import {
  convertIntake,
  createIntake,
  intakeWorkspace,
  publishIntake,
  revokeIntake,
} from "../dual-tenant/intake.ts";
import {
  chooseWorkspaceRetention,
  readWorkspaceRetention,
} from "../dual-workspace/retention.ts";
import { readTeamForOwner } from "../dual-workspace/team.ts";
import {
  changeWorkOrder,
  listWorkOrders,
  openWorkOrder,
  workOrderView,
  workOrderPdf,
} from "../negotiations/work-orders.ts";
import { byteRange, fileChunk } from "./workspace-files.ts";
import { envelopeTitleSchema } from "../schemas/common.ts";
import { deliveryHistory, replay, scan } from "../verified-events/outbox.ts";
import {
  manageSubscription,
  registry,
  subscriptionViews,
} from "../verified-events/subscriptions.ts";
import {
  asOwnerViewer,
  command,
  confirmed,
  digest,
  guest,
  id,
  params,
  type WorkspaceRegistrar,
} from "./workspace-command.ts";

const read = "workspace:read",
  prepare = "agreements:prepare",
  operate = "workspace:operate";
const bulk = { sandboxPage: "/workspace/bulk-send" },
  intake = { sandboxPage: "/workspace/intake" };
const contract = {
  sandboxPage: ({ agreementId }: { agreementId: string }) =>
    `/workspace/contracts/${agreementId}`,
};
const negotiation = {
  sandboxPage: ({ orderId }: { orderId: string }) =>
    `/workspace/negotiations/${orderId}`,
};
const webhook = { sandboxPage: "/workspace/verified-events" };
const agreement = { agreementId: id };
const date = z.iso.date(),
  version = z.number().int().min(1);
const clauses = z
  .array(
    z.strictObject({
      title: z.string().trim().min(1).max(100),
      text: z.string().trim().min(1).max(1600),
    }),
  )
  .min(1)
  .max(8);
const reviewedVersion = {
  orderId: id,
  revision: version,
  digest,
  confirm: confirmed,
};

function batchSummary(batch: BulkSendView) {
  const { native, ...status } = batch;
  return {
    ...status,
    receipt: native && {
      objectId: native.objectId,
      actionId: native.actionId,
      nonce: native.nonce,
      stateHash: native.stateHash,
    },
  };
}

export function registerWorkspaceWorkflows(register: WorkspaceRegistrar) {
  register(
    "create_bulk_agreement_plan",
    operate,
    "Save one immutable plan for 2–10 agreements from the same template. Confirm every row and the signing deadline. Authorizing and sending each row are separate operations.",
    command({
      templateId: id,
      expiresInDays: z.number().int().min(1).max(60),
      rows: z
        .array(
          z.strictObject({
            title: envelopeTitleSchema,
            guests: z.array(guest).min(1).max(10),
          }),
        )
        .min(2)
        .max(10),
      confirm: confirmed,
    }),
    async ({ context, presence }, { requestId, ...plan }) =>
      batchSummary(
        await createBulkSendBatch(context, presence, {
          ...plan,
          idempotencyKey: requestId,
        }),
      ),
  );
  register(
    "get_bulk_agreement_plan",
    read,
    "Read the batch's verified authorization, next row, dispatch status and any held result.",
    params({ batchId: id }),
    async ({ context, presence }, { batchId }) =>
      batchSummary(await readBulkSendBatch(context, presence, batchId)),
  );
  register(
    "authorize_bulk_agreement_plan",
    operate,
    "Authorize the exact saved batch on Dual Sandbox.",
    command({ batchId: id, confirm: confirmed }),
    async ({ context, presence }, { batchId }) =>
      batchSummary(
        await advanceBulkSendBatch(context, presence, batchId, "authorize"),
      ),
    bulk,
  );
  register(
    "advance_bulk_agreement_row",
    operate,
    "Prepare or send only the reviewed next row. Send may record that agreement and deliver guest email. A changed row or an uncertain dispatch stops progress.",
    command({
      batchId: id,
      position: z.number().int().min(1).max(10),
      action: z.enum(["prepare", "send"]),
      confirm: confirmed,
    }),
    async ({ context, presence }, { batchId, action, position }) =>
      batchSummary(
        await advanceBulkSendBatch(
          context,
          presence,
          batchId,
          action,
          undefined,
          position,
        ),
      ),
    bulk,
  );
  register(
    "cancel_bulk_agreement_plan",
    operate,
    "Cancel an untouched or otherwise eligible bulk plan after reviewing its current dispatch state.",
    command({ batchId: id, confirm: confirmed }),
    async ({ context, presence }, { batchId, confirm }) =>
      batchSummary(
        await cancelBulkSendBatch(context, presence, batchId, confirm),
      ),
    { ...bulk, destructive: true },
  );

  register(
    "list_intake_forms",
    read,
    "Read workspace form status, eligible templates and submitted applications. Public intake capabilities stay in the workspace.",
    params({}),
    async ({ context, presence }) => {
      const value = await intakeWorkspace(context, presence);
      return {
        templates: value.templates,
        forms: value.forms.map((f) => ({
          id: f.id,
          title: f.title,
          expiresAt: f.expiresAt,
          expired: f.expired,
          revokeRequested: f.revokeRequested,
          publicationSubmitted: f.publicationSubmitted,
          objectId: f.objectId,
          revocationAction: f.revocationAction,
        })),
        applications: value.applications,
      };
    },
  );
  register(
    "create_intake_form",
    operate,
    "Publish a request form for an eligible one-role template. Return the exact policy receipt. The workspace owner shares its public form.",
    command({
      templateId: id,
      title: z.string().trim().min(1).max(120),
      expiresInDays: z.number().int().min(1).max(60),
      confirm: confirmed,
    }),
    async ({ context, presence }, { requestId, ...fields }) => {
      const form = await createIntake(context, presence, {
        ...fields,
        requestKey: requestId,
      });
      return {
        formId: form.id,
        objectId: form.objectId,
        actionId: form.actionId,
      };
    },
    intake,
  );
  register(
    "manage_intake_form",
    operate,
    "Finish the same saved publication or revoke one form after confirmation.",
    command({
      formId: id,
      action: z.enum(["publish", "revoke"]),
      confirm: confirmed,
    }),
    async ({ context, presence }, { formId, action }) => {
      const value =
        action === "publish"
          ? await publishIntake(context, presence, formId)
          : await revokeIntake(context, presence, formId);
      return { formId, objectId: value.objectId, actionId: value.actionId };
    },
    { ...intake, destructive: true },
  );
  register(
    "convert_intake_application",
    operate,
    "Approve one submitted application and prepare its linked agreement draft after verifying the form and acceptance on Dual.",
    command({ formId: id, applicationId: id, confirm: confirmed }),
    async ({ context, presence }, { formId, applicationId, confirm }) => {
      const converted = await convertIntake(context, presence, formId, {
        requestId: applicationId,
        confirm,
      });
      return {
        agreementId: converted.envelopeId,
        acceptanceObject: converted.origin.acceptance_object,
        acceptanceAction: converted.origin.acceptance_action,
      };
    },
    intake,
  );

  register(
    "list_contracts",
    read,
    "Search completed published agreements and upcoming obligations or renewals by title or exact reference.",
    params({ query: z.string().trim().max(160).optional() }),
    async ({ context, presence }, { query }) => ({
      register: await readContractRegister(
        context.database,
        presence.workspace.id,
        query ?? null,
      ),
    }),
  );
  register(
    "get_contract",
    read,
    "Read a completed contract, related versions, due items and cached proof. Set verify to verify the sealed document and its Dual records afresh.",
    params({ ...agreement, verify: z.boolean().default(false) }),
    async ({ context, presence }, { agreementId, verify }) => {
      const proof = verify
        ? await proveContract(context, presence.workspace.id, agreementId)
        : undefined;
      const view = await readContractView(
        context.database,
        presence.workspace.id,
        agreementId,
        true,
        context.storage,
      );
      return {
        agreement: view.agreement,
        items: view.items,
        versions: view.versions,
        successorRecipients: view.successorRecipients,
        lastProof: view.proof,
        proof,
      };
    },
  );
  register(
    "prepare_contract_successor",
    prepare,
    "Prepare a linked amendment or renewal for the completed contract. Supply its PDF hash and original recipients. For a price-only quote amendment, set replacementQuoteTotal (including its currency) and omit terms.",
    command({
      ...agreement,
      kind: z.enum(["amendment", "renewal"]),
      effective: date,
      ends: z.union([date, z.literal("")]),
      terms: z.string().trim().max(4000).default(""),
      replacementQuoteTotal: z.string().refine(isReplacementQuoteTotal).optional(),
      guests: z.array(guest).min(1).max(10),
      finalSha256: digest,
      confirm: confirmed,
    }),
    async ({ context, presence }, { agreementId, ...input }) => {
      const successor = await createContractSuccessor(
        context,
        presence,
        agreementId,
        input,
      );
      return { predecessorId: agreementId, agreementId: successor.envelopeId };
    },
  );
  register(
    "open_contract_item",
    operate,
    "Record an obligation or renewal against this exact completed contract with a title and due date.",
    command({
      ...agreement,
      kind: z.enum(["obligation", "renewal"]),
      title: envelopeTitleSchema,
      dueOn: date,
      confirm: confirmed,
    }),
    async ({ context, presence }, { agreementId, ...input }) =>
      openContractItem(context, presence, agreementId, input),
    contract,
  );
  register(
    "reschedule_contract_item",
    operate,
    "Reschedule one obligation at its current confirmed revision.",
    command({
      ...agreement,
      itemId: id,
      expectedRevision: version,
      dueOn: date,
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { agreementId, itemId, dueOn, expectedRevision, confirm },
    ) => ({
      itemId,
      settlement: await changeContractItem(
        context,
        presence,
        agreementId,
        itemId,
        { transition: "rescheduled", dueOn, expectedRevision, confirm },
      ),
    }),
    contract,
  );
  register(
    "close_contract_item",
    operate,
    "Close one obligation or renewal at the expected revision.",
    command({
      ...agreement,
      itemId: id,
      expectedRevision: version,
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { agreementId, itemId, expectedRevision, confirm },
    ) => ({
      itemId,
      settlement: await changeContractItem(
        context,
        presence,
        agreementId,
        itemId,
        { transition: "closed", expectedRevision, confirm },
      ),
    }),
    { ...contract, destructive: true },
  );
  register(
    "check_contract_item",
    read,
    "Reconcile an already submitted item change against Dual without dispatching another change.",
    params({ ...agreement, itemId: id }),
    async ({ context, presence }, { agreementId, itemId }) => ({
      itemId,
      settlement: await checkContractItem(
        context,
        presence,
        agreementId,
        itemId,
      ),
    }),
  );

  register(
    "list_negotiations",
    read,
    "List this owner’s work orders with revision and verification status.",
    params({}),
    async (owner) => ({
      negotiations: await listWorkOrders(owner.context, asOwnerViewer(owner)),
    }),
  );
  register(
    "get_negotiation",
    read,
    "Read a work order, clauses, verified version chain, guest and named counterpart.",
    params({ orderId: id }),
    async (owner, { orderId }) => ({
      negotiation: await workOrderView(
        owner.context,
        asOwnerViewer(owner),
        orderId,
      ),
    }),
  );
  register(
    "read_negotiation_pdf",
    read,
    "Verify the work order's version chain through this revision and read the exact version PDF in bounded base64 chunks.",
    params({ orderId: id, revision: version, ...byteRange }),
    async (owner, { orderId, revision, offset, length }) => {
      const bytes = await workOrderPdf(
        owner.context,
        asOwnerViewer(owner),
        orderId,
        revision,
      );
      return {
        orderId,
        revision,
        contentType: "application/pdf",
        ...fileChunk(bytes, offset, length),
      };
    },
  );
  register(
    "open_negotiation",
    operate,
    "Open a work order with a named existing member as counterpart, one signing guest and the reviewed clauses.",
    command({
      title: z.string().trim().min(1).max(100),
      counterpartWalletId: z.string().min(1).max(128),
      guest,
      clauses,
      reuseFrom: id.optional(),
      confirm: confirmed,
    }),
    async (
      { context, presence },
      { requestId, title, counterpartWalletId, guest, clauses, reuseFrom },
    ) => ({
      orderId: await openWorkOrder(context, presence, {
        action: "open",
        id: requestId,
        title,
        counterpart: counterpartWalletId,
        guest,
        clauses,
        reuseFrom,
      }),
    }),
    { sandboxPage: "/workspace/negotiations" },
  );
  register(
    "accept_negotiation_proposal",
    operate,
    "Accept the named counterpart’s proposal only at its verified revision and terms digest.",
    command(reviewedVersion),
    async ({ context, presence }, { orderId, requestId, revision, digest }) => {
      await changeWorkOrder(context, presence, orderId, {
        action: "accept",
        requestId,
        revision,
        digest,
      });
      return { orderId, reviewedRevision: revision };
    },
    negotiation,
  );
  register(
    "resume_negotiation",
    operate,
    "Reconcile the saved submission for this exact work-order revision.",
    command(reviewedVersion),
    async ({ context, presence }, { orderId, revision, digest }) => {
      await changeWorkOrder(context, presence, orderId, {
        action: "resume",
        revision,
        digest,
      });
      return { orderId, reviewedRevision: revision };
    },
    negotiation,
  );
  register(
    "prepare_negotiated_agreement",
    prepare,
    "Produce a linked signing draft from the exact accepted and verified terms.",
    command(reviewedVersion),
    async (owner, { orderId, revision, digest }) => {
      await changeWorkOrder(owner.context, owner.presence, orderId, {
        action: "generate",
        revision,
        digest,
      });
      return {
        orderId,
        agreementId: (
          await workOrderView(owner.context, asOwnerViewer(owner), orderId)
        ).draftId,
      };
    },
  );

  register(
    "get_workspace_team",
    read,
    "Read current workspace members and invitation status. New teammate invitations use the workspace's human-verified invitation form.",
    params({}),
    async ({ context, presence }) => ({
      team: await readTeamForOwner(context.workspace, presence),
      invitationPage: "/workspace/team",
    }),
  );
  register(
    "get_workspace_retention",
    read,
    "Read the document retention period, grace period, version and evidence of the current policy.",
    params({}),
    async ({ context, presence }) => ({
      retention: await readWorkspaceRetention(context.workspace, presence),
    }),
  );
  register(
    "change_workspace_retention",
    operate,
    "Set the workspace document retention policy. The owner must confirm the current policy version and when eligible documents can be deleted.",
    command({
      periodDays: z.union([
        z.literal(90),
        z.literal(365),
        z.literal(1095),
        z.literal(2555),
        z.null(),
      ]),
      version: z.number().int().nonnegative(),
      confirm: confirmed,
    }),
    async ({ context, presence }, { periodDays, version, confirm }) =>
      chooseWorkspaceRetention(context.workspace, presence, {
        periodDays,
        version,
        confirm,
      }),
    { sandboxPage: "/workspace/retention", destructive: true },
  );
  register(
    "get_verified_event_delivery",
    read,
    "Read registered webhook destination names, subscription receipts and completion delivery state. Receiver secrets stay with the installation.",
    params({}),
    async ({ context, presence }) => {
      let destinations: ReturnType<typeof registry> = [],
        registryAvailable = true;
      try {
        destinations = registry();
      } catch {
        registryAvailable = false;
      }
      const [subscriptions, deliveries] = await Promise.all([
        subscriptionViews(context, presence, destinations),
        deliveryHistory(context, presence),
      ]);
      return {
        registryAvailable,
        destinations: destinations.map(({ id, label }) => ({ id, label })),
        subscriptions,
        deliveries: deliveries.map(
          ({
            id,
            subscription,
            eventId,
            envelopeId,
            state,
            attempts,
            lastStatus,
            publishedAt,
            acknowledgedAt,
            completion,
          }) => ({
            id,
            subscription,
            eventId,
            envelopeId,
            state,
            attempts,
            lastStatus,
            publishedAt,
            acknowledgedAt,
            completion,
          }),
        ),
      };
    },
  );
  register(
    "authorize_verified_event_delivery",
    operate,
    "Authorize a registered webhook destination by its configured ID. SignuDoc accepts only operator-registered destinations.",
    command({ destination: z.string().min(1).max(48), confirm: confirmed }),
    async ({ context, presence }, { requestId, destination }) => {
      await manageSubscription(
        context,
        presence,
        { action: "authorize", id: requestId, destination },
        registry(),
      );
      return { subscriptionId: requestId };
    },
    webhook,
  );
  register(
    "revoke_verified_event_delivery",
    operate,
    "Revoke one completion-event subscription after explicit confirmation.",
    command({ subscriptionId: id, confirm: confirmed }),
    async ({ context, presence }, { subscriptionId }) => {
      await manageSubscription(
        context,
        presence,
        { action: "revoke", id: subscriptionId },
        [],
      );
      return { subscriptionId };
    },
    { ...webhook, destructive: true },
  );
  register(
    "scan_verified_events",
    operate,
    "Scan this workspace for due completion events and deliver through its verified, active subscriptions.",
    command({ confirm: confirmed }),
    async ({ context, presence }) => {
      await proveSender(context, presence);
      await scan(context, presence.workspace.id, registry());
      return { checked: true };
    },
    webhook,
  );
  register(
    "replay_verified_event",
    operate,
    "Replay exactly one saved delivery to its authorized subscription after reviewing its delivery history.",
    command({ deliveryId: id, subscriptionId: id, confirm: confirmed }),
    async ({ context, presence }, { deliveryId, subscriptionId }) => ({
      outcome: await replay(
        context,
        presence,
        deliveryId,
        subscriptionId,
        registry(),
      ),
    }),
    webhook,
  );
}
