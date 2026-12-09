import { detectIssuanceFileType } from "./file-type.mjs";
import {
  classicalSignatureSuite,
  hybridSignatureSuite,
  issuerDocumentLabels,
  sandboxWorkspaceIssuerName,
} from "./receipt.mjs";
const outcomes = {
  pending: {
    title: "Checking file…",
    message: "Checking the signed receipt and its public record on Dual.",
    icon: "…",
  },
  verified: {
    title: "File matches the issued copy",
    message: "The file’s fingerprint matches the one in the signed receipt.",
    icon: "✓",
  },
  changed: {
    title: "File differs from the issued copy",
    message:
      "This copy differs from the file in the signed receipt. Ask the issuer for the original before relying on it.",
    icon: "!",
  },
  "wrong-document": {
    title: "Different file selected",
    message:
      "This PDF has a different verification reference from the link you opened. Choose the issued file that came with this link.",
    icon: "!",
  },
  unknown: {
    title: "No matching issuance record",
    message:
      "Use the verification link provided by the issuer, then choose the issued file.",
    icon: "?",
  },
  unavailable: {
    title: "Verification unavailable",
    message: "The issuance record could not be checked. Try again in a moment.",
    icon: "!",
  },
};

const identityOutcomes = {
  verified: {
    title: "Verified organisation",
    message:
      "The organisation’s official domain authorises the Dual account that issued this file.",
  },
  demo: {
    title: "Demo issuer",
    message: "This file was issued as a demonstration on Dual.",
  },
  unverified: {
    title: "Unverified organisation",
    message: "SignuDoc has no verified organisation identity for this file.",
  },
  revoked: {
    title: "Authorisation revoked",
    message: "The organisation’s authorisation in SignuDoc has been revoked.",
  },
  expired: {
    title: "Authorisation expired",
    message: "The organisation’s authorisation in SignuDoc has expired.",
  },
  unavailable: {
    title: "Identity check unavailable",
    message: "SignuDoc couldn’t check the organisation identity just now.",
  },
};

const bankTitles = {
  issued: {
    verified: "Bank statement matches the issued copy",
    changed: "PDF differs from the issued bank statement",
  },
  demo: {
    verified: "Sample bank statement matches the issued copy",
    changed: "PDF differs from the issued sample statement",
  },
};
const documentLabels = new Map(Object.entries(issuerDocumentLabels));

const byId = (id) => document.getElementById(id);
const fileInput = byId("file");
const result = byId("result");
const details = byId("result-details");
const evidence = byId("evidence");
const fileLabel = byId("result-file");
const identityPanel = byId("issuer-identity");
const dateFormat = new Intl.DateTimeFormat("en-AU", {
  dateStyle: "medium",
  timeZone: "UTC",
});

const params = new URLSearchParams(location.search);
const networks = params.getAll("network");
const mainnetHost =
  location.hostname === "signudoc-issuance-mainnet.vercel.app";
const mainnet = mainnetHost || networks[0] === "mainnet";
// The same files are also packaged at the root of the legacy standalone checker.
const integratedVerifier = /^\/verify\/statement(?:\/|$)/.test(location.pathname);
const issuanceOrigin = mainnet
  ? "https://api.dual.network"
  : "https://api-sandbox.dual.network";
const invalidNetwork =
  networks.length > 0 &&
  (networks.length !== 1 || networks[0] !== (mainnet ? "mainnet" : "sandbox"));
const shared = params.getAll("reference");
const sharedReference =
  shared.length === 1 &&
  (mainnet ? /^SDOC-[A-F0-9]{20}$/ : /^(?:SDOC|WCD)-[A-F0-9]{20}$/).test(
    shared[0],
  )
    ? shared[0]
    : undefined;
const invalidLink = invalidNetwork || (shared.length > 0 && !sharedReference);
// The fictional inventory is issuer-held. Its unchanged PDF has no embedded reference.
const demoReference = "SDOC-C4B7F2120896F82984C5";
const demos = params.getAll("demo");
const demo = demos[0];
if (integratedVerifier || mainnet) {
  byId("issuance-home").href = new URL("/", location.origin).href;
  byId("issuance-docs").href = new URL("/docs", location.origin).href;
}
if (mainnet) {
  byId("issuance-network").textContent = "Dual Mainnet";
  byId("intro-copy").textContent =
    "Check whether your file matches the issued copy and view the issuance evidence on Dual Mainnet.";
  byId("example-note").hidden = true;
}
if (mainnet || shared.length) byId("examples").hidden = true;
if (shared.length || invalidLink) {
  byId("shared-reference").hidden = false;
  byId("shared-reference").textContent =
    !invalidLink && sharedReference
      ? `Choose the issued file for reference ${sharedReference}.`
      : "This verification link is invalid. Ask the issuer for a new link.";
  if (invalidLink) fileInput.disabled = true;
}

