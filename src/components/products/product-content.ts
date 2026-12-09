import type { SignuDocApp } from "../../lib/signudoc-app.ts";

export const productIds = ["issuance", "agreements", "agents"] as const;

export const sandboxDocumentationLink = {
  href: "https://icbmatrix-signudoc-sandbox.vercel.app/docs",
  label: "Documentation",
} as const;

export const sandboxIssuanceHome = "https://signudoc-issuance-sandbox.vercel.app/";
export const sandboxIssuedFileVerifier = `${sandboxIssuanceHome}verify/statement/index.html`;

export function installedProductLinks(
  app: SignuDocApp | null,
  links: Partial<Record<SignuDocApp, string>> = {},
  local = process.env.SIGNUDOC_LOCAL_INSTALL === "1",
) {
  return {
    documentation: local
      ? { href: "/docs", label: sandboxDocumentationLink.label }
      : sandboxDocumentationLink,
    issuedFileVerifier: local
      ? issuedFileCheckHref(app, false, links)
      : sandboxIssuedFileVerifier,
  };
}

export const issuancePurposeGroups = [
  { name: "Education", purposes: ["student-transcript"] },
  {
    name: "Creative work and rights",
    purposes: ["artwork-approval", "image-licence", "art-certificate"],
  },
  {
    name: "Property and construction",
    purposes: ["rental-condition", "construction-inspection"],
  },
  {
    name: "Insurance and product safety",
    purposes: ["insurance-claim", "product-recall"],
  },
] as const;

type ProductContent = {
  name: string;
  description: string;
  steps: readonly { name: string; description: string }[];
  publicLink: { href: string; label: string };
  sandboxLink?: { href: string; label: string };
};

export const productContent: Record<SignuDocApp, ProductContent> = {
  issuance: {
    name: "Issuance",
    description:
      "Issue PDFs, JPEGs and PNGs with a signed receipt. Recipients can verify the exact file without an account.",
    steps: [
      {
        name: "Review what you’re issuing",
        description:
          "Choose the PDF, JPEG or PNG, select its purpose and check it against your organisation’s records.",
      },
      {
        name: "Issue and share",
        description:
          "SignuDoc signs a receipt for that exact file and records its fingerprint on Dual. Send the recipient the issued file and its verification link.",
      },
      {
        name: "Verify the copy",
        description:
          "Recipients compare the file with the signed receipt and see available issuer evidence and issuance status.",
      },
    ],
    publicLink: {
      href: "/verify/statement/index.html",
      label: "Verify an issued file",
    },
  },
  agreements: {
    name: "Agreements",
    description:
      "Prepare PDFs for signature, track each signer’s progress and download the signed copy and its receipt.",
    steps: [
      {
        name: "Prepare an agreement",
        description:
          "Upload a PDF or start from a template. Add signers and place fields.",
      },
      {
        name: "Send for signing",
        description:
          "Invite each signer when it’s their turn and track progress in your workspace.",
      },
      {
        name: "Keep the proof",
        description:
          "Get the sealed PDF and its matching holder receipt when signing is complete.",
      },
    ],
    publicLink: { href: "/verify/tenant", label: "Verify a signed agreement" },
  },
  agents: {
    name: "Agents",
    description:
      "Give an agent a private brief, track the work and check the signed delivery before you accept it.",
    steps: [
      {
        name: "Design the job",
        description: "Start from an editable playbook. Set the output, deadline and checks the delivery must pass.",
      },
      {
        name: "Run the work",
        description: "Use your work queue to answer questions, review quotes and keep track of deadlines. Connected agents can read the same queue with permission.",
      },
      {
        name: "Check the delivery",
        description: "Verify the seller’s signature, compare the delivered file and keep a private record of your decision.",
      },
    ],
    publicLink: { href: "/agent-jobs/request", label: "Try a job playbook" },
  },
};

export const mainnetIssuanceNotice =
  "An enrolled workspace owner can issue PDFs, JPEGs and PNGs on Mainnet after reviewing the network fees.";

export const mainnetAgreementVerificationSteps = [
    {
      name: "Get both files",
      description: "Ask the sender for the sealed PDF and its holder receipt.",
    },
    {
      name: "Check the agreement",
      description:
        "Add the holder receipt and choose the PDF. The files stay on your device.",
    },
    {
      name: "Review the evidence",
      description:
        "See whether the file matches the seal and the signing steps recorded on Dual.",
    },
];

export const mainnetIssuance = {
  name: productContent.issuance.name,
  description:
    "Issue and verify original PDFs, JPEGs and PNGs on Mainnet. Recipients can check the exact file without an account.",
  steps: [
    productContent.issuance.steps[0],
    { name: "Review the fee and issue", description: "Review the exact file, purpose and Mainnet network fee before issuing and sharing the original with its verification link." },
    productContent.issuance.steps[2],
  ],
  publicLink: { href: "/verify/tenant", label: "Verify a sealed agreement" },
  issuedFileLink: {
    href: "https://signudoc-issuance-mainnet.vercel.app/verify/statement/index.html?network=mainnet",
    label: "Verify an issued file",
  },
  sandboxLink: {
    href: sandboxIssuedFileVerifier,
    label: "Verify an issued file in Sandbox",
  },
} satisfies ProductContent & { issuedFileLink: ProductContent["publicLink"] };

/** A combined gateway can share a database while only the Issuance app has the issuer registry. */
export function issuedFileCheckHref(
  app: SignuDocApp | null,
  mainnet: boolean,
  links: Partial<Record<SignuDocApp, string>>,
) {
  const path = productContent.issuance.publicLink.href + (mainnet ? "?network=mainnet" : "");
  if (app === "issuance") return path;
  if (links.issuance) return new URL(path, links.issuance).href;
  if (mainnet) return mainnetIssuance.issuedFileLink.href;
  return app ? undefined : path;
}

export function productContentForNetwork(
  app: SignuDocApp,
  mainnet: boolean,
): ProductContent {
  return app === "issuance" && mainnet ? mainnetIssuance : productContent[app];
}

export function postQuantumSigningCopy(
  app: SignuDocApp,
  mainnet: boolean,
  requiresPostQuantumSeal = false,
): string | undefined {
  if (app === "agreements" && requiresPostQuantumSeal) {
    return "SignuDoc uses the post-quantum ML-DSA-65 signature algorithm when it seals a new agreement PDF.";
  }
  if (app === "issuance") {
    return `New ${mainnet ? "Mainnet " : ""}issuance receipts include a post-quantum ML-DSA-65 signature alongside ECDSA P-256.`;
  }
}

export function productTitle(app: SignuDocApp): string {
  return `SignuDoc ${productContent[app].name}`;
}

export type ProductDestination = { app: SignuDocApp; href: string; current: boolean };

export function productDestinations(
  links: Partial<Record<SignuDocApp, string>>,
  current: SignuDocApp | null,
  destination: "/" | "/workspace" = "/",
  mainnet = false,
): ProductDestination[] {
  return productIds.flatMap<ProductDestination>((app) => {
    const publicPath = app === "issuance" && mainnet ? "/document-issuance" : "/";
    if (app === current) {
      return [{ app, href: destination === "/" ? publicPath : destination, current: true }];
    }
    const origin = links[app];
    if (!origin) return [];
    // The destination's same-site workspace navigation can use its existing Strict session cookie.
    const href =
      destination === "/"
        ? publicPath === "/" ? origin : new URL(publicPath, origin).href
        : new URL("/workspace/switch", origin).href;
    return [{ app, href, current: false }];
  });
}
