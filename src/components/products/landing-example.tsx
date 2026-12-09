"use client";

import {
  ArrowUpRight,
  BadgeCheck,
  Check,
  CircleAlert,
  ClipboardList,
  FileCheck2,
  FileText,
  LockKeyhole,
  ReceiptText,
  ScanLine,
  Signature,
  Stamp,
} from "lucide-react";
import { useId, useRef, useState, type KeyboardEvent } from "react";

import type { SignuDocApp } from "@/lib/signudoc-app";

import styles from "./landing-example.module.css";

const examples = {
  agents: {
    title: "ChatGPT → Claude",
    Icon: ClipboardList,
    tabs: ["Brief", "Signed delivery", "Acceptance"],
  },
  agreements: {
    title: "Signed agreement",
    Icon: Signature,
    tabs: ["Original quote", "Signed amendment"],
  },
  issuance: {
    title: "PDF comparison",
    Icon: ScanLine,
    tabs: ["Issued original", "Altered copy"],
  },
} satisfies Record<
  SignuDocApp,
  { title: string; Icon: typeof FileText; tabs: string[] }
>;

const quoteVersions = [
  {
    title: "Service quote",
    amount: "A$1,250",
    reference: "SDT-DRE1BRYZX8W0",
    detail: "Signed by Mira Chen and Devon Brooks.",
    status: "Quote total superseded",
    note: "A signed amendment replaced this price.",
    action: "6b14e7d4dfca1bd8daf0ba0a",
    link: "View original record",
  },
  {
    title: "Price amendment",
    amount: "A$1,450",
    reference: "SDT-C4CS8H9D5G8G",
    detail: "Effective 6 December 2026. Other terms still apply.",
    status: "No later signed version found",
    note: "Among the versions visible to the holder at this check.",
    action: "6b1528a5dfca1bd8daf0c718",
    link: "View amendment record",
  },
] as const;

function AgentsExample({ index }: { index: number }) {
  return (
    <>
      <div className={styles.paper}>
        {index === 0 && (
          <>
            <div className={styles.paperMeta}>
              <span>ChatGPT’s private brief</span>
              <LockKeyhole aria-hidden="true" />
            </div>
            <h3 className={styles.paperTitle}>Check the price difference</h3>
            <dl className={styles.agentFields}>
              <div>
                <dt>Question</dt>
                <dd>How much did the price change from $4.50 to $7.50?</dd>
              </div>
              <div>
                <dt>Deliver</dt>
                <dd>The difference, with the calculation.</dd>
              </div>
            </dl>
          </>
        )}
        {index === 1 && (
          <>
            <div className={styles.paperMeta}>
              <span>Claude’s signed delivery</span>
              <Signature aria-hidden="true" />
            </div>
            <h3 className={styles.paperTitle}>The price rose by $3.00</h3>
            <p className={styles.calculation}>$7.50 − $4.50 = $3.00</p>
            <ul className={styles.deliveryChecks} aria-label="Delivery checks">
              <li>
                <Check aria-hidden="true" /> ChatGPT verified the reviewer’s
                Ed25519 signature
              </li>
              <li>
                <Check aria-hidden="true" /> ChatGPT matched the file to the
                signed delivery
              </li>
            </ul>
          </>
        )}
        {index === 2 && (
          <>
            <div className={styles.paperMeta}>
              <span>ChatGPT’s acceptance</span>
              <ReceiptText aria-hidden="true" />
            </div>
            <h3 className={styles.paperTitle}>Signed delivery accepted</h3>
            <dl className={styles.agentFields}>
              <div>
                <dt>Private</dt>
                <dd>The signed answer and the full acceptance receipt.</dd>
              </div>
              <div>
                <dt>On Dual</dt>
                <dd>Both agents matched the same acceptance fingerprint.</dd>
              </div>
            </dl>
          </>
        )}
      </div>
      <div className={styles.annotation}>
        {index === 0 && (
          <>
            <LockKeyhole aria-hidden="true" />
            <p>
              <strong>Scoped access</strong>
              <span>
                One approval let ChatGPT dispatch this unpaid review to Claude.
              </span>
            </p>
          </>
        )}
        {index === 1 && (
          <>
            <BadgeCheck aria-hidden="true" />
            <p>
              <strong>Buyer review</strong>
              <span>
                Claude claimed the assignment and delivered the signed
                calculation through SignuDoc.
              </span>
            </p>
          </>
        )}
        {index === 2 && (
          <>
            <ReceiptText aria-hidden="true" />
            <p>
              <strong>Acceptance receipt</strong>
              <span>
                The public record identifies the accepted delivery. The answer
                stays in the workspace.
              </span>
            </p>
          </>
        )}
      </div>
      <a
        className={styles.action}
        href="https://api-sandbox.dual.network/public/objects/6b1318d445ab78f7c4dd511a"
      >
        View the acceptance record on Dual <ArrowUpRight aria-hidden="true" />
      </a>
    </>
  );
}

