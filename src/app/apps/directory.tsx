import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CircleCheck,
  CircleX,
  ClipboardList,
  FileCheck2,
  FileText,
  PanelsTopLeft,
  ReceiptText,
  ShieldCheck,
  Signature,
} from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";

import { DualWordmark } from "@/components/layout/dual-wordmark";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import { CoBrand } from "@/components/products/co-brand";
import { ProductMark } from "@/components/products/product-brand";
import {
  installedProductLinks,
  productContentForNetwork,
  productDestinations,
  type ProductDestination,
} from "@/components/products/product-content";
import { currentSignuDocApp, type SignuDocApp } from "@/lib/signudoc-app";
import { signuDocAppLinks } from "@/lib/signudoc-app-links";

import styles from "./directory.module.css";

const inventoryCases = [
  {
    id: "original",
    title: "Issued original",
    count: "12 boxes",
    action: "Verify original",
    verdict: "File matches",
    StatusIcon: CircleCheck,
  },
  {
    id: "altered",
    title: "Altered copy",
    count: "21 boxes",
    action: "Verify altered copy",
    verdict: "File differs",
    StatusIcon: CircleX,
  },
] as const;

export const directoryMetadata: Metadata = {
  title: "Dual × SignuDoc | Post-quantum verification",
  description:
    "Verify issued documents and images, sealed agreements and accepted agent deliveries with SignuDoc receipts and public records on Dual.",
};

function ProductIllustration({ app }: { app: SignuDocApp }) {
  return (
    <div className={styles.illustration} aria-hidden="true">
      {app === "issuance" && (
        <div className={styles.issuanceArt}>
          <div className={styles.inventorySheet}>
            <FileText />
            <strong>
              Archive inventory
            </strong>
            <span>Paperbark Room</span>
          </div>
          <div className={styles.receiptSheet}>
            <ReceiptText />
            <span>Issuer’s receipt</span>
          </div>
        </div>
      )}
      {app === "agreements" && (
        <div className={styles.quoteSheet}>
          <span className={styles.quoteLabel}>Service quote</span>
          <div className={styles.signatureRule}>
            <Signature />
          </div>
          <span className={styles.seal}>
            <FileCheck2 /> PDF seal
          </span>
        </div>
      )}
      {app === "agents" && (
        <div className={styles.handoff}>
          <span className={styles.brief}>
            <ClipboardList /> Private brief
          </span>
          <ArrowRight className={styles.handoffArrow} />
          <span className={styles.delivery}>
            <FileCheck2 /> Signed delivery
          </span>
        </div>
      )}
    </div>
  );
}

function DirectoryCard({
  destination,
  mainnet,
}: {
  destination: ProductDestination;
  mainnet: boolean;
}) {
  const { app, current, href } = destination;
  const product = productContentForNetwork(app, mainnet);
  const heading = `app-${app}`;
  const action = `action-${app}`;

  return (
    <li className={styles.card} data-product={app}>
      <a
        aria-labelledby={`${heading} ${action}`}
        className={styles.cardLink}
        href={href}
      >
        <div className={styles.cardHeading}>
          <ProductMark app={app} className="size-8 rounded-md [&_svg]:size-4" />
          <h3 id={heading}>{product.name}</h3>
        </div>
        <ProductIllustration app={app} />
        <p className={styles.cardDescription}>{product.description}</p>
        <span className={styles.cardAction} id={action}>
          {current && !(mainnet && app === "issuance")
            ? "Return to app"
            : "Open app"}
          <ArrowRight aria-hidden="true" />
        </span>
      </a>
    </li>
  );
}

function InventoryDemo({ verifier }: { verifier: string }) {
  return (
    <section className={styles.demo} id="live-proof" aria-labelledby="pdf-demo">
      <header className={styles.demoHeader}>
        <div>
          <h2 id="pdf-demo">One edit. Two results.</h2>
          <p>Try both copies of a sample inventory in Sandbox.</p>
        </div>
        <DualWordmark />
      </header>
      <div className={styles.demoFiles}>
        {inventoryCases.map(
          ({ id, title, count, action, verdict, StatusIcon }) => (
            <a
              aria-label={`${action} · ${count}`}
              className={styles.demoFile}
              data-copy={id}
              href={`${verifier}?demo=${id}`}
              key={id}
            >
              <span className={styles.demoPreview} aria-hidden="true">
                <FileText />
                <span>
                  <b>Archive inventory</b>
                  <small>Paperbark Room</small>
                </span>
              </span>
              <span>{title}</span>
              <strong>{count}</strong>
              <span className={styles.verdict}>
                <StatusIcon aria-hidden="true" /> {verdict}
              </span>
              <span className={styles.demoAction}>
                {action} <ArrowUpRight aria-hidden="true" />
              </span>
            </a>
          ),
        )}
      </div>
      <p className={styles.demoNote}>
        Both copies point to the same signed receipt. Changing the count makes
        the altered PDF fail.
      </p>
      <a
        className={styles.demoRecord}
        href="https://api-sandbox.dual.network/public/objects/6b1116d545ab78f7c4dce99d"
      >
        View the public record <ArrowUpRight aria-hidden="true" />
      </a>
    </section>
  );
}

