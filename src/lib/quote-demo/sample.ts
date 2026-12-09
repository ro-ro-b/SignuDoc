import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import forge from "node-forge";

import {
  concatBytes,
  latin1,
  sha256Hex,
  toHex,
} from "../../../public/verify/dual/lib/bytes.js";
import {
  checkSeal,
  VERDICT,
} from "../../../public/verify/dual/lib/seal-check.js";
import { createQuote } from "./quote.ts";

export type SampleReceipt = {
  original: Uint8Array<ArrayBuffer>;
  altered: Uint8Array<ArrayBuffer>;
  /** SHA-256 of the complete signed PDF, including its signature. */
  fingerprint: string;
  /** SHA-256 of the one-use, self-issued certificate generated for this quote. */
  certificateSha256: string;
};

const certificateName = "SignuDoc local sample";
const signatureHexLength = 4096;

async function createSampleIdentity(signedAt: Date) {
  const { privateKey, publicKey } = await new Promise<forge.pki.rsa.KeyPair>(
    (resolve, reject) => {
      forge.pki.rsa.generateKeyPair({ bits: 2048 }, (error, keys) => {
        if (error) reject(error);
        else resolve(keys);
      });
    },
  );
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = publicKey;
  certificate.serialNumber = `01${toHex(crypto.getRandomValues(new Uint8Array(15)))}`;
  certificate.validity.notBefore = signedAt;
  certificate.validity.notAfter = new Date(signedAt);
  certificate.validity.notAfter.setUTCFullYear(signedAt.getUTCFullYear() + 1);
  const subject = [{ name: "commonName", value: certificateName }];
  certificate.setSubject(subject);
  certificate.setIssuer(subject);
  certificate.setExtensions([
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", digitalSignature: true, critical: true },
  ]);
  certificate.sign(privateKey, forge.md.sha256.create());
  return { certificate, privateKey };
}

/** Sign only this fixed sample. The fresh private key stays within this call. */
export async function signSample(
  signatureDataUrl: string,
): Promise<SampleReceipt> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Open the sample over HTTPS to sign on this device.");
  }
  const now = new Date();
  const { doc, alteredCopy } = await createQuote(signatureDataUrl, now);
  pdflibAddPlaceholder({
    pdfDoc: doc,
    name: certificateName,
    reason: "Signed fictional sample quote",
    location: "",
    contactInfo: "",
    signingTime: now,
    signatureLength: signatureHexLength,
    byteRangePlaceholder: "QuoteByteRange",
    subFilter: "adbe.pkcs7.detached",
    appName: "SignuDoc",
  });
  const bytes = new Uint8Array(await doc.save({ useObjectStreams: false }));
  const pdf = latin1(bytes);
  const range = /\/ByteRange\s*\[\s*0(?:\s+\/QuoteByteRange){3}\s*\]/.exec(pdf);
  const slot = `/Contents <${"\0".repeat(signatureHexLength)}>`;
  const contentsAt = range
    ? pdf.indexOf(slot, range.index + range[0].length)
    : -1;
  if (!range || contentsAt < 0)
    throw new Error("The sample PDF has no signature slot.");

  // The signature covers every byte except the angle-bracketed /Contents value.
  // Offsets and cross-references stay intact when the reserved text is filled.
  const firstLength = contentsAt + "/Contents ".length;
  const secondStart = firstLength + signatureHexLength + 2;
  const byteRange = `/ByteRange [0 ${firstLength} ${secondStart} ${bytes.length - secondStart}]`;
  if (byteRange.length > range[0].length)
    throw new Error("The sample is too large to sign.");
  const encoder = new TextEncoder();
  bytes.set(encoder.encode(byteRange.padEnd(range[0].length)), range.index);

  const { certificate, privateKey } = await createSampleIdentity(now);
  const signed = forge.pkcs7.createSignedData();
  signed.content = forge.util.createBuffer(
    latin1(
      concatBytes(bytes.subarray(0, firstLength), bytes.subarray(secondStart)),
    ),
  );
  signed.addCertificate(certificate);
  const { oids } = forge.pki;
  signed.addSigner({
    key: privateKey,
    certificate,
    digestAlgorithm: oids.sha256,
    authenticatedAttributes: [
      { type: oids.contentType, value: oids.data },
      { type: oids.signingTime, value: now.toISOString() },
      { type: oids.messageDigest },
    ],
  });
  signed.sign({ detached: true });
  const cms = forge.asn1.toDer(signed.toAsn1()).toHex();
  if (cms.length > signatureHexLength)
    throw new Error("The sample seal exceeds its reserved space.");
  bytes.set(
    encoder.encode(cms.padEnd(signatureHexLength, "0")),
    firstLength + 1,
  );

  const certDer = forge.asn1
    .toDer(forge.pki.certificateToAsn1(certificate))
    .getBytes();
  return {
    original: bytes,
    altered: alteredCopy(bytes),
    fingerprint: await sha256Hex(bytes),
    certificateSha256: forge.md.sha256
      .create()
      .update(certDer)
      .digest()
      .toHex(),
  };
}

export async function checkSample(
  bytes: Uint8Array,
  receipt: SampleReceipt,
): Promise<{ verified: boolean }> {
  if (bytes.byteLength !== receipt.original.byteLength)
    return { verified: false };
  const [digest, result] = await Promise.all([
    sha256Hex(bytes),
    checkSeal({
      bytes,
      pinSha256: receipt.certificateSha256,
      pinSource: "the sample signed on this device",
    }),
  ]);
  return {
    verified:
      digest === receipt.fingerprint &&
      String(result.verdict) === VERDICT.VALID_PINNED,
  };
}
