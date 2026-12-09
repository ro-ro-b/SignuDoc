import { createHash, webcrypto } from "node:crypto";
import {
  PDFDict,
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
  rgb,
} from "pdf-lib";
import {
  generateKeyPair,
  sign,
} from "../../../public/verify/pqc/ml-dsa-65.mjs";
import {
  hybridReceiptVersion,
  hybridSignatureSuite,
  receiptFingerprint,
  receiptPayload,
  sandboxWorkspaceReceiptVersion,
  type SandboxWorkspace,
} from "../../../public/verify/statement/receipt.mjs";
import { DEMO_STATEMENT_ISSUER } from "./policy.ts";

export type IssuanceSignatures = {
  signature: string;
} & (
  | {
      receiptVersion?: never;
      signatureSuite?: never;
      postQuantumPublicKey?: never;
      postQuantumSignature?: never;
    }
  | {
      receiptVersion:
        | typeof hybridReceiptVersion
        | typeof sandboxWorkspaceReceiptVersion;
      signatureSuite: typeof hybridSignatureSuite;
      postQuantumPublicKey: string;
      postQuantumSignature: string;
    }
);

export type StatementProof = IssuanceSignatures & {
  issuer: typeof DEMO_STATEMENT_ISSUER;
  reference: string;
  fileSha256: string;
};