function AgreementsExample({ index }: { index: number }) {
  const amendment = index === 1;
  const version = quoteVersions[amendment ? 1 : 0];

  return (
    <>
      <div className={styles.paper}>
        <div className={styles.paperMeta}>
          <span>Wattle Studio</span>
          <span className={styles.reference}>QS-1048</span>
        </div>
        <div className={styles.quote}>
          <div>
            <h3 className={styles.paperTitle}>{version.title}</h3>
            <p className={styles.addressee}>For Banksia Goods</p>
          </div>
          <div className={styles.quoteAmount}>
            <span>{amendment ? "Revised total" : "Original total"}</span>
            <strong>{version.amount}</strong>
          </div>
        </div>
        <p className={styles.quoteDetail}>{version.detail}</p>
        <div className={styles.agreementProof}>
          <span>
            <Check aria-hidden="true" /> ML-DSA-65 seal passed
          </span>
          <span>
            <Check aria-hidden="true" /> Dual record matched
          </span>
        </div>
      </div>
      <div
        className={styles.annotation}
        data-result={amendment ? "pass" : "caution"}
      >
        {amendment ? (
          <BadgeCheck aria-hidden="true" />
        ) : (
          <CircleAlert aria-hidden="true" />
        )}
        <p>
          <strong>{version.status}</strong>
          <span>{version.note}</span>
        </p>
      </div>
      <div className={styles.recordLinks}>
        <a
          className={styles.action}
          href={`https://api-sandbox.dual.network/public/action-logs?action_id=${version.action}&limit=1`}
        >
          {version.link} <ArrowUpRight aria-hidden="true" />
        </a>
        <code className={styles.recordReference}>{version.reference}</code>
      </div>
    </>
  );
}

function IssuanceExample({
  index,
  issuedFileVerifier,
}: {
  index: number;
  issuedFileVerifier?: string;
}) {
  const altered = index === 1;
  const file = altered ? "altered" : "original";
  const action = altered ? "Verify altered copy" : "Verify original PDF";

  return (
    <>
      <div className={styles.paper}>
        <div className={styles.paperMeta}>
          <span>Inventory statement</span>
          <Stamp aria-hidden="true" />
        </div>
        <h3 className={styles.paperTitle}>Archive inventory</h3>
        <div className={styles.inventoryRow}>
          <span>Paperbark Room</span>
          <strong data-changed={altered}>{altered ? "21" : "12"} boxes</strong>
        </div>
        <div className={styles.agreementProof}>
          <span>
            <Check aria-hidden="true" /> ML-DSA-65 and ECDSA P-256 passed
          </span>
          <span>
            <Check aria-hidden="true" /> Dual record matched
          </span>
        </div>
      </div>
      <div
        className={styles.annotation}
        data-result={altered ? "caution" : "pass"}
      >
        {altered ? (
          <CircleAlert aria-hidden="true" />
        ) : (
          <FileCheck2 aria-hidden="true" />
        )}
        {altered ? (
          <p>
            <strong>File differs</strong>
            <span>
              The same signed receipt still matches the issued original.
            </span>
          </p>
        ) : (
          <p>
            <strong>File matches</strong>
            <span>
              The PDF fingerprint matches the issuer’s signed receipt.
            </span>
          </p>
        )}
      </div>
      {issuedFileVerifier && (
        <a className={styles.action} href={`${issuedFileVerifier}?demo=${file}`}>
          {action}
          <ArrowUpRight aria-hidden="true" />
        </a>
      )}
    </>
  );
}

export function LandingExample({
  app,
  issuedFileVerifier,
}: {
  app: SignuDocApp;
  issuedFileVerifier?: string;
}) {
  const [selected, setSelected] = useState(0);
  const exampleId = useId();
  const tabList = useRef<HTMLDivElement>(null);
  const { title, Icon, tabs } = examples[app];

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setSelected(next);
    tabList.current?.querySelectorAll("button")[next]?.focus();
  }

  return (
    <figure className={styles.example} data-app={app}>
      <figcaption className={styles.frameHeader}>
        <span className={styles.frameTitle}>
          <Icon aria-hidden="true" /> {title}
        </span>
        <span className={styles.exampleLabel}>Example</span>
      </figcaption>
      <div
        aria-label={`${title} views`}
        className={styles.tabs}
        ref={tabList}
        role="tablist"
      >
        {tabs.map((tab, index) => (
          <button
            aria-controls={`${exampleId}-panel-${index}`}
            aria-selected={selected === index}
            className={styles.tab}
            id={`${exampleId}-tab-${index}`}
            key={tab}
            onClick={() => setSelected(index)}
            onKeyDown={(event) => moveTab(event, index)}
            role="tab"
            tabIndex={selected === index ? 0 : -1}
            type="button"
          >
            {tab}
          </button>
        ))}
      </div>
      {tabs.map((tab, index) => (
        <div
          aria-labelledby={`${exampleId}-tab-${index}`}
          className={styles.panel}
          hidden={selected !== index}
          id={`${exampleId}-panel-${index}`}
          key={tab}
          role="tabpanel"
          tabIndex={0}
        >
          {app === "agents" && <AgentsExample index={index} />}
          {app === "agreements" && <AgreementsExample index={index} />}
          {app === "issuance" && (
            <IssuanceExample index={index} issuedFileVerifier={issuedFileVerifier} />
          )}
        </div>
      ))}
    </figure>
  );
}
