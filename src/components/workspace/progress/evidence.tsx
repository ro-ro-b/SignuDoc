"use client";

import { publicDualReferenceUrl } from "@/lib/workspace-progress/public-reference";
import {
  ArrowUpRight,
  ChevronDown,
  ExternalLink,
  Download,
} from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { CopyValue } from "../workspace-ui";
import type {
  ProgressRecord,
  ProgressRef,
  ProgressRelated,
  ProgressResult,
} from "@/lib/workspace-progress/types";
import type { JobFile } from "@/lib/private-agent-room/protocol";
import styles from "./progress.module.css";

export function Evidence({
  refs,
  network,
}: {
  refs: ProgressRef[];
  network: "sandbox" | "mainnet";
}) {
  if (!refs.length) return null;
  return (
    <dl className={styles.refs}>
      {refs.map((ref) => {
        const href = publicDualReferenceUrl(ref, network);
        return (
          <div key={ref.label + ref.value}>
            <dt>{ref.label}</dt>
            <dd>
              {href ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  title={ref.value}
                  aria-label={`Open ${ref.label} ${ref.value} on Dual`}
                >
                  <code>
                    {ref.value.slice(0, 8)}…{ref.value.slice(-6)}
                  </code>
                  <ExternalLink size={13} aria-hidden="true" />
                </a>
              ) : (
                <CopyValue label={ref.label} value={ref.value} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export function ReferenceDetails({
  title,
  refs,
  network,
  initiallyOpen,
}: {
  title: string;
  refs: ProgressRef[];
  network: ProgressResult["network"];
  initiallyOpen?: boolean;
}) {
  if (!refs.length) return null;
  return (
    <details className={styles.disclosure} open={initiallyOpen}>
      <summary>
        <ChevronDown size={16} aria-hidden="true" />
        {title}
      </summary>
      <Evidence refs={refs} network={network} />
    </details>
  );
}

export function RelatedItems({
  items,
  kind,
  initiallyOpen,
}: {
  items: ProgressRelated[];
  kind: ProgressRecord["kind"];
  initiallyOpen: boolean;
}) {
  if (!items.length) return null;
  return (
    <details className={styles.disclosure} open={initiallyOpen}>
      <summary>
        <ChevronDown size={16} aria-hidden="true" />
        {kind === "job" ? "Agreements reviewed" : "Reviews of this PDF"}
        <span className={styles.count}>({items.length})</span>
      </summary>
      <ul className={styles.relations}>
        {items.map((item) => (
          <li className={styles.relation} key={item.id}>
            <Link href={item.href + "?progress=map#item-progress"}>
              {item.title}
              <ArrowUpRight size={14} aria-hidden="true" />
            </Link>
            {kind === "job" && (
              <span>
                Input PDF SHA-256{" "}
                <CopyValue
                  label={item.title + " input PDF SHA-256"}
                  value={item.sha256}
                />
              </span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function DeliveryDownload({
  job,
  delivery,
}: {
  job: string;
  delivery: NonNullable<ProgressRecord["delivery"]>;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function download() {
    setBusy(true);
    setNotice("");
    try {
      const { buyerUrl, downloadVerifiedFile, jsonRequest } =
        await import("@/lib/private-agent-room/browser");
      const file = await jsonRequest<JobFile>(
        buyerUrl(job) + "?file=" + encodeURIComponent(delivery.id),
        { cache: "no-store" },
      );
      await downloadVerifiedFile(file, delivery.sha256);
      setNotice("Delivery downloaded. Its SHA-256 matched the signed file.");
    } catch {
      setNotice(
        "Could not verify this delivery. Refresh progress and try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        className="btn-quiet"
        onClick={download}
        disabled={busy}
        type="button"
      >
        <Download size={16} />
        {busy ? "Checking delivery…" : "Download delivery"}
      </button>
      {notice && <p role="status">{notice}</p>}
    </>
  );
}
