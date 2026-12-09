"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ExternalLink, FileText } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  WorkspaceSendReview,
  type WorkspaceSigningTerms,
} from "@/components/workspace/workspace-send-review";
import {
  LoadError,
  PanelSkeleton,
  postWorkspace,
  ReadAt,
  RefreshButton,
  SectionMessage,
  useConsoleData,
} from "@/components/workspace/workspace-ui";
import type { MainnetAgreementReviewData } from "@/lib/dual-tenant/mainnet-review";
import {
  kickoffReadbackOutcome,
  readWorkspaceAgreement,
  type KickoffReadbackRequest,
} from "@/lib/dual-tenant/kickoff-feedback";
import type { TenantAgreementView } from "@/lib/dual-tenant/view";
import { formatRoundedAmount, isBaseUnits } from "@/lib/dual-workspace/amount";
import type { MainnetWorkspaceData } from "@/lib/dual-workspace/console";

function pickReview(payload: unknown): MainnetAgreementReviewData | null {
  const review = (payload as { review?: MainnetAgreementReviewData } | null)
    ?.review;
  return review &&
    /^[a-f0-9]{64}$/.test(review.digest) &&
    Array.isArray(review.recipients)
    ? review
    : null;
}

function pickBalance(payload: unknown): MainnetWorkspaceData | null {
  const data = payload as MainnetWorkspaceData | null;
  return data?.network?.host === "api.dual.network" &&
    data.network.name === "Dual Mainnet" &&
    data.network.currency === "DUAL" &&
    data.role === "owner" &&
    data.workspace?.organizationId &&
    data.balance
    ? data
    : null;
}

