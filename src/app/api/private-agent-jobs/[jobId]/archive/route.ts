import { TenantError } from "@/lib/dual-tenant/protocol";
import {
  readBuyerFile,
  readPrivateJob,
  verifyBuyerDelivery,
} from "@/lib/private-agent-room/store";
import { retainedPdfRoutes } from "@/lib/retained-pdf-http";

export const maxDuration = 120;

type Route = { params: Promise<{ jobId: string }> };
function routes(jobId: string) {
  return retainedPdfRoutes(
    "agent_delivery_archive",
    async (context, presence) => {
      const workspaceId = presence.workspace.id;
      const room = await readPrivateJob(context, workspaceId, jobId);
      const receipt = room.receipt;
      if (
        room.status !== "accepted" ||
        !receipt ||
        !/\.pdf$/i.test(receipt.delivery.filename)
      )
        throw new TenantError(
          "not_found",
          "This job has no accepted PDF delivery.",
          404,
        );
      const { delivery, acceptance } = receipt;
      if (
        acceptance.organizationId !== presence.workspace.organizationId ||
        delivery.requestId !== room.latestDeliveryId
      )
        throw new TenantError(
          "mismatch",
          "The accepted delivery does not match the workspace receipt.",
          409,
        );
      return {
        identity: {
          product: "agents-pdf",
          resourceId: jobId + "/" + delivery.requestId,
          workspaceId,
          organizationId: acceptance.organizationId,
          sha256: delivery.sha256,
        },
        originalLength: delivery.size,
        filename: delivery.filename,
        readOriginal: async () => {
          await verifyBuyerDelivery(
            context,
            workspaceId,
            jobId,
            delivery.requestId,
          );
          const file = await readBuyerFile(
            context,
            workspaceId,
            jobId,
            delivery.requestId,
          );
          return Buffer.from(file.contentBase64, "base64");
        },
      };
    },
  );
}
export async function GET(request: Request, route: Route) {
  return routes((await route.params).jobId).get(request);
}
export async function POST(request: Request, route: Route) {
  return routes((await route.params).jobId).post(request);
}