let currentCheck;

function showEvidenceLink(id, value, expectedOrigin) {
  const link = byId(id);
  let url;
  try {
    if (value) url = new URL(value);
  } catch {
    // Missing or invalid evidence URLs cannot be opened.
  }
  if (url?.origin !== expectedOrigin) {
    link.removeAttribute("href");
    link.hidden = true;
    return false;
  }
  link.href = url.href;
  link.hidden = false;
  return true;
}

function publicHttpsUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password)
      return url.href;
  } catch {
    // Leave malformed evidence links unavailable.
  }
}

function setIdentityField(id, value) {
  const field = byId(id);
  field.textContent = value ?? "";
  field.parentElement.hidden = !value;
}

function setIdentityLink(id, href, label) {
  const link = byId(id);
  const url = publicHttpsUrl(href);
  if (url) link.href = url;
  else link.removeAttribute("href");
  link.querySelector(".link-label").textContent = label ?? "";
  link.hidden = !url || !label;
  return !link.hidden;
}

function renderIssuerIdentity(fileStatus, identity) {
  identityPanel.hidden = fileStatus === "pending";
  if (identityPanel.hidden) return "";

  const matched = fileStatus === "verified";
  const status =
    matched && Object.hasOwn(identityOutcomes, identity?.status)
      ? identity.status
      : fileStatus === "unavailable"
        ? "unavailable"
        : "unverified";
  const outcome = identityOutcomes[status];
  const description =
    fileStatus === "changed"
      ? "The signed receipt belongs to a different file. The issuer of this copy is unverified."
      : status === "demo" && identity?.name === "Wattle Creek Demo Bank"
        ? "Wattle Creek Demo Bank is fictional. This example illustrates how to check a bank statement."
        : status === "demo" && identity?.name === sandboxWorkspaceIssuerName
        ? identity.reason ?? outcome.message
        : status === "demo" && mainnet
          ? "The issuing account published a demonstration file on Dual Mainnet. Confirm any real-world qualifications with their issuing institution."
          : outcome.message;
  identityPanel.dataset.status = status;
  byId("identity-status").textContent = outcome.title;
  byId("identity-message").textContent = description;

  const hasIdentity = ["verified", "demo", "expired", "revoked"].includes(
    status,
  );
  const fields = hasIdentity && identity ? identity : {};
  const domain = fields.domain?.toLowerCase();
  const domainUrl =
    domain && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain)
      ? `https://${domain}/`
      : undefined;
  const { register } = fields;
  const registryLabel = [register?.name, register?.id]
    .filter(Boolean)
    .join(" · ");
  const expiry = Date.parse(fields.validUntil);

  setIdentityField("identity-name", fields.name);
  setIdentityField("identity-wallet", fields.wallet);
  setIdentityField(
    "identity-expiry",
    Number.isFinite(expiry) ? dateFormat.format(expiry) : undefined,
  );
  byId("identity-domain-label").textContent =
    status === "demo" ? "Demo issuer domain" : "Official domain";
  byId("identity-domain").closest("div").hidden = !setIdentityLink(
    "identity-domain",
    domainUrl,
    domain,
  );
  byId("identity-registry").closest("div").hidden = !setIdentityLink(
    "identity-registry",
    register?.url,
    registryLabel,
  );
  setIdentityLink(
    "identity-authorisation",
    fields.evidenceUrl,
    status === "demo"
      ? "Demo issuer declaration"
      : "View authorisation evidence",
  );
  return `${outcome.title}. ${description}`;
}

