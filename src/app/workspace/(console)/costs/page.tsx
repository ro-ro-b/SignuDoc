import type { Metadata } from "next";
import { formatDecimalAmount } from "@/lib/dual-workspace/amount";
import { DualWordmark } from "@/components/layout/dual-wordmark";
import {
  mainnetFeeUrl,
  readSigningEstimate,
} from "@/lib/dual-workspace/signing-costs";
import {
  DUAL_MAINNET_ORIGIN,
  DUAL_SANDBOX_ORIGIN,
} from "@/lib/dual-workspace/protocol";
import SigningEstimator from "./signing-estimator";
import styles from "./costs.module.css";

export const metadata: Metadata = { title: "Costs" };

const receipts = [
  { label: "Issue", tokens: "9.8536", id: "6b011f42b2fb1e5f80e78b4a" },
  {
    label: "Record signature",
    tokens: "4.9268",
    id: "6b012089b2fb1e5f80e78b92",
  },
  { label: "Seal", tokens: "4.9268", id: "6b012094b2fb1e5f80e78b99" },
];

function receiptLink(origin: string, id: string) {
  return `${origin}/public/action-logs?id=${id}&limit=1`;
}

export default async function CostsPage() {
  const current = await readSigningEstimate();
  return (
    <article className={styles.page}>
      <header className={styles.intro}>
        <h1>Costs</h1>
        <p>
          On Mainnet, the sender’s workspace pays the network fee when it sends
          an agreement, records each signature and seals the final PDF. Guests
          can sign without buying tokens. Drafting and{" "}
          <a href="/verify/tenant">checking a signed PDF</a> incur no network fee.
        </p>
      </header>
      <div className={styles.layout}>
        <section className={styles.panel} aria-labelledby="estimate">
          <h2 id="estimate">Estimate a signing fee</h2>
          {current ? (
            <SigningEstimator
              estimates={current.estimates}
              checked={current.checkedAt.slice(0, 16).replace("T", " ")}
            />
          ) : (
            <p className={styles.estimator} role="status">
              The current Mainnet rate is unavailable. Reload to try again. The
              completed Sandbox example below is available to inspect.
            </p>
          )}
          <p>
            Dual Mainnet is the live network and charges in <DualWordmark />{" "}
            tokens. The estimate uses the current rate for each signing step and
            assumes an extra US$0.01 to create the agreement, as shown in the
            Mainnet creation receipt. A$1,250 and A$1,850 quotes with the same
            signing steps have the same estimated network fee.
          </p>
          <p>
            Open the agreement’s fee review before sending on Mainnet. After
            each step, its receipt shows what the network charged.
          </p>
          <p className={styles.costSources}>
            <a href={mainnetFeeUrl}>Current Mainnet rate</a> ·{" "}
            <a
              href={receiptLink(
                DUAL_MAINNET_ORIGIN,
                "6b030e5e1a282efc4ea6e559",
              )}
            >
              Mainnet creation receipt
            </a>{" "}
            ·{" "}
            <a
              href={receiptLink(
                DUAL_MAINNET_ORIGIN,
                "6af439e03542b5ea7b373bdc",
              )}
            >
              Mainnet update receipt
            </a>
          </p>
        </section>
        <div className={styles.side}>
          <section className={styles.panel} aria-labelledby="receipts">
            <h2 id="receipts">A completed Sandbox example</h2>
            <p>
              On 21 November 2026, a guest signed a test agreement on Sandbox,
              the practice network. Sending, recording the signature and sealing
              the PDF cost{" "}
              <strong title="19.7072 test Dual">
                {formatDecimalAmount("19.7072")} test <DualWordmark />
              </strong>
              . The receipts show US$0.04 as the test value. The workspace paid
              entirely in test tokens.
            </p>
            <ul className={styles.receipts}>
              {receipts.map((receipt) => (
                <li key={receipt.id}>
                  <a href={receiptLink(DUAL_SANDBOX_ORIGIN, receipt.id)}>
                    {receipt.label}
                    <span title={receipt.tokens}>{formatDecimalAmount(receipt.tokens)} test tokens</span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
          <section className={styles.panel} aria-labelledby="other-costs">
            <h2 id="other-costs">What else might I pay for?</h2>
            <p>
              SignuDoc’s open-source software has no licence fee. A managed
              provider sets its own prices for services such as hosting, email
              and support. Keeping an encrypted copy available long term can
              also incur storage charges.
            </p>
            <p>
              Optional steps such as recording an approval, changing an
              agreement or archiving can add network fees. In one Sandbox test,
              recording an archive incurred{" "}
              <a
                href={receiptLink(
                  DUAL_SANDBOX_ORIGIN,
                  "6b03aca145ab78f7c4da2c7d",
                )}
              >
                a US$0.02 network fee in test tokens
              </a>
              .
            </p>
          </section>
        </div>
      </div>
    </article>
  );
}
