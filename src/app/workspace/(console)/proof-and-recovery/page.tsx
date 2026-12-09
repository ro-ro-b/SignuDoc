import type { Metadata } from "next";
import Link from "next/link";
import {
  ArchiveRestore,
  ArrowRight,
  FileCheck2,
  FileSearch,
} from "lucide-react";

import { DualWordmark } from "@/components/layout/dual-wordmark";
import {
  mainnetIssuance,
  mainnetIssuanceNotice,
  mainnetAgreementVerificationSteps,
} from "@/components/products/product-content";
import { Button } from "@/components/ui/button";
import {
  documentVerificationPath,
  documentVerificationUrl,
} from "@/lib/demo-statement/policy";
import { currentSignuDocApp } from "@/lib/signudoc-app";
import CostsLink from "./costs-link";
import styles from "./guide.module.css";

export const metadata: Metadata = { title: "Proof and recovery" };

const tasks = [
  {
    id: "verify",
    label: "Check a signed agreement",
    input: "Verification bundle or sealed PDF and holder receipt",
    Icon: FileCheck2,
  },
  {
    id: "verify-issued",
    label: "Check an issued file",
    input: "Original PDF, PNG or JPEG and the issuer’s verification link",
    Icon: FileSearch,
  },
  {
    id: "recover",
    label: "Recover a file",
    input: "Recovery kit and access to the encrypted copy",
    Icon: ArchiveRestore,
  },
];

const referenceSections = [
  { id: "public-record", label: "What proof shows" },
  { id: "ipfs", label: "How encrypted backup works" },
  { id: "installation", label: "Restore an installation" },
];

const agreementResults = [
  [
    "File unchanged since sealing",
    "The seal and recorded signing evidence match the PDF.",
  ],
  [
    "PDF differs from the sealed copy",
    "Use the sender’s verification bundle or check that the sealed PDF and receipt belong together.",
  ],
  [
    "Not verified",
    "Ask the sender for the sealed PDF and its matching receipt.",
  ],
  [
    "Verification incomplete",
    "Read the details and retry when the required record is available.",
  ],
  [
    "The public record is still settling",
    "Wait a minute or two, then select Check again.",
  ],
];

const offlineCommand = [
  "node scripts/recover-dual-archive.ts",
  "  --kit recovery.json",
  "  --asset encrypted.json",
  "  --evidence evidence.json",
  "  --evidence-sha256 EVIDENCE_HASH",
  "  --out recovered.pdf",
].join(" \\\n");

