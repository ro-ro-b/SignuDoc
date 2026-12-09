"use client";

import { dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { ArrowRight, WalletCards } from "lucide-react";

import { ActionRow } from "@/components/workspace/workspace-lists";
import {
  Amount,
  formatDateTime,
  PanelSkeleton,
  ReadAt,
  useWorkspaceOverview,
  useMainnetSigning,
  useIsWorkspaceOwner,
} from "@/components/workspace/workspace-ui";
import styles from "./workspace-snapshot.module.css";

export function WorkspaceSnapshot({ showSigningLinks = true }: { showSigningLinks?: boolean }) {
  const { state, refresh } = useWorkspaceOverview();
  const mainnet = useMainnetSigning();
  const owner = useIsWorkspaceOwner();
  return (
    <section aria-labelledby="workspace-network" className={styles.card}>
      <header className={styles.balancePanel} data-network={mainnet ? "mainnet" : "sandbox"}>
        <div className={styles.heading}>
          <div>
            <h2 id="workspace-network">Workspace</h2>
            {state.status === "ready" && (
              <p className={styles.workspaceName}>
                {state.data.workspace.name}
              </p>
            )}
          </div>
          <WalletCards aria-hidden="true" size={22} strokeWidth={1.5} />
        </div>
        {state.status === "ready" && (
          <dl className={styles.balance}>
            <dt>{mainnet ? "Mainnet balance" : "Sandbox balance"}</dt>
            <dd>
              {state.data.balance.state === "ok" ? (
                <Amount amount={state.data.balance.data} rounding="nearest" size="lg" />
              ) : (
                <p role="status" className={styles.notice}>
                  {dualLabel(state.data.balance.message)}
                </p>
              )}
            </dd>
          </dl>
        )}
      </header>
      {state.status === "loading" && (
        <div
          className={styles.body}
          aria-busy="true"
          aria-label="Reading workspace data"
        >
          <PanelSkeleton rows={2} />
        </div>
      )}
      {state.status === "error" && (
        <div className={styles.body} role="alert">
          <p className={styles.notice}>{dualLabel(state.message)}</p>
          <button type="button" className={styles.link} onClick={refresh}>
            Try again
          </button>
        </div>
      )}
      {state.status === "ready" && (
        <div className={styles.body}>
          {showSigningLinks && (
            <Link className={styles.link} href="/workspace/costs">
              What does signing cost? <ArrowRight aria-hidden="true" size={14} />
            </Link>
          )}
          {mainnet && owner && state.data.network.name === "Dual Mainnet" && (
            <Link className={styles.link} href="/workspace/funding">
              Top up Mainnet balance <ArrowRight aria-hidden="true" size={14} />
            </Link>
          )}
          {state.data.network.name === "Dual Mainnet" && showSigningLinks && (
            <Link className={styles.link} href="/workspace/mainnet">
              Mainnet balance and fee reviews <ArrowRight aria-hidden="true" size={14} />
            </Link>
          )}
          {state.data.network.name !== "Dual Mainnet" && <div className={styles.faucet}>
            <dl>
              <dt>Test funds</dt>
              <dd>
                {state.data.faucet.state !== "ok" ? (
                  <p role="status" className={styles.notice}>
                    {dualLabel(state.data.faucet.message)}
                  </p>
                ) : state.data.faucet.data.eligible ? (
                  <>
                    <Amount amount={state.data.faucet.data.amount} />
                    <p className={styles.availability}>
                      Available to claim now
                    </p>
                  </>
                ) : (
                  <>
                    <p className={styles.notice}>No claim available now.</p>
                    {state.data.faucet.data.nextClaimAt !== null && (
                      <p className={styles.availability}>
                        Next claim{" "}
                        {formatDateTime(state.data.faucet.data.nextClaimAt)}
                      </p>
                    )}
                  </>
                )}
              </dd>
            </dl>
            <Link className={styles.link} href="/workspace/funding">
              View funding <ArrowRight aria-hidden="true" size={14} />
            </Link>
          </div>}
          <dl className={styles.created}>
            <dt>Workspace created</dt>
            <dd>
              {state.data.organization.state === "ok" ? (
                formatDateTime(state.data.organization.data.createdAt)
              ) : (
                <span role="status">{dualLabel(state.data.organization.message)}</span>
              )}
            </dd>
          </dl>
          <div className={styles.activityHeading}>
            <h3>Recent network activity</h3>
            <Link
              href="/workspace/activity"
              className={styles.link}
              aria-label="View all network activity"
            >
              View all <ArrowRight aria-hidden="true" size={13} />
            </Link>
          </div>
          {state.data.recentActions.state !== "ok" ? (
            <p role="status" className={styles.notice}>
              {dualLabel(state.data.recentActions.message)}
            </p>
          ) : state.data.recentActions.data.length > 0 ? (
            <ul className={styles.actions}>
              {state.data.recentActions.data.slice(0, 2).map((action) => (
                <ActionRow key={action.id} action={action} compact />
              ))}
            </ul>
          ) : (
            <p className={styles.notice}>No network actions recorded yet.</p>
          )}
          <footer
            className={styles.readAt}
            title={formatDateTime(state.data.readAt)}
          >
            <ReadAt at={state.data.readAt} />
          </footer>
        </div>
      )}
    </section>
  );
}
