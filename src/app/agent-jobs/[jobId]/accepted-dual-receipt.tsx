"use client";

import { ArrowDown, ArrowUpRight } from "lucide-react";
import { DualWordmark } from "@/components/layout/dual-wordmark";
import { CopyValue } from "@/components/workspace/workspace-ui";
import type { useProgressRead } from "@/components/workspace/progress/use-progress-read";
import type { JobRoom } from "@/lib/private-agent-room/protocol";
import { jobRoomSections } from "@/lib/private-agent-room/review";
import { publicDualReferenceUrl } from "@/lib/workspace-progress/public-reference";
import styles from "./room.module.css";

export function AcceptedDualReceipt({
  receipt,
  buyer,
  progress,
}: {
  receipt: JobRoom["receipt"];
  buyer: boolean;
  progress: ReturnType<typeof useProgressRead>;
}) {
  const { data, status, refresh } = progress;
  const record = data?.record;
  const exact =
    receipt &&
    record?.delivery?.id === receipt.delivery.requestId &&
    record.delivery.sha256 === receipt.delivery.sha256 &&
    record.steps.some(
      (step) =>
        step.id === receipt.acceptance.requestId && step.state === "complete",
    );
  const state = buyer && exact ? record.dualReceipt : undefined;
  const refs =
    state === "published"
      ? record?.steps.find(
          (step) => step.id === "receipt" && step.state === "complete",
        )?.refs
      : undefined;
  const publicReceipt = publicDualReferenceUrl(
    refs?.find((ref) => ref.kind === "object"),
    "sandbox",
  );
  const fingerprint = refs?.some((ref) => ref.kind === "hash");
  let title = "Workspace identity";
  let description =
    "The acceptance receipt identifies the buyer’s Dual organization and owner wallet.";
  if (!receipt) {
    title = "Receipt status unavailable";
    description =
      "SignuDoc could not match an acceptance receipt to this job’s delivery.";
  } else if (buyer) {
    if (state === "published" && publicReceipt) {
      title = "Receipt published";
      description = fingerprint
        ? "Dual recorded a fingerprint of this acceptance. The signed file stays in the workspace."
        : "Dual recorded this acceptance. You can inspect the receipt on the network.";
    } else if (state === "pending") {
      title = "Publication pending";
      description =
        "SignuDoc started recording this receipt and is waiting for confirmation from Dual.";
    } else if (state === "available") {
      title = "Private receipt";
      description =
        "The workspace owner can also publish a fingerprint of this acceptance to Dual Sandbox.";
    } else if (state === "private") {
      title = "Private receipt";
      description =
        "The private SignuDoc receipt identifies the buyer’s Dual organization and owner wallet. This job has no public Dual receipt.";
    } else if (status === "loading") {
      title = "Checking receipt status…";
    } else {
      title = "Receipt status unavailable";
      description =
        "SignuDoc could not confirm the network status for this acceptance.";
    }
  }
  return (
    <section
      className={styles.networkPanel}
      aria-labelledby="accepted-network"
      data-published={!!publicReceipt || undefined}
    >
      <h3 className={styles.networkBrand} id="accepted-network" tabIndex={-1}>
        <DualWordmark /> <span>Sandbox</span>
      </h3>
      <p className={styles.networkState} role="status">
        {title}
      </p>
      <p className={styles.networkDescription}>{description}</p>
      {publicReceipt && (
        <a
          className={styles.networkAction}
          href={publicReceipt}
          target="_blank"
          rel="noreferrer"
        >
          View receipt on Dual <ArrowUpRight size={15} aria-hidden="true" />
        </a>
      )}
      {state === "available" && (
        <a className={styles.networkAction} href={"#" + jobRoomSections.proof}>
          Review publication <ArrowDown size={14} aria-hidden="true" />
        </a>
      )}
      {receipt &&
        buyer &&
        (state === "pending" ||
          (!publicReceipt &&
            (state === "published" || (!state && status !== "loading")))) && (
          <button
            className={styles.networkAction}
            type="button"
            onClick={refresh}
          >
            Check receipt status
          </button>
        )}
      {receipt && (
        <details className={styles.networkIdentity}>
          <summary>Buyer workspace identity</summary>
          <dl>
            <div>
              <dt>Organization ID</dt>
              <dd>
                <CopyValue
                  full
                  label="organization ID"
                  value={receipt.acceptance.organizationId}
                />
              </dd>
            </div>
            <div>
              <dt>Owner wallet ID</dt>
              <dd>
                <CopyValue
                  full
                  label="owner wallet ID"
                  value={receipt.acceptance.ownerWalletId}
                />
              </dd>
            </div>
          </dl>
        </details>
      )}
    </section>
  );
}