export function MainnetAgreementReview({ id }: { id: string }) {
  const router = useRouter();
  const agreementPath = `/workspace/agreements/${encodeURIComponent(id)}`;
  const apiPath = `/api/workspace/agreements/${encodeURIComponent(id)}`;
  const draft = useConsoleData(id, pickReview, `${apiPath}/mainnet-review`);
  const network = useConsoleData(
    "mainnet",
    pickBalance,
    "/api/workspace/networks/mainnet",
  );
  const [busy, setBusy] = useState(false);
  const recording = useRef(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [recovery, setRecovery] = useState<KickoffReadbackRequest | null>(null);
  function refresh() {
    draft.refresh();
    network.refresh();
  }
  if (draft.state.status === "loading") return <PanelSkeleton rows={5} />;
  if (draft.state.status === "error" || draft.state.data.id !== id)
    return (
      <section className="panel space-y-4 p-5 sm:p-7" role="alert">
        <h1 className="text-xl font-bold">Draft review unavailable</h1>
        <p>
          {draft.state.status === "error"
            ? draft.state.message
            : "The returned draft does not match this agreement."}
        </p>
        <div className="flex flex-wrap gap-3">
          <Link href={agreementPath} className="btn-quiet">
            Back to agreement
          </Link>
          <button type="button" className="btn-quiet" onClick={refresh}>
            Try again
          </button>
        </div>
      </section>
    );
  const review = draft.state.data;
  const mainnet = network.state.status === "ready" ? network.state.data : null;
  const sameOrganization =
    mainnet?.workspace.organizationId === review.organizationId;
  const balance =
    sameOrganization && mainnet?.balance.state === "ok"
      ? mainnet.balance.data
      : null;
  const positive =
    balance &&
    isBaseUnits(balance.baseUnits) &&
    BigInt(balance.baseUnits) > BigInt(0);
  const roundedBalance =
    balance && isBaseUnits(balance.baseUnits)
      ? formatRoundedAmount(balance.baseUnits, "nearest")
      : null;
  const [balanceWhole, balanceCents = ""] = (roundedBalance ?? "").split(".");
  const refreshing =
    draft.state.refreshing ||
    (network.state.status === "ready" && network.state.refreshing);
  const approvedHere = review.signingNetwork === "mainnet";
  const eligible =
    approvedHere &&
    positive &&
    review.deliveryConfigured &&
    review.pilotOrganizationAllowed &&
    !review.problems.length &&
    !review.recordStarted &&
    !refreshing;

  async function readKickoff(request: KickoffReadbackRequest) {
    const response = await readWorkspaceAgreement(id);
    setBusy(false);
    if (response.status === 401) {
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }
    const view = response.view;
    if (view?.record?.organizationId === review.organizationId && (
      view.kickoff || view.envelope.status !== "draft"
    )) {
      router.push(agreementPath);
      return;
    }
    const outcome = kickoffReadbackOutcome(request, view && !view.record ? view : undefined);
    if (outcome.state === "rejected") {
      recording.current = false;
      setRecovery(null);
      setProblem(outcome.message);
      refresh();
    } else {
      setRecovery(request);
    }
  }

  async function start(terms: WorkspaceSigningTerms) {
    if (!eligible || recording.current || recovery) return;
    recording.current = true;
    setBusy(true);
    setProblem(null);
    const response = await postWorkspace<{ view?: TenantAgreementView }>(
      apiPath,
      { action: "record", kickoff: terms, mainnetReviewSha256: review.digest },
    );
    if (response.status === 401) {
      setBusy(false);
      router.replace("/workspace/start?mode=sign-in&ended=1");
      return;
    }
    const view = response.data?.view;
    if (
      response.ok &&
      view?.envelope?.id === id &&
      view.kickoff &&
      view.record?.organizationId === review.organizationId
    ) {
      setBusy(false);
      router.push(agreementPath);
      return;
    }
    await readKickoff({
      action: "start",
      code: response.data?.code,
      error: response.data?.error,
      status: response.status,
    });
    refresh();
  }

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link className="btn-quiet" href={agreementPath}>
          Back to agreement
        </Link>
        <RefreshButton busy={refreshing || busy} onRefresh={refresh} />
      </div>
      <header className="space-y-2">
        <h1 className="text-3xl font-extrabold tracking-tight">
          Review Mainnet fees
        </h1>
        <p className="text-(--secondary)">
          Review the document, recipients and first invitations before authorizing the Mainnet record.
        </p>
      </header>
      <section
        className="panel space-y-4 p-5 sm:p-7"
        aria-labelledby="agreement-review-title"
      >
        <h2 className="text-xl font-bold" id="agreement-review-title">
          {review.title}
        </h2>
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="text-(--secondary)">Draft ID</dt>
            <dd className="break-all font-mono text-xs">{review.id}</dd>
          </div>
          <div>
            <dt className="text-(--secondary)">Organization</dt>
            <dd className="font-semibold">
              {review.organizationName}{" "}
              <code className="wrap-anywhere text-xs">
                {review.organizationId}
              </code>
            </dd>
          </div>
          <div>
            <dt className="text-(--secondary)">Source PDF</dt>
            <dd>
              <a
                className="inline-flex items-center gap-2 font-bold text-(--accent-ink) underline"
                href={`${apiPath}/document`}
                target="_blank"
                rel="noopener noreferrer"
              >
                <FileText size={15} aria-hidden="true" />
                {review.document.filename}
                <ExternalLink size={14} aria-hidden="true" />
                <span className="sr-only">opens in a new tab</span>
              </a>
              <span className="block text-(--secondary)">
                {review.document.pages}{" "}
                {review.document.pages === 1 ? "page" : "pages"} ·{" "}
                {review.document.sizeBytes.toLocaleString()} bytes ·{" "}
                {review.fieldCount} signing{" "}
                {review.fieldCount === 1 ? "field" : "fields"}
              </span>
            </dd>
          </div>
          <div>
            <dt className="text-(--secondary)">PDF SHA-256</dt>
            <dd className="break-all font-mono text-xs">
              {review.document.sha256}
            </dd>
          </div>
        </dl>
        {review.documents.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-bold">
              Files in this package
            </summary>
            <ul className="mt-2 space-y-2 text-sm">
              {review.documents.map((file) => (
                <li key={file.first_page}>
                  {file.filename} · pages {file.first_page}–{file.last_page}
                  <code className="block break-all text-xs">
                    {file.original_sha256}
                  </code>
                </li>
              ))}
            </ul>
          </details>
        )}
        {review.signatureProvider && <p className="text-sm">Certificate signing provider · {review.signatureProvider}. Its configured service terms and charges apply.</p>}
        <h3 className="text-sm font-bold">Signing recipients</h3>
        <ol className="divide-y divide-(--border) text-sm">
          {review.recipients.map((guest) => (
            <li
              className="flex flex-wrap items-baseline justify-between gap-x-3 py-2"
              key={guest.position}
            >
              <span className="wrap-anywhere">
                <strong>{guest.name}</strong> · {guest.email}
                {guest.walletAddress && <code className="block break-all text-xs">Required wallet · {guest.walletAddress}</code>}
              </span>
              <span className="text-(--secondary)">
                Signing group {guest.group}
              </span>
            </li>
          ))}
        </ol>
      </section>
      <section
        aria-labelledby="network-fees"
        className="panel space-y-4 p-5 sm:p-7"
      >
        <h2 id="network-fees" className="text-lg font-bold">
          Network fees and balance
        </h2>
        <p className="text-sm leading-6">
          Recording creates one agreement object. Each signature triggers one
          update ({review.recipients.length} planned). A final update records
          the sealed document.{" "}
          {review.plannedActions.approvals > 0 &&
            `The configured approval route authorizes up to ${review.plannedActions.approvals} additional approval or rejection decision${review.plannedActions.approvals === 1 ? "" : "s"} before sending. `}<DualText>
          Mainnet charges the organization’s Dual balance for network actions.
          The exact fees are unquoted. The full signing path plans up to </DualText>{review.plannedActions.total} actions. Withdrawal, correction, and closure operations require separate fee consent.
        </p>
        <Link href="/workspace/costs" className="text-sm font-bold text-(--accent-ink) underline">
          Estimate signing costs and see example receipts
        </Link>
        {review.approval && <div className="text-sm space-y-2">
          <p className="font-semibold">Approval route · {review.approval.policy}</p>
          <ol className="list-decimal pl-5">
            {review.approval.policy === "route-v1" ? review.approval.route.map((step, index) => <li key={index}>{step.kind === "owner" ? "Workspace owner" : `Member wallet ${step.walletId} · membership ${step.memberId}`}</li>)
              : <li>{review.approval.policy === "member-v1" ? `Member wallet ${review.approval.approverWalletId} · membership ${review.approval.approverMemberId}` : "Workspace owner"}</li>}
          </ol>
        </div>}
        {review.predecessor && <p className="break-all text-sm">Linked predecessor · {review.predecessor}</p>}
        {review.correction && <p className="break-all text-sm">Correction link · {review.correction}</p>}
        <div className="space-y-1 rounded-xl bg-(--surface) p-4">
          <h3 className="text-sm font-semibold">
            Mainnet balance for {review.organizationName}
          </h3>
          {network.state.status === "loading" ? (
            <p role="status">Reading Mainnet…</p>
          ) : network.state.status === "error" ? (
            <LoadError message={network.state.message} onRetry={refresh} />
          ) : !sameOrganization ? (
            <p role="alert">
              Mainnet returned a different organization. Refresh to check again.
            </p>
          ) : mainnet && mainnet.balance.state !== "ok" ? (
            <SectionMessage section={mainnet.balance} />
          ) : (
            balance && (
              <>
                <p className="wrap-anywhere text-xl font-bold" title={balance.display}>
                  {roundedBalance ? `${balanceWhole}.${balanceCents.padEnd(2, "0")}` : balance.display}
                  <DualText> Dual</DualText>
                </p>
                <ReadAt at={mainnet!.readAt} />
              </>
            )
          )}
        </div>
      </section>
      <section
        aria-labelledby="record-review"
        className="panel space-y-4 p-5 sm:p-7"
      >
        <h2 id="record-review" className="text-lg font-bold">
          {approvedHere ? "Start and send on Mainnet" : "Reviewing a Sandbox draft"}
        </h2>
        {!approvedHere ? (
          <>
            <p className="text-sm leading-6">
              This draft stays in Sandbox. To record an agreement on Mainnet,
              open the dedicated workspace and prepare or select a draft there.
            </p>
            {review.dedicatedAppUrl ? (
              <Button asChild variant="outline">
                <a
                  href={review.dedicatedAppUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open Mainnet signing workspace{" "}
                  <ExternalLink aria-hidden="true" />
                </a>
              </Button>
            ) : (
              <p className="text-sm text-(--secondary)">
                A Mainnet signing workspace link has yet to be configured for
                this installation.
              </p>
            )}
          </>
        ) : review.recordStarted ? (
          <p>
            Setup has already started. Open the agreement to see its record and guest status.
          </p>
        ) : (
          <>
            {!review.pilotOrganizationAllowed && (
              <p className="notice notice-warning">
                This installation is accepting Mainnet records from another
                pilot organization. This draft is available for review.
              </p>
            )}
            {!review.deliveryConfigured && (
              <p className="notice notice-warning">
                Mainnet delivery is turned off or its email provider is
                unconfigured. You can review this draft.
              </p>
            )}
            {balance && !positive && (
              <p className="notice notice-warning">
                This organization needs a positive Mainnet balance to record an
                agreement.
              </p>
            )}
            {review.problems.length > 0 && (
              <ul className="list-disc pl-5 text-sm">
                {review.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            )}
            {eligible && !recovery && (
              <WorkspaceSendReview
                key={review.digest}
                agreementTitle={review.title}
                allowClosure
                allowRehearsal={false}
                approvalRequired={Boolean(review.approval)}
                busy={busy}
                busyLabel="Starting agreement…"
                disabled={!eligible}
                feeConsentText={(
                  <>
                    I authorize the Mainnet fees to record this agreement and to record signatures and completion after invitations go out.
                    {review.plannedActions.approvals > 0 && ` I also authorize up to ${review.plannedActions.approvals} decision fees for the approval route shown above.`}
                    <DualText> These fees use real Dual from </DualText>{review.organizationName}.
                  </>
                )}
                firstGuests={review.recipients.filter((guest) => guest.group === 1)}
                kickoff
                mainnet
                onConfirm={(terms) => void start(terms)}
                submitLabel="Authorize, start and send"
              />
            )}
          </>
        )}
        {problem && (
          <p role="alert" className="notice">
            {dualLabel(problem)}
          </p>
        )}
        {recovery && (
          <div className="space-y-2">
            <p role="status" className="notice">
              Kickoff status unconfirmed. Check the latest saved agreement status.
            </p>
            <Button type="button" variant="outline" disabled={busy} onClick={() => {
              setBusy(true);
              void readKickoff(recovery);
            }}>
              {busy ? "Checking agreement status…" : "Check agreement status"}
            </Button>
          </div>
        )}
        {review.recordStarted && (
          <Link href={agreementPath} className="btn-quiet">
            Open agreement and guest status
          </Link>
        )}
      </section>
    </div>
  );
}
