import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  ChevronDown,
  ShieldCheck,
} from "lucide-react";

import { issuerDocumentLabels } from "../../../public/verify/statement/receipt.mjs";
import { DualText } from "@/components/layout/dual-wordmark";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { readWorkspacePageView } from "@/lib/dual-workspace/page-session";
import { signuDocAppHome, signuDocNetworkName, type SignuDocApp } from "@/lib/signudoc-app";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";
import { requiresPostQuantumSeal } from "@/lib/utils/env";

import { CoBrand } from "./co-brand";
import { LandingExample } from "./landing-example";
import { ProductMark } from "./product-brand";
import {
  installedProductLinks,
  issuancePurposeGroups,
  mainnetIssuance,
  postQuantumSigningCopy,
  productContentForNetwork,
  productDestinations,
  sandboxIssuanceHome,
} from "./product-content";
import { WorkspaceAppSwitcher } from "./workspace-app-switcher";

import styles from "./product-landing.module.css";

const stories = {
  agents: {
    headline: "See exactly what your agent",
    emphasis: "delivered.",
    intro:
      "Give an agent a private brief, review the signed delivery and keep a receipt of the work you accept.",
    dualTitle: "Why record acceptance on Dual?",
    dualReason:
      "The chat can disappear and the receipt still works. Each agent can match its private receipt to the same public fingerprint on Dual. That settles which delivery the buyer accepted while keeping the answer private.",
    signatureTitle: "Where post-quantum protection applies",
    signatureReason:
      "Claude’s delivery uses Ed25519. For documents you may need to verify years from now, SignuDoc supports ML-DSA-65 agreement seals. New issuance receipts pair ML-DSA-65 with ECDSA P-256. ML-DSA-65 is designed to resist future quantum forgery.",
    workflow: "From a private brief to an accepted delivery",
    guide: "Follow a paired review",
    path: "/read/guides/paired-sandbox-review",
    question: "What does the delivery signature prove?",
    answer:
      "It lets you check who signed the delivery and whether the file has changed since signing. You decide whether the work answers your brief before you accept it.",
    secondQuestion: "What can someone see on Dual?",
    secondAnswer:
      "When you publish an acceptance receipt, anyone can check its fingerprint on Dual. The brief and signed answer stay private. Someone with the receipt can check which delivery you accepted.",
  },
  agreements: {
    headline: "Know which agreement",
    emphasis: "you signed.",
    intro:
      "Two signed quotes land on your desk. Which price do you pay? Check the seal, match the agreement to its record on Dual, and see whether a signed amendment you hold changed the deal.",
    dualTitle: "Why check the agreement on Dual?",
    dualReason:
      "Both parties can compare their sealed copy and holder receipt with the same public completion record. In this example, the A$1,250 quote still passes its seal check. The linked A$1,450 amendment tells the holder which price replaced it.",
    signatureTitle: "Why use a post-quantum PDF seal?",
    signatureReason:
      "An agreement may still matter years after the last signature. ML-DSA-65 is designed to resist forgery even if future quantum computers can break today’s classical signatures. The verifier identifies the algorithm used on the PDF you supply.",
    workflow: "From the first draft to a sealed copy",
    guide: "Follow a quote through signing",
    path: "#signing-walkthrough",
    question: "What should I give the other party?",
    answer:
      "Share the verification bundle. It contains the sealed PDF and its holder receipt. The recipient can open the agreement verifier to check the PDF seal and match the agreement to its Dual record.",
    secondQuestion: "What if someone signs an amendment?",
    secondAnswer:
      "A signed original can still pass its seal check after a price changes. Check the version result separately. SignuDoc can identify a superseded term when the linked signed amendment is visible to the holder.",
  },
  issuance: {
    headline: "Issue and verify",
    emphasis: "documents and images",
    intro:
      "Share a PDF, JPEG or PNG with a verification link. Anyone with the file and link can check for an exact match, see available issuer evidence and check whether the issuer has replaced or withdrawn it.",
    dualTitle: "Why check a receipt on Dual?",
    dualReason:
      "An email can carry a replacement PDF and a replacement receipt together. Dual gives the recipient a separate record of the receipt the issuer registered. In the example, the receipt still matches Dual, but changing 12 boxes to 21 makes the PDF fail its own check.",
    signatureTitle: "Why add a post-quantum signature?",
    signatureReason:
      "New issuance receipts use ECDSA P-256 alongside the post-quantum ML-DSA-65 signature. The verifier checks both. ML-DSA-65 is designed to resist future quantum forgery, which matters for transcripts and certificates people may rely on for decades.",
    workflow: "From your original to their verified copy",
    guide: "Read the verification guide",
    path: "/read/verification",
    question: "What happens if someone edits the file?",
    answer:
      "Changing the file changes its fingerprint. Even if the original receipt still passes both signature checks and matches the Dual record, the edited file fails the file check. Cropping or recompressing an image also changes its fingerprint.",
    secondQuestion: "What does an exact file match confirm?",
    secondAnswer:
      "The file matches the version registered by the issuer. Confirm grades, ownership, licence terms or other details with the issuer or their official records. Your browser checks the file on your device.",
  },
  mainnetIssuance: {
    headline: "Issue and verify",
    emphasis: "documents and images",
    intro:
      "Issue original PDFs, JPEGs and PNGs on Dual Mainnet. Recipients can check the exact file with its verification link, without signing in.",
    dualTitle: "Why compare the file with Dual?",
    dualReason:
      "The recipient can compare the issuer’s signed receipt with the public issuance record on Dual Mainnet.",
    signatureTitle: "Where post-quantum signatures apply",
    signatureReason:
      "New issuance receipts use ML-DSA-65 and ECDSA P-256. The public checker verifies both signatures and compares the selected file to its signed fingerprint.",
    workflow: "From an original file to a verifiable receipt",
    guide: "Read the verification guide",
    path: "/read/verification",
    question: "Who can issue on Mainnet?",
    answer:
      "Owners of enrolled workspaces can issue files after reviewing the network fees for the exact file and purpose.",
    secondQuestion: "What do I need to check an issued file?",
    secondAnswer:
      "Open the issuer’s verification link and select the PDF, JPEG or PNG you received. The verifier compares it with the signed receipt and shows available issuer evidence. Ask the issuer about newer versions or withdrawals.",
  },
} as const;

