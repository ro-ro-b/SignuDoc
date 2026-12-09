import { createContractSuccessor } from "@/lib/dual-contracts/successors";
import {
  changeContractItem,
  checkContractItem,
  openContractItem,
} from "@/lib/dual-contracts/items";
import { proveContract, readContractView } from "@/lib/dual-contracts/register";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
  type MainnetFeeScope,
} from "@/lib/dual-tenant/mainnet-authority";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";

// One signed agreement of the register, its proof, and its obligations and
// renewals.
//   GET            its details and items, from this app's own records
//   GET ?proof=1   the same, and its proof now: the published record, the
//                  sealed PDF's SHA-256 and Dual's public routes read afresh
//                  for the agreement and each settled item. Owner and
//                  teammates alike; nothing is written to Dual.
//
// The owner's changes, each recorded once on Dual with their own account,
// only after Dual proves them the organization's owner and proves the
// agreement exactly:
//   {"action": "open", "kind": "obligation" | "renewal", "title": "…",
//    "dueOn": "YYYY-MM-DD", "requestId": "<uuid>", "confirm": true}
//   {"action": "reschedule", "itemId": "…", "dueOn": "YYYY-MM-DD",
//    "expectedRevision": n, "confirm": true}
//   {"action": "close", "itemId": "…", "expectedRevision": n, "confirm": true}
//   {"action": "check", "itemId": "…"}   reads a change already sent back
//                                         from Dual; never sends anything

// Proving and recording read Dual back for a little while.
export const maxDuration = 60;

type RouteContext = { params: Promise<{ id: string }> };

const FIELDS: Record<string, readonly string[]> = {
  successor: [
    "action",
    "kind",
    "requestId",
    "confirm",
    "effective",
    "ends",
    "terms",
    "replacementQuoteTotal",
    "guests",
    "finalSha256",
  ],
  check: ["action", "itemId"],
  close: ["action", "confirm", "expectedRevision", "itemId", "mainnetReviewSha256"],
  open: ["action", "confirm", "dueOn", "kind", "requestId", "title", "mainnetReviewSha256"],
  reschedule: ["action", "confirm", "dueOn", "expectedRevision", "itemId", "mainnetReviewSha256"],
};

function operationScope(
  presence: { session: { row: { walletId: string | null } }; workspace: { id: string; organizationId: string; walletAddress: string | null } },
): MainnetFeeScope {
  if (!presence.session.row.walletId || !presence.workspace.walletAddress)
    throw new TenantError("forbidden", "Dual did not confirm this workspace owner.", 403);
  return {
    workspaceId: presence.workspace.id,
    organizationId: presence.workspace.organizationId,
    ownerAddress: presence.workspace.walletAddress,
    walletId: presence.session.row.walletId,
  };
}

function operationIntent(id: string, body: Record<string, unknown>) {
  const { confirm: _, mainnetReviewSha256: __, ...intent } = body;
  void _;
  void __;
  return { agreementId: id, ...intent };
}

export async function GET(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;
  const prove = new URL(request.url).searchParams.get("proof") === "1";

  return tenantRead(request, {
    category: prove ? "dual_contract_proof" : "dual_contract_view",
    limits: prove ? { read: 20 } : undefined,
    run: async ({ context, presence }) => {
      const proof = prove
        ? await proveContract(context, presence.workspace.id, id)
        : null;

      return {
        ...(proof ? { proof } : {}),
        view: await readContractView(
          context.database,
          presence.workspace.id,
          id,
          presence.role === "owner",
          context.storage,
        ),
      };
    },
  });
}

export async function POST(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantWrite(request, {
    category: "dual_contract_item",
    run: async ({ body, context, presence }) => {
      let operationContext = context;
      const action = typeof body.action === "string" ? body.action : "";
      if (!Object.hasOwn(FIELDS, action)) {
        throw new TenantError("invalid_request", "Unknown action.", 400);
      }

      const allowed = FIELDS[action];

      if (Object.keys(body).some((key) => !allowed.includes(key))) {
        throw new TenantError(
          "invalid_request",
          "Send only the fields this action takes.",
          400,
        );
      }

      if (action === "successor")
        return createContractSuccessor(context, presence, id, body);
      if (action !== "check" && workspaceNetwork(context.transport.bases) === "mainnet") {
        const scope = operationScope(presence);
        const operation = `contract-item:${action}`;
        const intent = operationIntent(id, body);
        const digest = mainnetOperationDigest(scope, operation, intent);
        if (typeof body.mainnetReviewSha256 !== "string") {
          return {
            mainnetReview: {
              digest,
              operation,
              summary: "This records one contract obligation change on Dual Mainnet after the owner confirms its exact intent and additional network fee.",
            },
          };
        }
        operationContext = await authorizeMainnetOperation(context, scope, operation, intent, {
          presence,
          digest: body.mainnetReviewSha256,
        });
      }
      const itemId = typeof body.itemId === "string" ? body.itemId : "";
      let itemIdResult: string | null = itemId || null;
      let settlement;

      switch (action) {
        case "open": {
          const opened = await openContractItem(operationContext, presence, id, {
            confirm: body.confirm,
            dueOn: body.dueOn,
            kind: body.kind,
            requestId: body.requestId,
            title: body.title,
          });

          itemIdResult = opened.itemId;
          settlement = opened.settlement;
          break;
        }
        case "reschedule":
          settlement = await changeContractItem(operationContext, presence, id, itemId, {
            confirm: body.confirm,
            dueOn: body.dueOn,
            expectedRevision: body.expectedRevision,
            transition: "rescheduled",
          });
          break;
        case "close":
          settlement = await changeContractItem(operationContext, presence, id, itemId, {
            confirm: body.confirm,
            expectedRevision: body.expectedRevision,
            transition: "closed",
          });
          break;
        default:
          settlement = await checkContractItem(operationContext, presence, id, itemId);
      }

      return {
        itemId: itemIdResult,
        settlement,
        view: await readContractView(
          operationContext.database,
          presence.workspace.id,
          id,
          true,
          operationContext.storage,
        ),
      };
    },
  });
}
