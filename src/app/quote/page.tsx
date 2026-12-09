
import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import type { Metadata } from "next";
import Link from "next/link";
import {
  FilePenLine,
  FileCheck2,
  Fingerprint,
  PenLine,
  ShieldCheck,
  Sprout,
} from "lucide-react";

import { sampleQuote as quote } from "@/lib/quote-demo/terms";
import styles from "./quote.module.css";

export const metadata: Metadata = {
  title: "Get your quote signed · SignuDoc",
  description:
    "Try signing a sample quote and check the PDF before you create a workspace.",
};

const samplePath = "/quote/sample";

function StudioQuote() {
  return (
    <Link
      href={samplePath}
      aria-label={`Try signing ${quote.sender}’s ${quote.total} sample quote`}
      className={styles.scene}
    >
      <div aria-hidden="true" className={styles.paper}>
        <div className={styles.letterhead}>
          <Sprout strokeWidth={1.55} /> {quote.sender}
        </div>
        <div className={styles.paperTitle}>Quote</div>
        <div className={styles.paperMeta}>
          {quote.reference} <span>Prepared for {quote.recipient}</span>
        </div>
        {quote.items.map((item) => (
          <div key={item.label} className={styles.item}>
            <span>{dualLabel(item.label)}</span>
            <strong>{item.amount}</strong>
          </div>
        ))}
        <div className={styles.total}>
          <span>Quote total</span>
          <b>{quote.total}</b>
        </div>
        <div className={styles.signHere}>
          <PenLine size={18} /> Your signature
        </div>
      </div>
    </Link>
  );
}

export default function QuoteLanding() {
  return (
    <main className={styles.main}>
      <section className={styles.hero} aria-labelledby="quote-title">
        <div className={styles.pitch}>
          <h1 id="quote-title">
            Get your quote
            <br />
            <em>signed.</em>
          </h1>
          <p>
            Send a PDF your client can sign on their phone. You both keep a
            signed copy you can check later.
          </p>
          <div className={styles.tryBox}>
            <div className={styles.heroActions}>
              <Link className={styles.primary} href={samplePath}>
                <PenLine size={19} /> Try a sample quote
              </Link>
              <a className={styles.priceJump} href="#pricing">
                See proposed pricing
              </a>
            </div>
            <span>No account or email needed</span>
          </div>
        </div>
        <StudioQuote />
      </section>

      <section className={styles.how} id="how" aria-labelledby="how-title">
        <h2 id="how-title">From quote to signed copy.</h2>
        <div className={styles.steps}>
          <div>
            <FilePenLine />
            <h3>Review the quote</h3>
            <p>
              Open a fictional studio quote for A$1,250. See exactly what you’re
              agreeing to.
            </p>
          </div>
          <div>
            <PenLine />
            <h3>Make your mark</h3>
            <p>
              Type a name or draw a signature, then download the signed sample
              PDF.
            </p>
          </div>
          <div>
            <FileCheck2 />
            <h3>Check your copy</h3>
            <p>
              Compare the signed PDF with a copy changed to A$1,850. See which
              one passes.
            </p>
          </div>
        </div>
      </section>

      <section
        id="pricing"
        className={styles.details}
        aria-label="Pricing and verification"
      >
        <div className={styles.price}>
          <p className={styles.kicker}>Proposed launch pricing</p>
          <h2>Pay only when you send.</h2>
          <p className={styles.priceFigure}>
            A$1.50 <span>per standard send</span>
          </p>
          <p>
            We’re testing a price with network fees included and no monthly
            minimum. This Sandbox sample is free.
          </p>
          <Link href={samplePath} className={styles.textLink}>
            Try the free sample
          </Link>
        </div>
        <div className={styles.proof}>
          <Fingerprint aria-hidden="true" className={styles.proofIcon} />
          <h2><DualText>What does Dual check?</DualText></h2>
          <p><DualText>
            For workspace agreements, your browser compares the PDF’s
            fingerprint with the completion record on Dual. Your PDF stays on
            your device during the check.
          </DualText></p>
          <p>
            The sample quote uses a local demo seal. Explore a recorded work
            order to see the network check in action.
          </p>
        </div>
      </section>
    </main>
  );
}
