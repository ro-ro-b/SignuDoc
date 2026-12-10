"use client";

import { useState } from "react";
import { DualWordmark } from "@/components/layout/dual-wordmark";
import { formatDecimalAmount } from "@/lib/dual-workspace/amount";
import type { SigningEstimates } from "@/lib/dual-workspace/signing-costs";
import styles from "./costs.module.css";

export default function SigningEstimator({
  estimates,
  checked,
}: {
  estimates: SigningEstimates;
  checked: string;
}) {
  const [signers, setSigners] = useState(1);
  const cost = estimates[signers - 1];
  return (
    <div className={styles.estimator}>
      <div className={styles.costControls}>
        <label htmlFor="signer-count">People signing</label>
        <select
          id="signer-count"
          value={signers}
          onChange={(event) => setSigners(Number(event.target.value))}
        >
          {estimates.map((row) => (
            <option key={row.signers} value={row.signers}>
              {row.signers}
            </option>
          ))}
        </select>
      </div>
      <div aria-live="polite" aria-atomic="true">
        <p className={styles.costTotal}>
          US${formatDecimalAmount(cost.usd)} <span>estimated network cost</span>
        </p>
        <p>
          About {cost.tokens} <DualWordmark /> for {signers + 2} records.
        </p>
        <dl className={styles.costLines}>
          <div>
            <dt>Issue the agreement</dt>
            <dd>US${formatDecimalAmount(cost.issueUsd)}</dd>
          </div>
          <div>
            <dt>
              Record {signers === 1 ? "one signature" : `${signers} signatures`}
            </dt>
            <dd>US${formatDecimalAmount(cost.signaturesUsd)}</dd>
          </div>
          <div>
            <dt>Seal the final PDF</dt>
            <dd>US${formatDecimalAmount(cost.sealUsd)}</dd>
          </div>
        </dl>
      </div>
      <p className={styles.rateTime}>
        Mainnet rate checked {checked} UTC. Amounts are rounded.
      </p>
    </div>
  );
}