const issueDate = new Intl.DateTimeFormat("en-AU", {
  dateStyle: "long",
  timeZone: "Australia/Sydney",
});
const issueMonth = new Intl.DateTimeFormat("en-AU", {
  month: "long",
  year: "numeric",
  timeZone: "Australia/Sydney",
});
const aud = new Intl.NumberFormat("en-AU", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const balanceLabel = (cents: number) =>
  `${cents < 0 ? "-" : ""}A$${aud.format(Math.abs(cents) / 100)}`;

async function renderStatement(
  reference: string,
  closingBalanceCents: number,
  now: number,
) {
  const pdf = await PDFDocument.create();
  const date = new Date(now);
  pdf.setTitle("Fictional account statement");
  // PDF text rendered on the page is compressed. Keep the non-sensitive
  // reference in plain ASCII metadata for the verifier's local lookup.
  pdf.context
    .lookup(pdf.context.trailerInfo.Info, PDFDict)
    .set(PDFName.of("Subject"), PDFString.of(reference));
  pdf.setAuthor(DEMO_STATEMENT_ISSUER);
  pdf.setCreator("SignuDoc");
  pdf.setCreationDate(date);
  pdf.setModificationDate(date);
  const page = pdf.addPage([595.28, 841.89]);
  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.08, 0.18, 0.15);
  const green = rgb(0.14, 0.3, 0.24);
  const muted = rgb(0.26, 0.35, 0.32);
  const mint = rgb(0.92, 0.96, 0.93);
  const white = rgb(1, 1, 1);

  page.drawRectangle({ x: 0, y: 835, width: 595.28, height: 7, color: green });
  page.drawText(DEMO_STATEMENT_ISSUER, {
    x: 48,
    y: 774,
    size: 18,
    font: bold,
    color: ink,
  });
  page.drawRectangle({ x: 416, y: 765, width: 131, height: 26, color: mint });
  page.drawText("FICTIONAL SAMPLE", {
    x: 430,
    y: 775,
    size: 10,
    font: bold,
    color: green,
  });
  page.drawText("Account statement", {
    x: 48,
    y: 692,
    size: 34,
    font: bold,
    color: ink,
  });
  page.drawText(`Issued ${issueDate.format(date)}`, {
    x: 48,
    y: 666,
    size: 12,
    font: regular,
    color: muted,
  });

  const firstDay = `1 ${issueMonth.format(date)}`;
  const issueDay = issueDate.format(date);
  page.drawText(`Statement period: ${firstDay} to ${issueDay}`, {
    x: 48,
    y: 644,
    size: 10,
    font: regular,
    color: muted,
  });

  for (const { label, value, x, y } of [
    { label: "ACCOUNT HOLDER", value: "Casey Sample", x: 48, y: 595 },
    { label: "DOCUMENT REFERENCE", value: reference, x: 314, y: 595 },
    { label: "DEMO ACCOUNT", value: "Ending 0246", x: 48, y: 532 },
  ]) {
    page.drawText(label, { x, y, size: 9, font: bold, color: muted });
    page.drawText(value, { x, y: y - 23, size: 14, font: bold, color: ink });
  }

  page.drawRectangle({ x: 48, y: 355, width: 499, height: 103, color: green });
  page.drawText("Closing balance", {
    x: 69,
    y: 414,
    size: 12,
    font: bold,
    color: white,
  });
  const balance = balanceLabel(closingBalanceCents);
  page.drawText(balance, {
    x: 525 - bold.widthOfTextAtSize(balance, 34),
    y: 390,
    size: 34,
    font: bold,
    color: white,
  });

  page.drawText("Account activity", {
    x: 48,
    y: 311,
    size: 17,
    font: bold,
    color: ink,
  });
  page.drawRectangle({ x: 48, y: 267, width: 499, height: 29, color: mint });
  for (const [label, x] of [
    ["Date", 61],
    ["Description", 233],
    ["Amount", 498],
  ] as const) {
    page.drawText(label, { x, y: 278, size: 9, font: bold, color: green });
  }

  // Build the fictional activity in cents so every requested balance,
  // including zero, reconciles exactly without an overdraft.
  const netChange = Math.min(2_000, closingBalanceCents);
  const credit = 60_000;
  const rows = [
    [firstDay, "Opening balance", closingBalanceCents - netChange],
    [issueDay, "Sample credit", credit],
    [issueDay, "Sample purchase", netChange - credit],
  ] as const;
  for (const [index, [dateLabel, description, cents]] of rows.entries()) {
    const y = 244 - 34 * index;
    const amount = balanceLabel(cents);
    page.drawText(dateLabel, {
      x: 61,
      y,
      size: 10,
      font: regular,
      color: muted,
    });
    page.drawText(description, {
      x: 233,
      y,
      size: 10,
      font: regular,
      color: ink,
    });
    page.drawText(amount, {
      x: 534 - regular.widthOfTextAtSize(amount, 10),
      y,
      size: 10,
      font: regular,
      color: ink,
    });
    page.drawLine({
      start: { x: 48, y: y - 11 },
      end: { x: 547, y: y - 11 },
      color: mint,
      thickness: 1,
    });
  }

  page.drawLine({
    start: { x: 48, y: 117 },
    end: { x: 547, y: 117 },
    color: mint,
    thickness: 1,
  });
  page.drawText("Fictional sample for a SignuDoc verification demonstration.", {
    x: 48,
    y: 91,
    size: 11,
    font: bold,
    color: ink,
  });
  page.drawText(
    "This document contains invented details and has no financial use.",
    { x: 48, y: 72, size: 10, font: regular, color: muted },
  );

  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

export async function createStatementFile(
  reference: string,
  closingBalanceCents: number,
  now: number,
) {
  const bytes = await renderStatement(reference, closingBalanceCents, now);
  return signReceipt(bytes, { issuer: DEMO_STATEMENT_ISSUER, reference });
}

export async function signReceipt<
  const Identity extends {
    issuer: string;
    reference: string;
    documentType?: string;
    sandboxWorkspace?: SandboxWorkspace;
  },
>(bytes: Buffer, identity: Identity) {
  const fileSha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, ...(await signReceiptDigest(fileSha256, identity)) };
}

export async function signReceiptDigest<
  const Identity extends {
    issuer: string;
    reference: string;
    documentType?: string;
    sandboxWorkspace?: SandboxWorkspace;
  },
>(fileSha256: string, identity: Identity) {
  const { privateKey, publicKey } = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign", "verify"],
  );
  const key = Buffer.from(
    await webcrypto.subtle.exportKey("spki", publicKey),
  ).toString("base64");
  const pqKeys = generateKeyPair();
  try {
    const payload = {
      ...identity,
      fileSha256,
      receiptVersion: identity.sandboxWorkspace
        ? sandboxWorkspaceReceiptVersion
        : hybridReceiptVersion,
      signatureSuite: hybridSignatureSuite,
      postQuantumPublicKey: Buffer.from(pqKeys.publicKey).toString("base64"),
    } as const;
    const message = receiptPayload(payload, key);
    const signature = await webcrypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      message,
    );
    const proof = {
      ...payload,
      signature: Buffer.from(signature).toString("base64"),
      postQuantumSignature: Buffer.from(
        sign(message, pqKeys.secretKey),
      ).toString("base64"),
    };
    return { key, proof, fingerprint: await receiptFingerprint(key, proof) };
  } finally {
    pqKeys.secretKey.fill(0);
  }
}