export async function ProductHome({
  app,
  mainnet,
}: {
  app: SignuDocApp;
  mainnet: boolean;
}) {
  const workspace = await readWorkspacePageView();
  const active = workspace?.view.step === "active";
  return (
    <ProductLanding
      app={app}
      mainnet={mainnet}
      postQuantumCopy={postQuantumSigningCopy(
        app,
        mainnet,
        requiresPostQuantumSeal(),
      )}
      workspaceHref={
        active ? signuDocAppHome(app) : "/workspace/start?mode=sign-in"
      }
      workspaceLabel={active ? "Open workspace" : "Sign in to workspace"}
    />
  );
}

function ProductLanding({
  app,
  mainnet,
  postQuantumCopy,
  workspaceHref,
  workspaceLabel,
}: {
  app: SignuDocApp;
  mainnet: boolean;
  postQuantumCopy?: string;
  workspaceHref: string;
  workspaceLabel: string;
}) {
  const product = productContentForNetwork(app, mainnet);
  const verificationFirst = mainnet && app === "issuance";
  const story = stories[verificationFirst ? "mainnetIssuance" : app];
  const origins = signuDocAppLinks();
  const links = installedProductLinks(app, origins);
  const docs = mainnet ? "/docs" : links.documentation.href;
  const apps = productDestinations(origins, app, "/", mainnet);
  const workspace = { href: workspaceHref, label: workspaceLabel };
  const localAgreements =
    app === "agreements" && process.env.SIGNUDOC_LOCAL_INSTALL === "1";
  const inboxUrl = localAgreements ? process.env.SIGNUDOC_LOCAL_INBOX_URL : undefined;
  const actions = verificationFirst
    ? [workspace, mainnetIssuance.issuedFileLink]
    : [workspace, product.publicLink];

  return (
    <div
      className={styles.site}
      data-product={app}
      data-network={mainnet ? "mainnet" : "sandbox"}
    >
      <a className={styles.skip} href="#main-content">
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.bar}>
          <CoBrand
            href="/"
            label={
              verificationFirst
                ? "Dual x SignuDoc home"
                : `Dual x SignuDoc ${product.name} home`
            }
          />
          <nav aria-label="SignuDoc links" className={styles.navigation}>
            <a href={docs} className={styles.docsLink}>
              <BookOpen aria-hidden="true" />
              <span>Documentation</span>
            </a>
            <WorkspaceAppSwitcher
              apps={apps}
              showDirectory
              compactOnSmallScreens
            />
          </nav>
        </div>
      </header>
      <main id="main-content" tabIndex={-1}>
        <section className={styles.hero} aria-labelledby="product-headline">
          <div className={styles.heroInner}>
            <div className={styles.intro}>
              <p className={styles.identity}>
                <ProductMark
                  app={app}
                  className="size-8 rounded-lg [&_svg]:size-4"
                />
                <strong>{product.name}</strong>
                <span className={styles.network}>
                  {signuDocNetworkName(mainnet)}
                </span>
              </p>
              <h1 id="product-headline">
                {story.headline} <em>{story.emphasis}</em>
              </h1>
              <p className={styles.description}>{story.intro}</p>
              <div className={styles.actions}>
                {actions.map(({ href, label }, index) => (
                  <a
                    className={index === 0 ? styles.primary : styles.secondary}
                    key={href}
                    href={href}
                  >
                    {label}
                    {index === 0 && <ArrowRight aria-hidden="true" />}
                  </a>
                ))}
              </div>
              {localAgreements && (
                <p className={styles.networkNotice}>
                  <a href="/login">Local signing setup and sign-in</a>
                  {inboxUrl && process.env.EMAIL_DRIVER === "capture" && (
                    <> · <a href={inboxUrl}>Local email inbox</a></>
                  )}
                </p>
              )}
              {product.sandboxLink && (
                <p className={styles.networkNotice}>
                  <a href={product.sandboxLink.href}>
                    {product.sandboxLink.label}{" "}
                    <ArrowUpRight aria-hidden="true" />
                  </a>
                </p>
              )}
            </div>
            <div className={styles.example}>
              <LandingExample app={app} issuedFileVerifier={links.issuedFileVerifier} />
            </div>
          </div>
          <dl className={styles.proof} aria-label="What the checks establish">
            <div>
              <dt>
                <DualText>{story.dualTitle}</DualText>
              </dt>
              <dd>{story.dualReason}</dd>
            </div>
            <div>
              <dt>
                <ShieldCheck aria-hidden="true" />
                {story.signatureTitle}
              </dt>
              <dd>
                {app === "agreements" && postQuantumCopy && (
                  <>
                    <strong>
                      New agreement PDFs on this installation use ML-DSA-65
                      seals.
                    </strong>{" "}
                  </>
                )}
                {story.signatureReason}{" "}
                <a href="https://csrc.nist.gov/pubs/fips/204/final">
                  NIST FIPS 204
                </a>
              </dd>
            </div>
          </dl>
        </section>

        {app === "issuance" && (
          <section className={styles.uses} aria-labelledby="issuance-uses">
            <div className={styles.sectionHeader}>
              <h2 id="issuance-uses">
                What you can issue
              </h2>
              {mainnet && (
                <a className={styles.guide} href={sandboxIssuanceHome}>
                  Open Sandbox Issuance <ArrowUpRight aria-hidden="true" />
                </a>
              )}
            </div>
            <div className={styles.useGroups}>
              {issuancePurposeGroups.map(({ name, purposes }) => (
                <div key={name}>
                  <h3>{name}</h3>
                  <ul role="list">
                    {purposes.map((purpose) => (
                      <li key={purpose}>{issuerDocumentLabels[purpose]}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className={styles.workflow} aria-labelledby="workflow-title">
          <div className={styles.sectionHeader}>
            <h2 id="workflow-title">{story.workflow}</h2>
            <a className={styles.guide} href={(app === "issuance" ? "/docs" : docs) + story.path}>
              {story.guide} <ArrowUpRight aria-hidden="true" />
            </a>
          </div>
          <ol className={styles.steps} aria-label={`How ${product.name} works`}>
            {product.steps.map((step) => (
              <li key={step.name}>
                <h3>{step.name}</h3>
                <p>{step.description}</p>
              </li>
            ))}
          </ol>
        </section>

        {app === "issuance" && (
          <aside
            className={styles.transcript}
            aria-labelledby="transcript-title"
          >
            <div className={styles.caseCopy}>
              <p className={styles.caseLabel}>
                Academic transcript fraud · Example
              </p>
              <h2 id="transcript-title">Would an edited grade pass?</h2>
              <p>
                A registrar issues a transcript showing a Credit. An applicant
                changes it to a Distinction. An employer who checks that PDF
                against the registrar’s signed receipt gets a file mismatch. The
                grades stay off the public record.
              </p>
              <p>
                The employer still needs to confirm the issuing institution and
                the applicant’s identity. The registrar remains responsible for
                the grades it issues.
              </p>
              <p>
                In a South Australian case, a law firm hired an applicant who
                had falsified 21 grades. It discovered the changes when it
                compared two transcripts he had submitted.{" "}
                <a href="https://lpcc.sa.gov.au/upload/tribunal-and-court-decisions/2017/2017-02-10_Fadi%20Semaan_Fadi%20Semaan%20Supreme%20Court%20Decision.PDF#page=3">
                  Read the court’s findings (PDF)
                </a>
              </p>
            </div>
            <dl className={styles.gradeComparison}>
              <div>
                <dt>Registrar’s copy</dt>
                <dd>Credit</dd>
              </div>
              <div>
                <dt>Edited copy</dt>
                <dd>Distinction</dd>
              </div>
            </dl>
          </aside>
        )}

        <section className={styles.questions} aria-labelledby="evidence-title">
          <h2 id="evidence-title">Reading the evidence</h2>
          <div className={styles.answers}>
            {[
              [story.question, story.answer],
              [story.secondQuestion, story.secondAnswer],
            ].map(([question, answer]) => (
              <details key={question}>
                <summary>
                  {question}
                  <ChevronDown aria-hidden="true" />
                </summary>
                <p>{answer}</p>
              </details>
            ))}
          </div>
        </section>
      </main>
      <PublicLegalFooter className={styles.footer} showContact={false} />
    </div>
  );
}
