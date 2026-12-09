import { privateJobsOrigin } from "@/lib/agent-job-requests/installation";
import { NO_STORE } from "@/lib/dual-workspace/http";
import { verifiedPrivateRequester } from "@/lib/agent-job-requests/authority";
import { tenantOwnerRead, tenantWrite } from "@/lib/dual-tenant/http";
import { TenantError } from "@/lib/dual-tenant/protocol";
import { outcomesAvailable } from "@/lib/agent-outcomes/available";
import { acceptedDelivery } from "@/lib/private-agent-room/review";
import { workspaceNetwork } from "@/lib/dual-workspace/protocol";
import {
  buyerPrivateJob,
  readBuyerFile,
  verifyBuyerDelivery,
  readPrivateJob,
} from "@/lib/private-agent-room/store";

type Route = { params: Promise<{ jobId: string }> };
export async function GET(request: Request, route: Route) {
  if (!privateJobsOrigin())
    return new Response(null, { status: 404, headers: NO_STORE });
  const { jobId } = await route.params;
  return tenantOwnerRead(request, {
    category: "private_agent_job_read",
    run: async ({ context, presence }) => {
      const query = new URL(request.url).searchParams;
      if (query.has("download") || query.has("accepted")) {
        const kind = query.get("download");
        if (
          !outcomesAvailable() ||
          workspaceNetwork(context.transport.bases) !== "sandbox" ||
          (kind !== "file" && kind !== "receipt")
        )
          throw new TenantError(
            "not_found",
            "This download is unavailable.",
            404,
          );
        const room = await readPrivateJob(
          context,
          presence.workspace.id,
          jobId,
        );
        const receipt = acceptedDelivery(room) && room.receipt;
        if (!receipt || receipt.delivery.requestId !== query.get("accepted"))
          throw new TenantError(
            "not_found",
            "The accepted delivery could not be matched.",
            404,
          );
        const headers = {
          ...NO_STORE,
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": "sandbox; default-src 'none'",
        };
        if (kind === "receipt") {
          return new Response(JSON.stringify(receipt, null, 2), {
            headers: {
              ...headers,
              "content-type": "application/json",
              "content-disposition": `attachment; filename="signudoc-job-${jobId}-receipt.json"`,
            },
          });
        }
        const file = await readBuyerFile(
          context,
          presence.workspace.id,
          jobId,
          receipt.delivery.requestId,
        );
        const bytes = Buffer.from(file.contentBase64, "base64");
        if (
          file.sha256 !== receipt.delivery.sha256 ||
          bytes.length !== receipt.delivery.size ||
          file.filename !== receipt.delivery.filename
        )
          throw new TenantError(
            "mismatch",
            "The file could not be matched to the acceptance receipt.",
            409,
          );
        const pdf =
          /\.pdf$/i.test(file.filename) &&
          bytes.subarray(0, 5).toString() === "%PDF-";
        const name = encodeURIComponent(file.filename).replace(
          /['()*]/g,
          (c) => "%" + c.charCodeAt(0).toString(16),
        );
        return new Response(new Uint8Array(bytes), {
          headers: {
            ...headers,
            "content-type": pdf
              ? "application/pdf"
              : "application/octet-stream",
            "content-disposition": `${pdf ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
          },
        });
      }
      const delivery = query.get("verifyDelivery");
      if (delivery !== null)
        return verifyBuyerDelivery(
          context,
          presence.workspace.id,
          jobId,
          delivery,
        );
      const file = query.get("file");
      return file
        ? readBuyerFile(context, presence.workspace.id, jobId, file)
        : { room: await readPrivateJob(context, presence.workspace.id, jobId) };
    },
  });
}
export async function POST(request: Request, route: Route) {
  if (!privateJobsOrigin())
    return new Response(null, { status: 404, headers: NO_STORE });
  const { jobId } = await route.params;
  return tenantWrite(request, {
    category: "private_agent_job_change",
    run: async ({ body, context, presence }) => ({
      room: await buyerPrivateJob(
        context,
        presence.workspace.id,
        jobId,
        body,
        async () => ({
          workspaceName: await verifiedPrivateRequester(presence),
          organizationId: presence.workspace.organizationId,
          ownerWalletId: presence.workspace.walletId,
        }),
      ),
    }),
  });
}
