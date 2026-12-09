"use client";

import {
  Asterisk,
  Check,
  CircleCheck,
  CircleX,
  Download,
  FileText,
  RotateCcw,
} from "lucide-react";
import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { SampleReceipt } from "@/lib/quote-demo/sample";
import { sampleQuote as quote } from "@/lib/quote-demo/terms";
import QuoteSignature from "./quote-signature";
import styles from "./quote-experience.module.css";

type Copy = "original" | "altered" | "file";
type SignedQuote = {
  receipt: SampleReceipt;
  signature: string;
  downloadUrl: string;
};

function QuotePaper({
  signed,
  copy,
}: {
  signed: SignedQuote | null;
  copy: Copy;
}) {
  const edited = copy === "altered";
  const captions = {
    original: "Signed original",
    altered: "Altered sample",
    file: "Signed original for comparison",
  };
  return (
    <figure className={styles.paperStage}>
      <figcaption className={styles.previewLabel}>
        <FileText size={15} aria-hidden="true" />{" "}
        {signed ? captions[copy] : "Quote preview"}
      </figcaption>
      <article
        aria-label={`${quote.title} ${quote.reference}`}
        className={styles.paper}
      >
        <header className={styles.stationery}>
          <span className={styles.wordmark}>
            <Asterisk strokeWidth={2.8} aria-hidden="true" />
            {quote.sender}
          </span>
          <span className={styles.quoteId}>{quote.reference}</span>
        </header>
        <h2 className={styles.docTitle}>{quote.title}</h2>
        <p className={styles.preparedFor}>
          Prepared for <strong>{quote.recipient}</strong>
        </p>
        <table className={styles.lineItems}>
          <thead>
            <tr>
              <th scope="col">Description</th>
              <th scope="col">Amount (AUD)</th>
            </tr>
          </thead>
          <tbody>
            {quote.items.map((item) => (
              <tr key={item.label}>
                <th scope="row">{item.label}</th>
                <td>
                  {edited && item.amount !== item.alteredAmount ? (
                    <mark>{item.alteredAmount}</mark>
                  ) : (
                    item.amount
                  )}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Total</th>
              <td>
                {edited ? <mark>{quote.alteredTotal}</mark> : quote.total}
              </td>
            </tr>
          </tfoot>
        </table>
        <div className={styles.paperSignature}>
          <div className={styles.signatureLine}>
            {signed && (
              <Image
                src={signed.signature}
                width={240}
                height={60}
                unoptimized
                alt="Guest signature on the sample quote"
                className={styles.signedInk}
              />
            )}
          </div>
          <span>
            {signed ? `Accepted for ${quote.recipient}` : "Guest signature"}
          </span>
        </div>
      </article>
    </figure>
  );
}

function CheckQuote({
  signed,
  copy,
  onCopy,
  onRestart,
}: {
  signed: SignedQuote;
  copy: Copy;
  onCopy: (value: Copy) => void;
  onRestart: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<boolean | null>(null);
  const [hasChecked, setHasChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus();
    return () => {
      request.current += 1;
    };
  }, []);

  function clearResult() {
    request.current += 1;
    setBusy(false);
    setResult(null);
    setError("");
  }

  async function check(event: FormEvent) {
    event.preventDefault();
    if (busy || (copy === "file" && !file)) return;
    clearResult();
    const current = request.current;
    setBusy(true);
    try {
      let verified = false;
      // A different file length already rules out an exact match. This also
      // avoids reading an arbitrarily large user-selected file into memory.
      if (
        copy !== "file" ||
        file?.size === signed.receipt.original.byteLength
      ) {
        const bytes =
          copy === "file" && file
            ? new Uint8Array(await file.arrayBuffer())
            : copy === "altered"
              ? signed.receipt.altered
              : signed.receipt.original;
        const { checkSample } = await import("@/lib/quote-demo/sample");
        ({ verified } = await checkSample(bytes, signed.receipt));
      }
      if (request.current !== current) return;
      setResult(verified);
      setHasChecked(true);
    } catch {
      if (request.current === current) {
        setError(
          "The browser couldn’t check this PDF. Choose the file again or try a sample copy.",
        );
      }
    } finally {
      if (request.current === current) setBusy(false);
    }
  }

  const choices = [
    { value: "original", label: "Signed original", amount: quote.total },
    { value: "altered", label: "Altered sample", amount: quote.alteredTotal },
    { value: "file", label: "File from this device", amount: "" },
  ] as const;

  return (
    <div>
      <form className={styles.form} onSubmit={check}>
        <div>
          <h2 ref={heading} tabIndex={-1} className={styles.panelHeading}>
            Check a copy
          </h2>
          <p className={styles.panelIntro}>
            Compare a PDF with this tab’s signed copy before you refresh or
            start again.
          </p>
        </div>
        <a
          className={styles.download}
          href={signed.downloadUrl}
          download={`${quote.reference}-signed.pdf`}
        >
          <Download size={17} aria-hidden="true" /> Download signed PDF
        </a>
        <fieldset className={styles.choices}>
          <legend className={styles.srOnly}>Choose a PDF to check</legend>
          {choices.map((option) => (
            <label className={styles.choice} key={option.value}>
              <input
                type="radio"
                name="sample-pdf"
                value={option.value}
                checked={copy === option.value}
                onChange={() => {
                  clearResult();
                  onCopy(option.value);
                }}
              />
              <span className={styles.choiceBody}>
                <span aria-hidden="true" className={styles.radio} />
                <span>{option.label}</span>
                {option.amount && <small>{option.amount}</small>}
              </span>
            </label>
          ))}
        </fieldset>
        <div hidden={copy !== "file"} className={styles.fileField}>
          <label className={styles.fieldLabel} htmlFor="quote-demo-file">
            Choose your PDF
          </label>
          <input
            id="quote-demo-file"
            type="file"
            accept=".pdf,application/pdf"
            onChange={(event) => {
              clearResult();
              setFile(event.target.files?.[0] ?? null);
            }}
          />
          <p>The file is checked on your device.</p>
        </div>
        {error && (
          <p role="alert" className={styles.error}>
            {error}
          </p>
        )}
        <button
          type="submit"
          className={styles.primary}
          disabled={busy || (copy === "file" && !file)}
        >
          {busy ? "Checking…" : "Check PDF"}
        </button>
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={styles.feedback}
        >
          {result !== null && (
            <div className={result ? styles.verified : styles.rejected}>
              {result ? (
                <CircleCheck size={20} aria-hidden="true" />
              ) : (
                <CircleX size={20} aria-hidden="true" />
              )}
              <div>
                <strong>{result ? "Verified" : "Rejected"}</strong>
                <p>
                  {result
                    ? "This file matches the PDF you signed."
                    : copy === "altered"
                      ? `The total changed from ${quote.total} to ${quote.alteredTotal}.`
                      : "This file differs from the signed PDF created in this tab."}
                </p>
              </div>
            </div>
          )}
        </div>
      </form>
      <div className={styles.nextActions}>
        {hasChecked && (
          <a className={styles.sendOwn} href="/workspace/start?mode=create">
            Send my own quote
          </a>
        )}
        <button className={styles.restart} type="button" onClick={onRestart}>
          <RotateCcw size={14} aria-hidden="true" /> Start again
        </button>
      </div>
    </div>
  );
}

function QuoteSession({
  onExit,
  onRestart,
}: {
  onExit: () => void;
  onRestart: () => void;
}) {
  const [signed, setSigned] = useState<SignedQuote | null>(null);
  const [copy, setCopy] = useState<Copy>("original");
  const downloadUrl = useRef<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    title.current?.focus();
    return () => {
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    };
  }, []);

  function finishSigning(receipt: SampleReceipt, signature: string) {
    const blob = new Blob([new Uint8Array(receipt.original)], {
      type: "application/pdf",
    });
    const url = URL.createObjectURL(blob);
    downloadUrl.current = url;
    setSigned({ receipt, signature, downloadUrl: url });
  }

  return (
    <section
      id="quote-demo"
      aria-labelledby="quote-demo-title"
      className={styles.studio}
    >
      <div className={styles.inner}>
        <div className={styles.toolbar}>
          <button type="button" className={styles.back} onClick={onExit}>
            Back to overview
          </button>
          <ol aria-label="Sample quote steps" className={styles.steps}>
            <li
              aria-current={!signed ? "step" : undefined}
              data-complete={Boolean(signed)}
            >
              <span>
                {signed ? <Check size={12} aria-hidden="true" /> : "1"}
              </span>
              Sign
            </li>
            <li aria-current={signed ? "step" : undefined}>
              <span>2</span>Check
            </li>
          </ol>
        </div>
        <h1
          ref={title}
          tabIndex={-1}
          id="quote-demo-title"
          className={styles.title}
        >
          {signed ? "Check your signed quote" : "Sign the sample quote"}
        </h1>
        <div className={styles.columns}>
          <QuotePaper copy={copy} signed={signed} />
          <div className={styles.panel}>
            {signed ? (
              <CheckQuote
                signed={signed}
                copy={copy}
                onCopy={setCopy}
                onRestart={onRestart}
              />
            ) : (
              <QuoteSignature onSigned={finishSigning} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export default function QuoteExperience({ onExit }: { onExit: () => void }) {
  const [attempt, setAttempt] = useState(0);
  return (
    <QuoteSession
      key={attempt}
      onExit={onExit}
      onRestart={() => setAttempt((value) => value + 1)}
    />
  );
}