function renderDocumentStatus(fileStatus, value) {
  const panel = byId("document-status");
  panel.hidden = fileStatus !== "verified";
  if (panel.hidden) return "";
  const status = value?.status ?? "unavailable";
  const titles = {
    current: "Current",
    replaced: "Replaced",
    withdrawn: "Withdrawn",
    not_tracked: "Unavailable",
    unavailable: "Unavailable",
  };
  const title = titles[status] ?? titles.unavailable;
  const date = Date.parse(value?.effectiveAt);
  const when = Number.isFinite(date) ? ` on ${dateFormat.format(date)}` : "";
  const message =
    status === "current"
      ? "This is the issuer’s current version."
      : status === "replaced"
        ? `The issuer replaced this file${when}. Ask the issuer for the updated copy.`
        : status === "withdrawn"
          ? `The issuer withdrew this file${when}.`
          : status === "not_tracked"
            ? "Ask the issuer whether they released a newer version or withdrew this copy."
            : value?.reason === "legacy"
              ? "This file was issued before status tracking was available."
              : "SignuDoc could not confirm the issuer’s latest status. Check again before relying on this copy.";
  panel.dataset.status = status;
  byId("lifecycle-label").textContent = title;
  byId("lifecycle-message").textContent = message;
  const next = byId("lifecycle-replacement");
  next.hidden = !value?.replacementReference || status !== "replaced";
  if (!next.hidden) {
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set("reference", value.replacementReference);
    next.href = url.href;
    next.textContent = `Check replacement ${value.replacementReference}`;
  } else {
    next.removeAttribute("href");
    next.textContent = "";
  }
  return `Version status. ${title}. ${message}`;
}

function render(
  {
    status,
    reason,
    issuer,
    reference,
    publisher,
    documentType,
    record,
    issuerIdentity,
    documentStatus,
    receiptSignatureSuite,
    fileSha256,
    issuedFileSha256,
  },
  fileName,
  { message, demo, fileType } = {},
) {
  const outcome = outcomes[status];
  const confirmed = status === "verified" || status === "changed";
  const description =
    message ??
    (reason === "unsupported-file"
      ? "Choose an original PDF, JPEG or PNG."
      : demo === "altered" && status === "changed"
        ? `The Paperbark Room count changed from 12 to 21 boxes. ${outcome.message}`
        : outcome.message);
  const title =
    confirmed && fileType === "application/pdf"
      ? documentType === "bank-statement"
        ? bankTitles[reference?.startsWith("WCD-") ? "demo" : "issued"][status]
        : outcome.title.replace("File", "PDF")
      : outcome.title;
  result.dataset.status = status;
  byId("result-title").textContent = title;
  byId("result-message").textContent = description;
  byId("result-icon").textContent = outcome.icon;
  fileLabel.textContent = fileName;
  fileLabel.hidden = !fileName;
  const compare = byId("demo-compare");
  compare.hidden = !demo || status === "pending";
  if (!compare.hidden) {
    const counterpart = demo === "original" ? "altered" : "original";
    compare.href = `?demo=${counterpart}`;
    compare.textContent = `Verify the ${counterpart} PDF`;
  }
  const fingerprints = byId("demo-fingerprints");
  fingerprints.hidden = !demo || !confirmed || !fileSha256 || !issuedFileSha256;
  fingerprints.open = false;
  byId("demo-file-fingerprint").textContent = fingerprints.hidden
    ? ""
    : fileSha256;
  byId("demo-receipt-fingerprint").textContent = fingerprints.hidden
    ? ""
    : issuedFileSha256;
  details.open = false;
  details.hidden = !confirmed;
  byId("result-issuer").textContent = confirmed ? issuer : "";
  byId("result-type").textContent = confirmed
    ? documentLabels.get(documentType)
    : "";
  byId("result-reference").textContent = confirmed ? reference : "";
  const signature = byId("result-signature");
  const suiteLabel =
    receiptSignatureSuite === hybridSignatureSuite
      ? "ML-DSA-65 (NIST FIPS 204, post-quantum) and ECDSA P-256 both passed."
      : receiptSignatureSuite === classicalSignatureSuite
        ? "ECDSA P-256 passed."
        : "";
  signature.textContent = confirmed ? suiteLabel : "";
  signature.parentElement.hidden = !signature.textContent;
  const dualMatch = confirmed
    ? `The signed receipt matches the public issuance record on Dual ${mainnet ? "Mainnet" : "Sandbox"}.`
    : "";
  byId("result-dual-record").textContent = dualMatch;
  byId("result-publisher").textContent = confirmed ? publisher : "";
  const hasRecord = showEvidenceLink(
    "evidence-object",
    confirmed ? record?.explorerUrl : undefined,
    "https://explorer.dual.network",
  );
  const hasAction = showEvidenceLink(
    "evidence-action",
    confirmed ? record?.actionUrl : undefined,
    issuanceOrigin,
  );
  evidence.open = false;
  evidence.hidden = !hasRecord && !hasAction;
  const identityAnnouncement = renderIssuerIdentity(status, issuerIdentity);
  const statusAnnouncement = renderDocumentStatus(status, documentStatus);
  result.hidden = false;
  byId("announcement").textContent = [
    status === "pending" ? title : `${title}.`,
    description,
    fileName ? `File ${fileName}.` : "",
    signature.textContent,
    dualMatch,
    identityAnnouncement,
    statusAnnouncement,
  ]
    .filter(Boolean)
    .join(" ");
}

