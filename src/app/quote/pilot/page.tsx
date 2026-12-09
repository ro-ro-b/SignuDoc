import Link from "next/link";
import type { Metadata } from "next";
import { ArrowUpRight, Download } from "lucide-react";

import quoteStyles from "../quote.module.css";
import Worksheet from "./worksheet";
import styles from "./pilot.module.css";

export const metadata: Metadata = {
  title: "First quote pilot · SignuDoc",
  description: "Facilitator worksheet for five first-time quote senders.",
  robots: { index: false, follow: false },
};

export default function FirstQuotePilotPage() {
  return (
    <main className={styles.main}>
      <h1>First quote pilot</h1>
      <p className={styles.intro}>
        Give each first-time sender the unsigned quote and the participant start
        page. Keep this worksheet in your own browser for all five sessions.
      </p>
      <section className={styles.task} aria-labelledby="participant-task">
        <h2 id="participant-task">Read to the participant</h2>
        <blockquote>
          Imagine you run Wattle Studio. Try signing and checking the sample,
          then send the quote I’ve given you to your own inbox. Sign it on your
          phone as the customer. Show me how you’d check that the signed PDF you
          get back is genuine.
        </blockquote>
        <div className={styles.links}>
          <Link
            className={quoteStyles.primary}
            href="/quote"
            target="_blank"
            rel="noopener noreferrer"
            prefetch={false}
          >
            Open participant start page{" "}
            <ArrowUpRight aria-hidden="true" size={17} />
          </Link>
          <a
            href="/quote-demo/first-quote-QS-1048-unsigned.pdf"
            download
            className={styles.download}
          >
            <Download aria-hidden="true" size={17} /> Download unsigned quote
            (PDF)
          </a>
        </div>
      </section>
      <Worksheet />
    </main>
  );
}