export function AppDirectory() {
  const app = currentSignuDocApp();
  const mainnet = process.env.DUAL_WORKSPACE_NETWORK === "mainnet";
  const origins = signuDocAppLinks();
  const links = installedProductLinks(app, origins);
  const docsHref = app && !mainnet ? links.documentation.href : "/docs";
  const destinations = productDestinations(origins, app, "/", mainnet);

  return (
    <div
      className={styles.directory}
      data-product={app ?? undefined}
      data-network={mainnet ? "mainnet" : "sandbox"}
    >
      <a className={styles.skip} href="#main-content">
        Skip to content
      </a>
      <header className={styles.header}>
        <div className={styles.bar}>
          <CoBrand
            href={mainnet && app === "issuance" ? "/" : "/apps"}
            label="Dual x SignuDoc home"
          />
          <nav className={styles.navigation} aria-label="SignuDoc links">
            <Link className={styles.navLink} href={docsHref}>
              <BookOpen aria-hidden="true" />
              <span>{links.documentation.label}</span>
            </Link>
            {!app && destinations.length > 0 && (
              <Link className={styles.navLink} href="/workspace">
                <PanelsTopLeft aria-hidden="true" />
                <span>Open combined workspace</span>
              </Link>
            )}
          </nav>
        </div>
      </header>
      <main className={styles.main} id="main-content" tabIndex={-1}>
        <section className={styles.hero} aria-labelledby="homepage-title">
          <div className={styles.intro}>
            <div>
              <h1 id="homepage-title">
                Check the file <em>you received.</em>
              </h1>
              <p className={styles.summary}>
                Find out whether a document or image matches the issued copy,
                or check a signed agreement. Your file stays on your device.
              </p>
              <div className={styles.heroLinks}>
                <a
                  className={styles.primary}
                  href="/verify"
                >
                  Verify my file <ArrowRight aria-hidden="true" />
                </a>
                {destinations.length > 0 && (
                  <a className={styles.choose} href="#choose-an-app">
                    Choose an app <ArrowRight aria-hidden="true" />
                  </a>
                )}
              </div>
            </div>
            {links.issuedFileVerifier && <InventoryDemo verifier={links.issuedFileVerifier} />}
          </div>
          <dl className={styles.proof}>
            <div>
              <dt>
                <ShieldCheck aria-hidden="true" /> Post-quantum signatures
              </dt>
              <dd>
                New issuance receipts pair NIST FIPS 204 ML-DSA-65 with ECDSA
                P-256. SignuDoc also verifies ML-DSA-65 agreement seals.
                ML-DSA-65 is designed to resist future quantum forgery.
              </dd>
            </div>
            <div>
              <dt>
                Why <DualWordmark /> matters
              </dt>
              <dd>
                Dual holds a public fingerprint of the registered receipt. You
                can check it independently of the email you received. Your file
                stays on your device.
              </dd>
            </div>
            <div>
              <dt id="open-source">Open-source origins</dt>
              <dd>
                Kevin Rose created{" "}
                <a href="https://github.com/NYLLON-SOFTWARE/SignuDoc">
                  SignuDoc
                </a>{" "}
                as an open-source project under the MIT licence. These apps
                build on his work so recipients can check signed receipts
                against a public record on Dual.
              </dd>
            </div>
          </dl>
        </section>
        <section
          className={styles.catalog}
          id="choose-an-app"
          aria-labelledby="apps-title"
          tabIndex={-1}
        >
          <div className={styles.catalogIntro}>
            <h2 id="apps-title">Choose an app</h2>
          </div>
          {destinations.length > 0 ? (
            <ul aria-label="SignuDoc apps" className={styles.cards}>
              {destinations.map((destination) => (
                <DirectoryCard
                  destination={destination}
                  mainnet={mainnet}
                  key={destination.app}
                />
              ))}
            </ul>
          ) : (
            <Link className={styles.returnLink} href="/">
              Return to SignuDoc <ArrowRight aria-hidden="true" />
            </Link>
          )}
        </section>
        <section className={styles.support} aria-labelledby="provider-services">
          <h2 id="provider-services">
            Build a verification business with SignuDoc
          </h2>
          <p>
            Start with a customer you know. A training provider could hire you
            to connect SignuDoc to its student system, so every graduate gets a
            certificate that employers can check for themselves.
          </p>
          <p>
            You could charge a setup fee for the integration and a monthly fee
            to run the service and help resolve disputed certificates. The same
            model could help a design agency give printers a way to check which
            artwork its client approved.
          </p>
          <Link
            className={styles.choose}
            href={`${docsHref}#build-a-service-for-your-customers`}
          >
            Explore services you could offer <ArrowRight aria-hidden="true" />
          </Link>
        </section>
      </main>
      <PublicLegalFooter className={styles.footer} showContact={false} />
    </div>
  );
}