async function runCheck(loadFile, fileName, { fromSample = false, demo } = {}) {
  if (invalidLink) return;
  currentCheck?.abort();
  const check = new AbortController();
  currentCheck = check;
  render({ status: "pending" }, fileName);
  if (fromSample) result.scrollIntoView({ block: "nearest" });

  let file;
  try {
    file = await loadFile(check.signal);
  } catch {
    if (currentCheck !== check) return;
    render({ status: "unavailable" }, fileName, {
      message: "The demo PDF could not be loaded. Try again in a moment.",
      demo,
    });
    return;
  }
  if (currentCheck !== check) return;

  try {
    const { verifyDocument } = await import("./engine.mjs");
    if (currentCheck !== check) return;
    const [outcome, header] = await Promise.all([
      verifyDocument(file, fetch, {
        expectedReference:
          sharedReference ?? (demo ? demoReference : undefined),
        includeFingerprints: Boolean(demo),
        ...(mainnet && { network: "dual-mainnet" }),
        ...((mainnet || (integratedVerifier && !fromSample)) && {
          receiptOrigin: location.origin,
        }),
      }),
      file.slice(0, 1024).arrayBuffer(),
    ]);
    if (currentCheck !== check) return;
    render(outcome, file.name, {
      demo,
      fileType: detectIssuanceFileType(new Uint8Array(header)),
    });
  } catch {
    if (currentCheck === check)
      render({ status: "unavailable" }, file.name, { demo });
  }
}

fileInput.addEventListener("change", () => {
  const [file] = fileInput.files;
  if (!file) return;
  fileInput.value = "";
  void runCheck(() => file, file.name);
});

function runSample(download, demo) {
  return runCheck(
    async (signal) => {
      const response = await fetch(download.href, {
        signal,
        credentials: "omit",
      });
      if (!response.ok) throw new Error("Demo PDF unavailable");
      return new File([await response.blob()], download.download, {
        type: "application/pdf",
      });
    },
    download.download,
    { fromSample: true, demo },
  );
}

function connectSample(download, button) {
  button.addEventListener("click", () => void runSample(download));
  button.hidden = false;
}

for (const kind of ["original", "changed"]) {
  connectSample(byId(`${kind}-download`), byId(`try-${kind}`));
}

async function loadDocumentExamples() {
  try {
    const response = await fetch("./samples/documents.json", {
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok) return;
    const manifest = await response.json();
    if (!Array.isArray(manifest?.documents)) return;
    const list = byId("document-sample-list");
    const shownFiles = new Set();
    for (const entry of manifest.documents) {
      const { documentType, file, label } = entry ?? {};
      const defaultLabel = documentLabels.get(documentType);
      if (
        !defaultLabel ||
        documentType === "bank-statement" ||
        shownFiles.has(file) ||
        (file !== `${documentType}.pdf` &&
          file !== `${documentType}-changed.pdf`)
      ) {
        continue;
      }
      const title =
        typeof label === "string" && label.trim() && label.length <= 80
          ? label.trim()
          : defaultLabel;
      const item = byId("document-sample").content.cloneNode(true);
      item.querySelector("h4").textContent = title;
      item.querySelector(".sample-action-label").textContent =
        `Try ${title.toLowerCase()}`;
      const download = item.querySelector("a");
      download.href = `./samples/${file}`;
      download.download = file;
      download.setAttribute(
        "aria-label",
        `Download ${title.toLowerCase()} PDF`,
      );
      connectSample(download, item.querySelector("button"));
      list.append(item);
      shownFiles.add(file);
    }
    byId("document-samples").hidden = shownFiles.size === 0;
  } catch {
    // The file picker and historical samples remain available.
  }
}

if (!mainnet && !shared.length) void loadDocumentExamples();
if (
  !mainnet &&
  !shared.length &&
  demos.length === 1 &&
  (demo === "original" || demo === "altered")
) {
  void runSample(byId(`demo-${demo}-download`), demo);
}
