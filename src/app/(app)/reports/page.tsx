import { EnvelopeReportView } from "@/components/reports/envelope-report-view";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import {
  getEnvelopeReport,
  parseEnvelopeReportFilters,
  type EnvelopeReport,
} from "@/lib/envelope-report";

type ReportsPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

// The signed-in sender's own envelopes only: the layout has already sent
// anyone without a session to the login page.
export default async function ReportsPage({ searchParams }: ReportsPageProps) {
  const filters = parseEnvelopeReportFilters(await searchParams);
  let report: EnvelopeReport | null = null;
  let failed = false;

  try {
    const session = await getAuthSession();

    report = session
      ? await getEnvelopeReport(session.user.id, filters, {
          database: getDb(),
        })
      : null;
  } catch {
    failed = true;
  }

  return (
    <EnvelopeReportView
      failed={failed}
      filters={report?.filters ?? filters}
      report={report}
    />
  );
}
