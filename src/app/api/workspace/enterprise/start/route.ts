import { signuDocRecordReturn } from "@/lib/signudoc-record-return";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import { mutationRoute } from "@/lib/dual-workspace/routes";
import { clientAddress, sessionKey } from "@/lib/dual-workspace/http";
import { requireEnterpriseChallengeMember } from "@/lib/dual-workspace/console";
import { startEnterprise } from "@/lib/dual-workspace/enterprise";

export async function POST(request: Request) {
  let resume: string | undefined;
  const result = await mutationRoute(request, {
    category: "enterprise-start",
    limits: ({ token }) => [
      {
        category: "enterprise-start-ip",
        key: [clientAddress(request)],
        limit: 30,
        windowMs: 60000,
      },
      {
        category: "enterprise-start-session",
        key: [sessionKey(token)],
        limit: 8,
        windowMs: 60000,
      },
    ],
    run: async ({ body, context, token }) => {
      const { workspace, session } = await requireEnterpriseChallengeMember(
        context,
        token,
      );
      resume = signuDocRecordReturn(body.resume, currentSignuDocApp());
      return {
        body: { url: await startEnterprise(context, workspace, session) },
      };
    },
  });
  if (result.ok) {
    const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
    result.headers.append("set-cookie", `signudoc_record_return=${encodeURIComponent(resume ?? "")}; Path=/api/workspace/enterprise/callback; Max-Age=${resume ? 600 : 0}; HttpOnly; SameSite=Lax${secure}`);
  }
  return result;
}
