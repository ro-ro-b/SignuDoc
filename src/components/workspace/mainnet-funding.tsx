"use client";

import { ArrowRight, CreditCard, ExternalLink } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  formatFundingDollars,
  fundingAmountCents,
  fundingPresets,
  readCardFundingQuote,
  type CardFundingQuote,
} from "@/components/workspace/mainnet-funding-quote";
import { MainnetTopupStatus } from "@/components/workspace/mainnet-topup-status";
import {
  mainnetTopupStorageKey,
  readStoredTopup,
  topupReference,
} from "@/components/workspace/mainnet-topup-state";
import {
  Amount,
  BaseUnits,
  CopyValue,
  formatDateTime,
  postWorkspace,
  ReadAt,
  RefreshButton,
  SectionMessage,
} from "@/components/workspace/workspace-ui";
import { displayAmount } from "@/lib/dual-workspace/amount";
import type { FundingData } from "@/lib/dual-workspace/console";
import type { SignuDocApp } from "@/lib/signudoc-app";

const expiredMessage =
  "This quote expired. Request a new quote if you still need to add funds.";

export function MainnetFunding({
  app,
  data,
  refresh,
  refreshing,
}: {
  app: SignuDocApp | null;
  data: FundingData;
  refresh: () => void;
  refreshing: boolean;
}) {
  const [amount, setAmount] = useState("");
  const [validation, setValidation] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [quote, setQuote] = useState<CardFundingQuote | null>(null);
  const quotedCredit = quote ? displayAmount(quote.dualAmountWei) : null;
  const [submitting, setSubmitting] = useState(false);
  const requestInFlight = useRef(false);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const organizationId = data.workspace.organizationId;
  const storageKey = mainnetTopupStorageKey(app, organizationId);
  const [trackedTopup, setTrackedTopup] = useState(() => {
    if (typeof window === "undefined") return null;
    try {
      return readStoredTopup(
        window.sessionStorage.getItem(storageKey),
        organizationId,
      );
    } catch {
      return null;
    }
  });
  const selectedCents = fundingAmountCents(amount);

  useEffect(() => {
    if (!quote) return;
    reviewHeading.current?.focus();
    const timer = window.setTimeout(
      () => {
        setQuote(null);
        setProblem(expiredMessage);
      },
      Math.min(Math.max(quote.expiresAt - Date.now(), 0), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [quote]);

  useEffect(() => {
    function refreshRestoredPage(event: PageTransitionEvent) {
      if (!event.persisted) return;
      setQuote(null);
      if (!trackedTopup) refresh();
    }
    window.addEventListener("pageshow", refreshRestoredPage);
    return () => window.removeEventListener("pageshow", refreshRestoredPage);
  }, [trackedTopup, refresh]);

  useEffect(() => {
    if (!quote || trackedTopup) return;
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [trackedTopup, quote, refresh]);

  function changeAmount(value: string) {
    setAmount(value);
    setValidation(null);
    setProblem(null);
  }

  async function requestQuote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (requestInFlight.current || refreshing) return;
    if (selectedCents === null) {
      setValidation(
        "Enter an amount between 10 and 1,000 USD with up to two decimal places.",
      );
      amountInput.current?.focus();
      return;
    }

    requestInFlight.current = true;
    setSubmitting(true);
    setProblem(null);
    const result = await postWorkspace<{ quote?: unknown }>(
      "/api/workspace/funding/card-quote",
      { organizationId, usdAmountCents: selectedCents },
    );
    requestInFlight.current = false;
    setSubmitting(false);

    if (!result.ok) {
      const error = result.data?.error;
      setProblem(
        typeof error === "string"
          ? error
          : "The card quote is unavailable. Request a new quote to try again.",
      );
      return;
    }

    const confirmed = readCardFundingQuote(
      result.data?.quote,
      organizationId,
      selectedCents,
    );
    if (!confirmed) {
      setProblem(
        "The card quote could not be verified. Request a new quote to try again.",
      );
      return;
    }
    if (confirmed.expiresAt <= Date.now()) {
      setProblem(expiredMessage);
      return;
    }
    setQuote(confirmed);
  }

  function openCheckout() {
    if (!quote || refreshing) return;
    if (quote.expiresAt <= Date.now()) {
      setQuote(null);
      setProblem(expiredMessage);
      return;
    }
    window.open(quote.checkoutUrl, "_blank", "noopener,noreferrer");
    const target = topupReference(quote);
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(target));
    } catch {
      // The status can still be checked while this page stays open.
    }
    setTrackedTopup(target);
  }

  return (
    <div className="space-y-5">
      <header className="panel flex flex-wrap items-start justify-between gap-5 p-6 sm:p-8">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-tight">
            Mainnet funding
          </h1>
          <p className="text-sm leading-6 text-(--secondary)">
            <DualText>
              Add funds to your organization’s Dual balance to pay for Mainnet
              actions.
            </DualText>
          </p>
        </div>
        <RefreshButton
          busy={refreshing}
          label="Refresh balance"
          onRefresh={refresh}
        />
      </header>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
        <section
          aria-labelledby="card-funding-balance"
          className="panel space-y-5 p-6 sm:p-8"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <h2
              className="text-lg font-extrabold tracking-tight"
              id="card-funding-balance"
            >
              Mainnet balance
            </h2>
            <ReadAt at={data.readAt} />
          </div>
          {data.balance.state === "ok" ? (
            <div className="space-y-3">
              <Amount amount={data.balance.data} currency="Dual" size="lg" />
              <BaseUnits amount={data.balance.data} />
            </div>
          ) : (
            <SectionMessage section={data.balance} />
          )}
          <dl className="grid gap-x-6 gap-y-2 rounded-2xl bg-(--surface) p-4 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="font-semibold text-(--secondary)">Network</dt>
            <dd className="font-semibold">{dualLabel(data.network.name)}</dd>
            <dt className="font-semibold text-(--secondary)">Organization</dt>
            <dd className="min-w-0 font-semibold">
              <span className="block wrap-anywhere">{data.workspace.name}</span>
              <CopyValue label="organization ID" value={organizationId} />
            </dd>
          </dl>
          {trackedTopup && (
            <MainnetTopupStatus
              key={`${trackedTopup.id}:${trackedTopup.usdAmountCents}`}
              reference={trackedTopup}
              refreshBalance={refresh}
            />
          )}
        </section>

        <section
          aria-labelledby="card-funding-heading"
          className="panel space-y-5 p-6 sm:p-8"
        >
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex size-10 items-center justify-center rounded-xl bg-(--accent-soft) text-(--accent)"
            >
              <CreditCard className="size-5" />
            </span>
            <h2
              id="card-funding-heading"
              className="text-lg font-extrabold tracking-tight"
            >
              Top up with a card
            </h2>
          </div>

          {problem && (
            <p className="notice notice-danger" role="alert">
              {dualLabel(problem)}
            </p>
          )}

          {quote && quotedCredit ? (
            <div className="space-y-4">
              <h3 className="font-bold" ref={reviewHeading} tabIndex={-1}>
                Review your top-up
              </h3>
              <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)] gap-x-4 gap-y-3 rounded-2xl bg-(--surface) p-4 text-sm">
                <dt className="text-(--secondary)">Organization</dt>
                <dd className="text-right font-semibold wrap-anywhere">
                  {data.workspace.name}
                </dd>
                <dt className="text-(--secondary)">Amount</dt>
                <dd className="text-right font-semibold tabular-nums">
                  {formatFundingDollars(quote.usdAmountCents)}
                </dd>
                <dt className="text-(--secondary)">Service fee</dt>
                <dd className="text-right font-semibold tabular-nums">
                  {formatFundingDollars(quote.feeUsdCents)}
                </dd>
                <dt className="text-(--secondary)">You receive</dt>
                <dd className="text-right font-semibold">
                  <Amount
                    amount={quotedCredit}
                    currency="Dual"
                    size="sm"
                  />
                  <BaseUnits amount={quotedCredit} />
                </dd>
                <dt className="text-(--secondary)">Quote expires</dt>
                <dd className="text-right font-semibold">
                  <time dateTime={new Date(quote.expiresAt).toISOString()}>
                    {formatDateTime(quote.expiresAt)}
                  </time>
                </dd>
              </dl>
              <p className="text-sm leading-6 text-(--secondary)">
                Stripe Checkout opens in a new tab. Confirm payment there and
                return to this tab to check your top-up.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={refreshing}
                  onClick={openCheckout}
                  type="button"
                >
                  Open Stripe Checkout
                  <ExternalLink aria-hidden="true" />
                </Button>
                <Button
                  onClick={() => setQuote(null)}
                  type="button"
                  variant="outline"
                >
                  Change amount
                </Button>
              </div>
            </div>
          ) : (
            <form className="space-y-4" onSubmit={requestQuote}>
              <p className="text-sm leading-6 text-(--secondary)">
                Choose an amount in US dollars. Review the fee and the tokens
                you’ll receive before paying.
              </p>
              <div
                className="flex flex-wrap gap-2"
                aria-label="Suggested top-ups"
                role="group"
              >
                {fundingPresets.map((preset) => (
                  <Button
                    aria-pressed={selectedCents === preset * 100}
                    disabled={submitting || refreshing}
                    key={preset}
                    onClick={() => changeAmount(String(preset))}
                    size="sm"
                    type="button"
                    variant={
                      selectedCents === preset * 100 ? "secondary" : "outline"
                    }
                  >
                    ${preset}
                  </Button>
                ))}
              </div>
              <div className="space-y-1">
                <label
                  className="text-sm font-bold"
                  htmlFor="card-funding-amount"
                >
                  Amount (USD)
                </label>
                <Input
                  aria-describedby={
                    validation
                      ? "card-funding-amount-help card-funding-amount-error"
                      : "card-funding-amount-help"
                  }
                  aria-invalid={validation !== null}
                  disabled={submitting || refreshing}
                  id="card-funding-amount"
                  inputMode="decimal"
                  maxLength={7}
                  onChange={(event) => changeAmount(event.target.value)}
                  placeholder="e.g. 25.00"
                  ref={amountInput}
                  value={amount}
                />
                <p
                  className="text-sm text-(--secondary)"
                  id="card-funding-amount-help"
                >
                  10–1,000 USD
                </p>
                {validation && (
                  <p
                    className="text-sm text-(--danger)"
                    id="card-funding-amount-error"
                    role="alert"
                  >
                    {validation}
                  </p>
                )}
              </div>
              <Button
                aria-busy={submitting}
                disabled={submitting || refreshing}
                type="submit"
              >
                {submitting ? "Getting quote…" : "Review quote"}
                <ArrowRight aria-hidden="true" />
              </Button>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
