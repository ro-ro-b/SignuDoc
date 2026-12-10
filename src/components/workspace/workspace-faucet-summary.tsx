import Link from "next/link";

import { buttonVariants } from "@/components/ui/button";
import {
  formatDateTime,
  SectionMessage,
} from "@/components/workspace/workspace-ui";
import { formatRoundedAmount } from "@/lib/dual-workspace/amount";
import type { OverviewData } from "@/lib/dual-workspace/console";
import { TEST_CURRENCY } from "@/lib/dual-workspace/protocol";
import { cn } from "@/lib/cn";

export function WorkspaceFaucetSummary({ data }: { data: OverviewData }) {
  if (data.faucet.state !== "ok") {
    return <SectionMessage section={data.faucet} />;
  }

  const faucet = data.faucet.data;

  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-(--surface) p-4 sm:flex-row sm:items-center sm:justify-between">
      <p className="text-sm leading-6 text-(--secondary)">
        {faucet.eligible ? (
          <>
            <strong className="font-bold text-(--fg)">
              {formatRoundedAmount(faucet.amount.baseUnits)} {TEST_CURRENCY}
            </strong>{" "}
            is available from the Sandbox faucet now.
          </>
        ) : (
          <>
            Faucet claimed this week. Next claim{" "}
            <strong className="font-bold text-(--fg)">
              {formatDateTime(faucet.nextClaimAt)}
            </strong>
            .
          </>
        )}
      </p>
      <Link
        className={cn(
          buttonVariants({
            size: "sm",
            variant: faucet.eligible ? "default" : "outline",
          }),
          "shrink-0",
        )}
        href="/workspace/funding"
      >
        {faucet.eligible ? "Fund workspace" : "View funding"}
      </Link>
    </div>
  );
}
