"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Droplets, FlaskConical, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MainnetFunding } from "@/components/workspace/mainnet-funding";
import { ActionStatusPill } from "@/components/workspace/workspace-lists";
import {
  Amount,
  BaseUnits,
  CopyValue,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  postWorkspace,
  ReadAt,
  RefreshButton,
  SectionMessage,
  useConsoleData,
} from "@/components/workspace/workspace-ui";
import type {
  FaucetView,
  FundingData,
  SectionState,
} from "@/lib/dual-workspace/console";
import type { SignuDocApp } from "@/lib/signudoc-app";
import { formatRoundedAmount } from "@/lib/dual-workspace/amount";
import type { ClaimView } from "@/lib/dual-workspace/faucet-view";
import {
  DUAL_NETWORK_HOST,
  TEST_CURRENCY,
} from "@/lib/dual-workspace/protocol";

// Funding the organization's Sandbox balance from Dual's faucet. A claim is
// sent only after the person confirms the exact network, organization and
// amount; it is sent once, never repeated, and read back. A claim whose
// answer was lost is settled by "Check with Dual", which only reads.

type ClaimAnswer = {
  balance: FundingData["balance"];
  claim: ClaimView;
  faucet: SectionState<FaucetView>;
};

function pickFunding(payload: unknown): FundingData | null {
  return typeof payload === "object" &&
    payload !== null &&
    "funding" in payload &&
    typeof payload.funding === "object" &&
    payload.funding !== null
    ? (payload.funding as FundingData)
    : null;
}

export function WorkspaceFunding({
  app,
  mainnet,
}: {
  app: SignuDocApp | null;
  mainnet: boolean;
}) {
  const { refresh, replace, state } = useConsoleData("funding", pickFunding);

  if (state.status === "loading") {
    return (
      <div aria-busy="true" aria-label="Loading funding" className="space-y-5">
        <section className="panel p-6 sm:p-8">
          <PanelSkeleton rows={3} />
        </section>
        <section className="panel p-6 sm:p-8">
          <PanelSkeleton rows={4} />
        </section>
      </div>
    );
  }

  if (state.status === "error") {
    return <LoadError message={state.message} onRetry={refresh} />;
  }

  const { data, refreshing } = state;
  if (
    data.role !== "owner" ||
    (data.network.name === "Dual Mainnet") !== mainnet
  ) {
    return (
      <LoadError
        message="The workspace or network could not be confirmed."
        onRetry={refresh}
      />
    );
  }

  const scope = `${app}:${data.network.host}:${data.workspace.id}:${data.workspace.organizationId}`;
  return mainnet ? (
    <MainnetFunding
      key={scope}
      app={app}
      data={data}
      refresh={refresh}
      refreshing={refreshing}
    />
  ) : (
    <SandboxFunding
      key={scope}
      data={data}
      refresh={refresh}
      refreshing={refreshing}
      replace={replace}
    />
  );
}