export default function ProofAndRecoveryPage() {
  const app = currentSignuDocApp();
  if (app === "issuance" && process.env.DUAL_WORKSPACE_NETWORK === "mainnet") {
    return (
      <article className={styles.guide}>
        <header className={styles.intro}>
          <div>
            <h1>Proof and recovery</h1>
            <p>{mainnetIssuanceNotice}</p>
          </div>
        </header>
        <div className={styles.body}>
          <section aria-labelledby="verify-heading">
            <h2 id="verify-heading">Check a sealed agreement</h2>
            <ol>
              {mainnetAgreementVerificationSteps.map(({ name, description }) => (
                <li key={name}>{description}</li>
              ))}
            </ol>
            <Button asChild>
              <a href={mainnetIssuance.publicLink.href}>
                {mainnetIssuance.publicLink.label}{" "}
                <ArrowRight aria-hidden="true" />
              </a>
            </Button>
            <p>
              Ask the sender for another copy if you lose the sealed PDF or its
              receipt.
            </p>
          </section>
          <section aria-labelledby="verify-issued-heading">
            <h2 id="verify-issued-heading">Check an issued document</h2>
            <p>
              Get the original file and its verification link from the issuer.
              If they kept an encrypted backup, ask them to recover that copy.
            </p>
            <Button asChild variant="outline">
              <a href={mainnetIssuance.issuedFileLink.href}>
                {mainnetIssuance.issuedFileLink.label}{" "}
                <ArrowRight aria-hidden="true" />
              </a>
            </Button>
          </section>
        </div>
      </article>
    );
  }
  const showAgreement = app !== "issuance";
  const showIssuance = app !== "agreements";
  const visibleTasks = tasks.filter(
    ({ id }) =>
      (id !== "verify" || showAgreement) &&
      (id !== "verify-issued" || showIssuance),
  );
  const sections = [...visibleTasks, ...referenceSections];

  return (
    <article className={styles.guide}>
      <header className={styles.intro}>
        <div>
          <h1>Proof and recovery</h1>
          <p>
            Check that a file matches its record, look for a later version, or
            recover a copy from an encrypted backup.
          </p>
        </div>
        {showAgreement && (
          <Button asChild variant="outline">
            <Link href="/quote/sample">
              Try a sample quote <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        )}
      </header>
      <nav aria-label="Choose a task">
        <ul className={styles.tasks} role="list">
          {visibleTasks.map(({ id, label, input, Icon }) => (
            <li key={id}>
              <a href={"#" + id}>
                <span className={styles.taskIcon}>
                  <Icon aria-hidden="true" size={20} />
                </span>
                <span>
                  <strong>{label}</strong>
                  <span>{input}</span>
                </span>
                <ArrowRight
                  className={styles.taskArrow}
                  aria-hidden="true"
                  size={17}
                />
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div className={styles.layout}>
        <nav aria-labelledby="guide-contents" className={styles.contents}>
          <h2 id="guide-contents">On this page</h2>
          <ul role="list">
            {sections.map(({ id, label }) => (
              <li key={id}>
                <a href={"#" + id}>{label}</a>
              </li>
            ))}
          </ul>
        </nav>
        <div className={styles.body}>
          {showAgreement && (
            <section id="verify" aria-labelledby="verify-heading" tabIndex={-1}>
              <h2 id="verify-heading">Check a signed agreement</h2>
              <p>
                For quotes, contracts and other agreements signed through
                SignuDoc.
              </p>
              <ol>
                <li>
                  Ask the sender for the <strong>verification bundle</strong> or
                  the <strong>sealed PDF</strong> and its matching{" "}
                  <strong>holder receipt</strong> if it has one. For older
                  public agreements, ask for the verification link if you need a
                  reference.
                </li>
                <li>
                  Open the verifier on the SignuDoc site that issued the
                  agreement and select <strong>Choose a PDF or bundle</strong>.
                  If your receipt is a separate file, select{" "}
                  <strong>Add a holder receipt</strong> first.
                </li>
                <li>
                  Look for <strong>File unchanged since sealing</strong>. Check
                  the <strong>PDF seal</strong> and{" "}
                  <strong>Agreement record</strong> results separately. For an
                  ML-DSA-65 seal, the first result names NIST FIPS 204
                  ML-DSA-65. Earlier PDFs can carry an RSA seal. Then read the
                  version status for the agreement.
                </li>
              </ol>
              <Button asChild>
                <a href="/verify/tenant">
                  Open agreement verifier <ArrowRight aria-hidden="true" />
                </a>
              </Button>
              <dl className={styles.results}>
                {agreementResults.map(([label, guidance]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{guidance}</dd>
                  </div>
                ))}
              </dl>
              <div className={styles.note}>
                <h3>Check which terms apply</h3>
                <p>
                  If a later signed version appears, use its link if shown, or
                  ask the sender for that PDF and matching receipt. If the
                  current terms are unconfirmed, confirm them with the sender
                  before booking, paying or invoicing.
                </p>
              </div>
              <details className={styles.disclosure}>
                <summary>
                  Check a holder receipt if the issuing site is unavailable
                </summary>
                <p>
                  Ask the sender for the receipt’s SHA-256 through a separate
                  trusted channel. In another SignuDoc installation’s agreement
                  verifier, add the receipt and use{" "}
                  <strong>Check with a trusted receipt fingerprint</strong>.
                  This checks the receipt against the live public record. Ask
                  the sender about later signed versions.
                </p>
              </details>
              <details className={styles.disclosure}>
                <summary>
                  What leaves my device during an agreement check?
                </summary>
                <p>
                  The PDF and holder receipt stay on your device. For an
                  issuing-site check of a private agreement, the receipt
                  fingerprint and public record ID are sent to that site. The
                  browser reads the public signing history from <DualWordmark />
                  .
                </p>
              </details>
            </section>
          )}

          {showIssuance && (
            <section
              id="verify-issued"
              aria-labelledby="verify-issued-heading"
              tabIndex={-1}
            >
              <h2 id="verify-issued-heading">Check an issued file</h2>
              <p>
                For a PDF, PNG or JPEG issued with a SignuDoc verification link.
              </p>
              <ol>
                <li>
                  Get the original file and verification link from the issuer.
                </li>
                <li>
                  Open that link and choose the file in the verifier. The
                  recipient can do this without signing in.
                </li>
                <li>
                  Read the file match, issuer identity and current status
                  separately. <strong>Current</strong> means the issuer still
                  lists that version as current. If it is{" "}
                  <strong>Replaced</strong>, ask for the replacement and its
                  link. If it is
                  <strong> Withdrawn</strong> or status is unavailable, confirm
                  with the issuer before relying on it.
                </li>
              </ol>
              <Button asChild>
                <a href={app === "agents" ? documentVerificationUrl() : documentVerificationPath()}>
                  Open public verifier <ArrowRight aria-hidden="true" />
                </a>
              </Button>
              <div className={styles.note}>
                <h3>Try issuing a fictional file in Sandbox</h3>
                <p>
                  Download a{" "}
                  <a href="/issuance-examples/student-transcript.pdf" download>
                    student transcript (PDF)
                  </a>{" "}
                  or an{" "}
                  <a href="/issuance-examples/artwork-approval.png" download>
                    artwork approval (PNG)
                  </a>
                  . Issue it in your workspace before using it with the
                  verifier.
                </p>
              </div>
              <div className={styles.note}>
                <h3>Check who issued it</h3>
                <p>
                  A file match ties those bytes to the issuance record. Review
                  the issuer result and confirm the source through a trusted
                  channel when the issuer’s identity or the file’s contents
                  matter.
                </p>
              </div>
            </section>
          )}

          <section id="recover" aria-labelledby="recover-heading" tabIndex={-1}>
            <h2 id="recover-heading">
              {showIssuance ? "Recover a file" : "Recover a PDF"}
            </h2>
            {showAgreement && (
              <p>
                If you only lost the email for a signed agreement, try
                downloading the sealed PDF and holder receipt again from{" "}
                <Link href="/workspace/agreements">Prepare &amp; send</Link>.
                Use the matching recovery path if you need an archived copy.
              </p>
            )}
            <div className={styles.paths}>
              {showAgreement && (
                <div>
                  <h3>Sealed agreement archive</h3>
                  <ol>
                    <li>
                      As workspace owner, open the completed agreement in{" "}
                      <strong>Prepare &amp; send</strong>. Under{" "}
                      <strong>Sealed PDF archive</strong>, select{" "}
                      <strong>Archive sealed PDF</strong>. Save the owner key if
                      prompted and review any fees before confirming.
                    </li>
                    <li>
                      Keep the recovery kit, encrypted copy and verification
                      evidence from the same archive revision. Record the
                      displayed verification evidence SHA-256 separately.
                    </li>
                    <li>
                      If <strong>Recover from Filebase</strong> is available,
                      select it and choose your owner key. Download the
                      recovered PDF and check it with the agreement verifier.
                      Use the offline steps below when you have the saved files.
                    </li>
                  </ol>
                </div>
              )}
              {showIssuance && (
                <div>
                  <h3>Issued file backup</h3>
                  <ol>
                    <li>
                      Where <strong>Issue a file</strong> and backup storage
                      are available, open <strong>Encrypted IPFS backup</strong>{" "}
                      on the receipt or in Recent documents.
                    </li>
                    <li>
                      Choose the exact original file (up to 2 MiB) if prompted
                      and select <strong>Prepare backup</strong>. Download the
                      recovery kit, save the encrypted backup and use{" "}
                      <strong>Check backup</strong> to check availability.
                    </li>
                    <li>
                      Return to that document’s backup panel. Choose your
                      recovery kit, select <strong>Recover file</strong>, then{" "}
                      <strong>Download recovered file</strong>. Check it using
                      the issuer’s verification link.
                    </li>
                  </ol>
                </div>
              )}
            </div>
            <div className={styles.note}>
              <h3>Keep recovery files before you need them</h3>
              <p>
                Keep the kit private. Recovery needs the matching encrypted copy
                from a storage provider or your own saved copy. For a live check
                after recovery, keep{" "}
                {showAgreement && showIssuance
                  ? "the signing receipt or the issued file’s verification link"
                  : showAgreement
                    ? "the signing receipt"
                    : "the issued file’s verification link"}{" "}
                too.
              </p>
            </div>
            {showAgreement && (
              <details className={styles.disclosure}>
                <summary>Recover a sealed agreement offline</summary>
                <p>
                  Use Node.js 24 and an installed SignuDoc checkout. Use the
                  files from the same archive revision and replace EVIDENCE_HASH
                  with the SHA-256 you saved separately.
                </p>
                <pre>
                  <code>{offlineCommand}</code>
                </pre>
                <p>
                  This checks the recovered PDF against the record saved with
                  the evidence. Use the agreement verifier for a live check.
                </p>
              </details>
            )}
          </section>

          <section
            id="public-record"
            aria-labelledby="public-heading"
            tabIndex={-1}
          >
            <h2 id="public-heading">What proof shows</h2>
            {showAgreement ? (
              <>
                <p>
                  SignuDoc compares the PDF and its evidence to the record on{" "}
                  <DualWordmark />. A fingerprint is calculated from the file’s
                  bytes, so changing a price after signing changes the
                  fingerprint. Try the original and changed copies in the{" "}
                  <Link href="/quote/sample">sample quote</Link>.
                </p>
                <dl className={styles.paths}>
                  <div>
                    <dt>Public agreement record</dt>
                    <dd>
                      Newer private agreements publish stage fingerprints,
                      record and template IDs, the owner’s wallet address,
                      actions and times. Older agreements can expose more
                      detail.
                    </dd>
                  </div>
                  <div>
                    <dt>Files you share</dt>
                    <dd>
                      The sealed PDF contains the terms and signatures. The
                      holder receipt holds signing details needed to verify
                      newer private agreements. Share both with the intended
                      recipient.
                    </dd>
                  </div>
                </dl>
                <p>
                  Signer identity and authority, the legal effect of an
                  agreement and whether the promised work happened each require
                  separate evidence.
                </p>
                <CostsLink />
              </>
            ) : (
              <>
                <dl className={styles.results}>
                  <div>
                    <dt>File fingerprint</dt>
                    <dd>
                      Your browser calculates the file’s SHA-256 fingerprint and
                      compares it with the one in the signed receipt. A match
                      shows the file is identical to the issued copy.
                    </dd>
                  </div>
                  <div>
                    <dt>Receipt signatures</dt>
                    <dd>
                      Version 3 receipts use NIST FIPS 204 ML-DSA-65 alongside
                      ECDSA P-256. Look for both signatures passing in the
                      verification result. Earlier receipts use their original
                      ECDSA P-256 signature.
                    </dd>
                  </div>
                  <div>
                    <dt>Dual issuance record</dt>
                    <dd>
                      Dual records the signed receipt’s fingerprint. The
                      verifier matches that fingerprint to the public issuance
                      record.
                    </dd>
                  </div>
                </dl>
                <p>
                  Review the issuer result and version status separately. The
                  recipient needs the original file and its verification link.
                </p>
              </>
            )}
          </section>

          <section id="ipfs" aria-labelledby="ipfs-heading" tabIndex={-1}>
            <h2 id="ipfs-heading">How encrypted backup works</h2>
            <p>
              IPFS gives the encrypted file an address based on its contents. A
              provider keeping a copy at that address can return the same bytes.
              A second provider can help if it also holds the copy. Recovery
              requires both the matching key and access to the encrypted bytes.
            </p>
          </section>

          <section
            id="installation"
            aria-labelledby="installation-heading"
            tabIndex={-1}
          >
            <h2 id="installation-heading">Restore a SignuDoc installation</h2>
            <p>
              Ask your installation administrator about the optional daily
              backup of the database and stored files. The administrator uses
              the backup and restore runbook,{" "}
              <code>docs/backup-and-restore.md</code>
              in the SignuDoc checkout, to verify a ready snapshot and restore
              it into an empty database and private storage. A document’s
              recovery kit opens its own file.
            </p>
          </section>
        </div>
      </div>
    </article>
  );
}
