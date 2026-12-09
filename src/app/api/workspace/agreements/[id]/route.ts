import { after } from "next/server";

import { runAgreementAction } from "@/lib/dual-tenant/actions";
import { withTenantWorkDeadline } from "@/lib/dual-tenant/context";
import { tenantRead, tenantWrite } from "@/lib/dual-tenant/http";
import { checkAgreementKickoff } from "@/lib/dual-tenant/kickoff";
import { tenantAgreementView } from "@/lib/dual-tenant/view";
import { logRouteError } from "@/lib/security/logging";
import {
  getClientIpAddress,
  getRequestUserAgent,
} from "@/lib/security/request";

// One of the workspace's agreements: where it stands, and its buttons.
//   {"action": "record"}   record it on Dual (template, then the mint)
//   {"action": "record", "kickoff": {"confirm": true, "expiresInDays": 14}}
//                          also authorize first invitations after exact
//                          issuance and any required approval
//   {"action": "resume_kickoff", "confirm": true}
//                          resume the owner's saved kickoff when it needs
//                          their session or reviewed optional closure fees
//   {"action": "check"}    read Dual back and move on as far as possible
//   {"action": "check", "submitHeld": true}
//                          the same, pressed by the owner: also submits, with
//                          their own session, a stage held after Dual
//                          refused the agreement's key
//   {"action": "approve" | "reject", "confirm": true}
//                          the owner's final decision on a recorded draft
//                          from an approval template, minted once on Dual;
//                          only an approval read back exactly opens Send.
//                          Refused for a draft naming a member to approve
//                          it: they decide at ./approval, with their own
//                          account. On an approval route, the owner decides
//                          only their own step, on its turn; each member
//                          decides theirs at ./approval. "check" reads those
//                          decisions back too.
//   {"action": "send", "confirm": true, "expiresInDays": 14}
//   {"action": "withdraw", "confirm": true}
//                          the owner's withdrawal of a sent agreement that
//                          has not completed, minted once on Dual; from then
//                          on nothing signs, and it is voided only once Dual
//                          shows that withdrawal exactly. No email is sent.
//   {"action": "correct", "position": 1, "email": "...", "confirm": true}
//                          withdraw before any signature and prepare a linked draft.
//   {"action": "resume_correction"}
//                          continue the saved owner-confirmed correction.
//   {"action": "delete"}   a draft that was never sent

// Leave time for an in-flight Dual write or invitation provider call to
// finish and be journalled after the work cutoff.
export const maxDuration = 120;
const OWNER_KICKOFF_CUTOFF_MS = 75_000;
const DEFERRED_KICKOFF_CUTOFF_MS = 80_000;

type RouteContext = { params: Promise<{ id: string }> };

export async function GET(request: Request, routeContext: RouteContext) {
  const { id } = await routeContext.params;

  return tenantRead(request, {
    category: "dual_tenant_view",
    run: async ({ context, presence }) => ({
      view: await tenantAgreementView(
        context.database,
        presence.workspace.id,
        id,
        context.now(),
        { role: presence.role, walletId: presence.session.row.walletId },
        context,
      ),
    }),
  });
}

export async function POST(request: Request, routeContext: RouteContext) {
  const startedAt = Date.now();
  const { id } = await routeContext.params;

  return tenantWrite(request, {
    category: "dual_tenant_action",
    run: async ({ body, context, presence }) => {
      const ownerKickoff = (body.action === "record" && body.kickoff !== undefined) ||
        body.action === "resume_kickoff";
      const work = ownerKickoff
        ? withTenantWorkDeadline(context, startedAt + OWNER_KICKOFF_CUTOFF_MS)
        : context;
      const result = await runAgreementAction(work, presence, id, body, {
        ipAddress: getClientIpAddress(request.headers),
        userAgent: getRequestUserAgent(request.headers),
      }, () => after(async () => {
        try {
          // The saved consent and confirmed agreement key are sufficient here.
          // If this callback loses its time budget, the scheduled worker can
          // reconcile the same kickoff and invitation outbox.
          await checkAgreementKickoff(withTenantWorkDeadline(
            context, startedAt + DEFERRED_KICKOFF_CUTOFF_MS,
          ), id);
        } catch (error) {
          logRouteError(error, {
            category: "dual_tenant_kickoff",
            message: "Deferred agreement kickoff could not be checked.",
            path: new URL(request.url).pathname,
          });
        }
      }));

      if (result.deleted) {
        return { deleted: true, redirectPath: "/workspace/agreements" };
      }

      return {
        ...result,
        view: await tenantAgreementView(
          context.database,
          presence.workspace.id,
          id,
          context.now(),
          { role: "owner", walletId: presence.session.row.walletId },
          context,
        ),
      };
    },
  });
}
