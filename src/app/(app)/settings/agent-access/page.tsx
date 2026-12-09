import { notFound, redirect } from "next/navigation";
import { getAuthSession } from "@/lib/auth/server";
import { classicMcpInstallation } from "@/lib/classic-mcp/installation";
import { ClassicAgentAccess } from "@/components/settings/classic-agent-access";
export default async function ClassicAccessPage() {
  const installation = classicMcpInstallation();
  if (!installation) notFound();
  const session = await getAuthSession();
  if (!session) redirect("/login");
  if (session.user.emailVerified !== true)
    return (
      <p role="alert">
        Verify your sender email before authorizing a connection.
      </p>
    );
  return (
    <ClassicAgentAccess
      account={{ id: session.user.id, email: session.user.email }}
      endpoint={installation.origin + "/api/classic-mcp"}
      network={installation.network}
    />
  );
}