function SandboxFunding({
  data,
  refresh,
  refreshing,
  replace,
}: {
  data: FundingData;
  refresh: () => void;
  refreshing: boolean;
  replace: (data: FundingData) => void;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [checking, setChecking] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [latest, setLatest] = useState<ClaimView | null>(null);

  const faucet = data.faucet.state === "ok" ? data.faucet.data : null;
  const claimAmount = faucet ? formatRoundedAmount(faucet.amount.baseUnits) : null;
  const canClaim =
    data.permissions.state !== "ok" || data.permissions.data.updateOrganization;
  const openClaim = data.claims.find((claim) => claim.open) ?? null;

  function applyAnswer(answer: ClaimAnswer) {
    setLatest(answer.claim);
    replace({
      ...data,
      balance: answer.balance,
      claims: [
        answer.claim,
        ...data.claims.filter((claim) => claim.id !== answer.claim.id),
      ],
      faucet: answer.faucet,
      readAt: Date.now(),
    });
  }

  async function claim() {
    if (!faucet) {
      return;
    }

    setSending(true);
    setProblem(null);

    const answer = await postWorkspace<{ result?: ClaimAnswer }>(
      "/api/workspace/funding/claim",
      {
        amount: faucet.amount.baseUnits,
        confirm: true,
        organizationId: data.workspace.organizationId,
      },
    );

    setSending(false);
    setConfirming(false);

    if (answer.ok && answer.data?.result) {
      applyAnswer(answer.data.result);
      return;
    }

    if (answer.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }

    setProblem(answer.data?.error ?? "The claim was not sent. Try again.");
    refresh();
  }

  async function check(claimId: string) {
    setChecking(claimId);
    setProblem(null);

    const answer = await postWorkspace<{ result?: ClaimAnswer }>(
      "/api/workspace/funding/check",
      { claimId },
    );

    setChecking(null);

    if (answer.ok && answer.data?.result) {
      applyAnswer(answer.data.result);
      return;
    }

    setProblem(answer.data?.error ?? "Dual could not be read. Try again.");
  }

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            Funding
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)"><DualText>
            Your organization&apos;s Sandbox balance pays Dual&apos;s action
            fees. Top it up from the Sandbox faucet, once every seven days.
          </DualText></p>
        </div>
        <RefreshButton busy={refreshing} onRefresh={refresh} />
      </section>

      {problem ? (
        <p className="notice notice-danger" role="alert">
          {problem}
        </p>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <section
          aria-labelledby="funding-balance"
          className="panel space-y-5 p-6 sm:p-8"
        >
          <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <h2
              className="text-lg font-extrabold tracking-[-0.02em]"
              id="funding-balance"
            >
              Balance
            </h2>
            <ReadAt at={data.readAt} />
          </div>
          {data.balance.state === "ok" ? (
            <div className="space-y-3">
              <Amount amount={data.balance.data} size="lg" />
              <BaseUnits amount={data.balance.data} />
            </div>
          ) : (
            <SectionMessage section={data.balance} />
          )}
          <dl className="grid gap-x-6 gap-y-2 rounded-2xl bg-(--surface) p-4 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="font-semibold text-(--secondary)">Network</dt>
            <dd className="font-semibold text-(--fg)"><DualText>
              Dual Sandbox (</DualText>{DUAL_NETWORK_HOST})
            </dd>
            <dt className="font-semibold text-(--secondary)">Organization</dt>
            <dd className="min-w-0 font-semibold text-(--fg)">
              <span className="block truncate">{data.workspace.name}</span>
              <CopyValue
                label="organization ID"
                value={data.workspace.organizationId}
              />
            </dd>
          </dl>
        </section>

        <section
          aria-labelledby="faucet-heading"
          className="panel space-y-5 p-6 sm:p-8"
        >
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-10 items-center justify-center rounded-xl bg-(--accent-soft) text-(--accent)"
            >
              <Droplets className="size-5" />
            </span>
            <h2
              className="text-lg font-extrabold tracking-[-0.02em]"
              id="faucet-heading"
            >
              Sandbox faucet
            </h2>
          </div>

          {data.faucet.state !== "ok" ? (
            <SectionMessage section={data.faucet} />
          ) : faucet ? (
            <>
              <div className="space-y-1">
                <Amount amount={faucet.amount} />
                <p className="text-sm text-(--secondary)">
                  per claim, for the whole organization, once every seven days
                </p>
              </div>
              {faucet.eligible ? (
                <ActionStatusPill tone="success">
                  Available now
                </ActionStatusPill>
              ) : (
                <p className="text-sm leading-6 text-(--secondary)">
                  <ActionStatusPill tone="neutral">Claimed</ActionStatusPill>{" "}
                  Next claim{" "}
                  <strong className="font-bold text-(--fg)">
                    {formatDateTime(faucet.nextClaimAt)}
                  </strong>
                </p>
              )}
              {!canClaim ? (
                <p className="text-sm leading-6 text-(--secondary)">
                  Claiming needs permission to update the organization, which
                  your role does not have.
                </p>
              ) : openClaim ? (
                <p className="text-sm leading-6 text-(--secondary)">
                  A claim is still being settled. Check it below before claiming
                  again.
                </p>
              ) : null}
              <Button
                className="w-full"
                disabled={
                  !faucet.eligible || !canClaim || openClaim !== null || sending
                }
                onClick={() => setConfirming(true)}
                size="lg"
              >
                {faucet.eligible
                  ? `Claim ${claimAmount} ${TEST_CURRENCY}`
                  : "Claimed this week"}
              </Button>
            </>
          ) : null}
        </section>
      </div>

      {latest ? (
        <ClaimOutcome
          checking={checking === latest.id}
          claim={latest}
          onCheck={check}
        />
      ) : null}

      <section
        aria-labelledby="claims-heading"
        className="panel space-y-4 p-6 sm:p-8"
      >
        <h2
          className="text-lg font-extrabold tracking-[-0.02em]"
          id="claims-heading"
        >
          Claims from this workspace
        </h2>
        {data.claims.length === 0 ? (
          <p className="text-sm leading-6 text-(--secondary)"><DualText>
            None yet. Each claim made here is listed with what Dual answered.
          </DualText></p>
        ) : (
          <ul className="divide-y divide-(--border)">
            {data.claims.map((item) => (
              <li
                className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                key={item.id}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <ActionStatusPill tone={item.tone}>
                      {dualLabel(item.label)}
                    </ActionStatusPill>
                    {item.amount ? (
                      <Amount amount={item.amount} size="sm" />
                    ) : null}
                  </div>
                  <p className="text-[0.8125rem] text-(--tertiary)">
                    Sent {formatDateTime(item.dispatchedAt)}
                  </p>
                </div>
                {item.checkable ? (
                  <button
                    className="btn-quiet shrink-0"
                    disabled={checking !== null}
                    onClick={() => void check(item.id)}
                    type="button"
                  >
                    <RefreshCw aria-hidden="true" className="size-4" />
                    {dualLabel(checking === item.id ? "Checking…" : "Check with Dual")}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {faucet ? (
        <Dialog
          onOpenChange={(open) => {
            if (!sending) {
              setConfirming(open);
            }
          }}
          open={confirming}
        >
          <DialogContent showCloseButton={!sending}>
            <DialogHeader>
              <DialogTitle>
                Claim {claimAmount} {dualLabel(TEST_CURRENCY)}?
              </DialogTitle>
              <DialogDescription><DualText>
                Dual&apos;s Sandbox faucet credits this organization once every
                seven days. The claim is sent once, then read back.
              </DualText></DialogDescription>
            </DialogHeader>
            <dl className="divide-y divide-(--border) rounded-2xl bg-(--surface) px-4 text-sm">
              <ConfirmRow label="Network"><DualText>
                Dual Sandbox
                </DualText><span className="block text-[0.8125rem] font-normal text-(--secondary)">
                  {DUAL_NETWORK_HOST}
                </span>
              </ConfirmRow>
              <ConfirmRow label="Organization">
                <span className="block break-words">{data.workspace.name}</span>
                <code className="block break-all font-mono text-[0.75rem] font-normal text-(--secondary)">
                  {data.workspace.organizationId}
                </code>
              </ConfirmRow>
              <ConfirmRow label="Amount">
                {claimAmount} {dualLabel(TEST_CURRENCY)}
                <span className="block text-[0.75rem] font-normal text-(--secondary)">
                  <code className="break-all font-mono">
                    {faucet.amount.baseUnits}
                  </code>{" "}
                  base units
                </span>
              </ConfirmRow>
            </dl>
            <p className="flex gap-2.5 rounded-2xl bg-(--warning-soft) p-3.5 text-[0.8125rem] leading-5 text-(--warning)">
              <FlaskConical
                aria-hidden="true"
                className="mt-0.5 size-4 shrink-0"
              /><DualText>
              Test DUAL pays Sandbox fees only. It has no monetary value,
              can&apos;t be withdrawn, and never touches Mainnet.
            </DualText></p>
            <DialogFooter>
              <Button
                disabled={sending}
                onClick={() => setConfirming(false)}
                variant="outline"
              >
                Cancel
              </Button>
              <Button disabled={sending} onClick={() => void claim()}>
                {sending
                  ? "Claiming…"
                  : `Claim ${claimAmount} ${TEST_CURRENCY}`}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

function ConfirmRow({
  children,
  label,
}: {
  children: React.ReactNode;
  label: string;
}) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-3 py-3">
      <dt className="font-semibold text-(--secondary)">{label}</dt>
      <dd className="min-w-0 font-semibold text-(--fg)">{children}</dd>
    </div>
  );
}

function ClaimOutcome({
  checking,
  claim,
  onCheck,
}: {
  checking: boolean;
  claim: ClaimView;
  onCheck: (id: string) => Promise<void>;
}) {
  return (
    <section aria-live="polite" className="panel space-y-4 p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-extrabold tracking-[-0.02em]">
          Your claim
        </h2>
        <ActionStatusPill tone={claim.tone}>{claim.label}</ActionStatusPill>
      </div>
      <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
        {claim.explanation}
      </p>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
        {claim.balanceBefore ? (
          <>
            <dt className="font-semibold text-(--secondary)">Balance before</dt>
            <dd>
              <Amount amount={claim.balanceBefore} size="sm" />
            </dd>
          </>
        ) : null}
        {claim.balanceAfterClaim ? (
          <>
            <dt className="font-semibold text-(--secondary)"><DualText>
              Dual&apos;s answer
            </DualText></dt>
            <dd>
              <Amount amount={claim.balanceAfterClaim} size="sm" />
            </dd>
          </>
        ) : null}
        {claim.balanceReadback ? (
          <>
            <dt className="font-semibold text-(--secondary)">Read back</dt>
            <dd>
              <Amount amount={claim.balanceReadback} size="sm" />
            </dd>
          </>
        ) : null}
        {claim.nextClaimAt ? (
          <>
            <dt className="font-semibold text-(--secondary)">Next claim</dt>
            <dd className="font-semibold text-(--fg)">
              {formatDateTime(claim.nextClaimAt)}
            </dd>
          </>
        ) : null}
      </dl>
      {claim.balancesDiffer ? (
        <p className="notice notice-accent"><DualText>
          The balance read back differs from Dual&apos;s answer to the claim.
          Fees for actions since then, or another member&apos;s activity,
          explain a difference. The read-back is the current balance.
        </DualText></p>
      ) : null}
      {claim.checkable ? (
        <button
          className="btn-quiet"
          disabled={checking}
          onClick={() => void onCheck(claim.id)}
          type="button"
        >
          <RefreshCw aria-hidden="true" className="size-4" />
          {dualLabel(checking ? "Checking…" : "Check with Dual")}
        </button>
      ) : null}
    </section>
  );
}
