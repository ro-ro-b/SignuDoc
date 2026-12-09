import Link from "next/link";

import { PublicDocumentShell } from "./public-document-shell";
import { getBranding } from "@/lib/settings";

const topics = {
  terms: {
    title: "Terms of use",
    description: "Find the terms that apply to your workspace or invitation.",
  },
  privacy: {
    title: "Privacy",
    description:
      "Find privacy information for your workspace, documents and signing invitations.",
  },
  accessibility: {
    title: "Accessibility",
    description:
      "Get help reviewing, verifying or signing a document in an accessible format.",
  },
  contact: {
    title: "Contact",
    description:
      "Get help with this SignuDoc installation, your workspace or a document.",
  },
} as const;

export async function InstallationInformation({
  topic,
}: {
  topic: keyof typeof topics;
}) {
  const brand = await getBranding();
  const details = topics[topic];

  return (
    <PublicDocumentShell {...details}>
      <section className="space-y-4">
        {topic === "terms" && (
          <>
            {brand.termsUrl ? (
              <a className="underline" href={brand.termsUrl}>
                Read the operator’s published terms
              </a>
            ) : (
              <p>
                Ask the workspace owner or the organization that sent your
                invitation for its applicable terms.
              </p>
            )}
            <p>
              <Link className="underline" href="/electronic-signatures">
                Read about supported electronic signatures and permitted uses
              </Link>
            </p>
          </>
        )}
        {topic === "privacy" && (
          <>
            {brand.privacyUrl ? (
              <a className="underline" href={brand.privacyUrl}>
                Read the operator’s privacy policy
              </a>
            ) : (
              <p>
                For questions about data held in a private workspace, contact
                the organization that manages the workspace.
              </p>
            )}
            <p>
              <Link className="underline" href="/signer-privacy">
                Read the privacy notice for people asked to sign
              </Link>
            </p>
          </>
        )}
        {topic === "accessibility" && (
          <>
            <p>
              If you need a different document format, ask the sender for an
              accessible copy. Include the document title and the format you
              need.
            </p>
            <p>
              For help using the site, describe the screen, the action you were
              trying to complete and any keyboard or assistive technology you
              used.
            </p>
          </>
        )}
        {topic === "contact" && (
          <>
            <p>
              For an invitation, missing receipt or question about a document,
              contact the person or organization that sent it. For workspace
              access, contact your workspace owner.
            </p>
            <p>
              For a verification problem, include the public verification
              reference and the message you saw. Keep private PDFs, receipts and
              sign-in codes out of support messages.
            </p>
          </>
        )}
        {brand.supportAddress ? (
          <p>
            Contact installation support at{" "}
            <a className="underline" href={`mailto:${brand.supportAddress}`}>
              {brand.supportAddress}
            </a>
            .
          </p>
        ) : (
          topic !== "contact" && (
            <p>
              <Link className="underline" href="/contact">
                Get help from the sender or workspace owner
              </Link>
            </p>
          )
        )}
      </section>
      <Link className="underline" href="/apps">
        All SignuDoc apps
      </Link>
    </PublicDocumentShell>
  );
}
