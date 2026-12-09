import { DashboardShell } from "@/components/dashboard/dashboard-shell";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { countEnvelopesForUser } from "@/lib/envelope-report";
import { listEnvelopesForUser } from "@/lib/envelopes";

export default async function DashboardPage() {
  const session = await getAuthSession();
  const database = getDb();
  let envelopes: Awaited<ReturnType<typeof listEnvelopesForUser>> | undefined;
  let initialState: "default" | "empty" | "error" = "error";
  // The dashboard shows the most recent envelopes; this says how many there
  // are in all, so the page never suggests it is showing every one.
  let totalCount: number | null = null;

  try {
    [envelopes, totalCount] = session
      ? await Promise.all([
          listEnvelopesForUser(session.user.id, {}, database),
          countEnvelopesForUser(session.user.id, database),
        ])
      : [[], 0];
    initialState = envelopes.length === 0 ? "empty" : "default";
  } catch {
    initialState = "error";
  }

  return (
    <>
      <DashboardShell
        envelopes={envelopes}
        initialState={initialState}
        totalCount={totalCount}
      />
    </>
  );
}
