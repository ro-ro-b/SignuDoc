import {
  createHash,
  createPrivateKey,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";

import { SignPdf } from "@signpdf/signpdf";
import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import { Signer, SUBFILTER_ETSI_CADES_DETACHED } from "@signpdf/utils";
import forge from "node-forge";
import type { PDFDocument } from "pdf-lib";

import { algorithm, children, der, elementBytes, readTlv } from "./der.ts";
import { ML_DSA_65_OID } from "./ml-dsa-certificate.ts";
import {
  addSignatureTimestamp,
  assembleSignedData,
  buildSignedAttributes,
  CMS_OIDS,
} from "./signer-cms.ts";

// The PDF ByteRange is sealed with a detached CMS signature. Installations
// can keep an enrolled RSA identity or use an ML-DSA-65 identity. Readers
// need support for the algorithm in the signing certificate.

const asn1 = forge.asn1;

// Bytes of DER, before PDF hex encoding. The fixed overhead leaves space for
// signed attributes, the signature and an optional timestamp token.
export function sealCmsCapacity(identity: SealIdentity): number {
  const chainBytes = identity.certificateChainPem.reduce(
    (total, pem) => total + new X509Certificate(pem).raw.length,
    0,
  );
  return chainBytes + 32_768;
}
const TIMESTAMP_TIMEOUT_MS = 10_000;

export type SealIdentity = {
  /** The signing certificate first, then any chain above it, as PEM. */
  certificateChainPem: string[];
  privateKeyPem: string;
};

export type SealOptions = {
  contactInfo?: string;
  location?: string;
  name: string;
  reason: string;
  signingTime?: Date;
  /** An RFC 3161 time-stamping service. Without one the seal is PAdES B-B. */
  timestampUrl?: string | null;
};

export class PdfSealError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PdfSealError";
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function oid(value: string) {
  return asn1.create(
    asn1.Class.UNIVERSAL,
    asn1.Type.OID,
    false,
    asn1.oidToDer(value).getBytes(),
  );
}

function seq(values: forge.asn1.Asn1[]) {
  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, values);
}

function octets(binary: string) {
  return asn1.create(
    asn1.Class.UNIVERSAL,
    asn1.Type.OCTETSTRING,
    false,
    binary,
  );
}

function integer(binary: string) {
  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.INTEGER, false, binary);
}

function nullValue() {
  return asn1.create(asn1.Class.UNIVERSAL, asn1.Type.NULL, false, "");
}

function toBinary(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("binary");
}

function derOf(value: forge.asn1.Asn1): string {
  return asn1.toDer(value).getBytes();
}

/** Builds the detached CMS SignedData that goes into the PDF. */
export async function buildCadesSignature(
  content: Uint8Array,
  identity: SealIdentity,
  { timestampUrl }: { timestampUrl?: string | null } = {},
): Promise<Uint8Array> {
  if (identity.certificateChainPem.length === 0) {
    throw new PdfSealError("The seal identity has no certificate.");
  }

  // Keep each certificate exactly as issued, including its issuer Name.
  const certificates = identity.certificateChainPem.map((pem) =>
    Buffer.from(forge.pem.decode(pem)[0]!.body, "binary"),
  );
  const key = createPrivateKey(identity.privateKeyPem);
  const certificate = new X509Certificate(certificates[0]!);
  if (!certificate.checkPrivateKey(key)) {
    throw new PdfSealError(
      "The installation key does not match its seal certificate.",
    );
  }
  const mlDsa = key.asymmetricKeyType === "ml-dsa-65";
  if (!mlDsa && key.asymmetricKeyType !== "rsa") {
    throw new PdfSealError(
      "This installation seal requires an ML-DSA-65 or RSA key.",
    );
  }
  const signedAttributes = buildSignedAttributes({
    certificate: certificates[0]!,
    contentDigest: createHash(mlDsa ? "sha512" : "sha256")
      .update(content)
      .digest(),
    mlDsaAlgorithmOid: mlDsa ? ML_DSA_65_OID : undefined,
  });
  const cms = assembleSignedData({
    certificates,
    signedAttributes,
    digestAlgorithm: mlDsa ? der.sequence(der.oid(CMS_OIDS.sha512)) : undefined,
    signature: sign(mlDsa ? null : "sha256", signedAttributes, key),
    signatureAlgorithm: mlDsa
      ? der.sequence(der.oid(ML_DSA_65_OID))
      : algorithm(CMS_OIDS.sha256WithRsa),
  });

  return timestampUrl
    ? addSignatureTimestamp(cms, (imprint) =>
        requestDocumentTimestamp(imprint, timestampUrl),
      )
    : cms;
}

function stripLeadingZeros(bytes: string): string {
  return bytes.replace(/^\x00+/, "");
}

/**
 * Checks that a token answers this request: its TSTInfo carries the hash of
 * this signature and this request's nonce (RFC 3161 2.4.2). The token's own
 * signature is the time-stamping service's, and PDF readers check it.
 */
function assertTokenMatchesRequest(
  token: forge.asn1.Asn1,
  imprint: Buffer,
  nonce: Buffer,
) {
  try {
    // ContentInfo { contentType, [0] SignedData }
    const signedData = (
      (token.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[]
    )[0]!;
    // SignedData { version, digestAlgorithms, encapContentInfo, ... }
    const encapsulated = (signedData.value as forge.asn1.Asn1[])[2]!;
    const [contentType, explicitContent] =
      encapsulated.value as forge.asn1.Asn1[];

    if (asn1.derToOid(contentType!.value as string) !== CMS_OIDS.tstInfo) {
      throw new Error("not a TSTInfo");
    }

    const octetString = (explicitContent!.value as forge.asn1.Asn1[])[0]!;
    const tstInfo = asn1.fromDer(octetString.value as string);
    // TSTInfo { version, policy, messageImprint, serialNumber, genTime,
    //           accuracy?, ordering?, nonce?, ... }
    const fields = tstInfo.value as forge.asn1.Asn1[];
    const messageImprint = fields[2]!.value as forge.asn1.Asn1[];
    const hashed = messageImprint[1]!.value as string;
    const tokenNonce = fields
      .slice(5)
      .find(
        (field) =>
          field.tagClass === asn1.Class.UNIVERSAL &&
          field.type === asn1.Type.INTEGER,
      )?.value as string | undefined;

    if (
      hashed !== imprint.toString("binary") ||
      tokenNonce === undefined ||
      stripLeadingZeros(tokenNonce) !==
        stripLeadingZeros(nonce.toString("binary"))
    ) {
      throw new Error("imprint or nonce differs");
    }
  } catch (error) {
    throw new PdfSealError(
      "The time-stamping service sent a token that does not answer this request.",
      { cause: error },
    );
  }
}

/**
 * An RFC 3161 token for a SHA-256 digest, byte for byte as the service sent it.
 */
export async function requestDocumentTimestamp(
  imprint: Buffer,
  timestampUrl: string,
): Promise<Buffer> {
  const nonce = randomBytes(8);

  nonce[0] = nonce[0]! & 0x7f;

  const request = seq([
    integer(String.fromCharCode(1)),
    seq([
      seq([oid(CMS_OIDS.sha256), nullValue()]),
      octets(imprint.toString("binary")),
    ]),
    integer(nonce.toString("binary")),
    asn1.create(
      asn1.Class.UNIVERSAL,
      asn1.Type.BOOLEAN,
      false,
      String.fromCharCode(0xff),
    ),
  ]);
  let response: Response;

  try {
    response = await fetch(timestampUrl, {
      body: Buffer.from(derOf(request), "binary"),
      headers: { "content-type": "application/timestamp-query" },
      method: "POST",
      signal: AbortSignal.timeout(TIMESTAMP_TIMEOUT_MS),
    });
  } catch (error) {
    throw new PdfSealError("The time-stamping service could not be reached.", {
      cause: error,
    });
  }

  if (!response.ok) {
    throw new PdfSealError(
      `The time-stamping service answered ${String(response.status)}.`,
    );
  }

  const body = Buffer.from(await response.arrayBuffer());
  let parsed: forge.asn1.Asn1;
  let tokenDer: Buffer | null = null;

  try {
    parsed = asn1.fromDer(body.toString("binary"));

    const [, token] = children(body, readTlv(body));

    tokenDer = token ? elementBytes(body, token) : null;
  } catch (error) {
    throw new PdfSealError(
      "The time-stamping service sent an unreadable answer.",
      {
        cause: error,
      },
    );
  }

  // TimeStampResp ::= SEQUENCE { status PKIStatusInfo, timeStampToken OPTIONAL }
  const parts = parsed.value as forge.asn1.Asn1[];
  const statusInfo = parts[0]?.value as forge.asn1.Asn1[] | undefined;
  const statusValue = statusInfo?.[0]?.value;
  const status =
    typeof statusValue === "string"
      ? statusValue.charCodeAt(statusValue.length - 1)
      : -1;

  // 0 = granted, 1 = granted with modifications.
  if ((status !== 0 && status !== 1) || !parts[1] || !tokenDer) {
    throw new PdfSealError("The time-stamping service refused the request.");
  }

  assertTokenMatchesRequest(parts[1], imprint, nonce);

  return tokenDer;
}

class CadesSigner extends Signer {
  readonly identity: SealIdentity;
  readonly timestampUrl: string | null;

  constructor(identity: SealIdentity, timestampUrl: string | null) {
    super();
    this.identity = identity;
    this.timestampUrl = timestampUrl;
  }

  async sign(content: Buffer): Promise<Buffer> {
    return Buffer.from(
      await buildCadesSignature(new Uint8Array(content), this.identity, {
        timestampUrl: this.timestampUrl,
      }),
    );
  }
}

/**
 * Saves the document with a seal over the whole file. Nothing may change the
 * document after this, or the seal no longer verifies.
 */
export async function saveSealedPdf(
  pdfDocument: PDFDocument,
  identity: SealIdentity,
  options: SealOptions,
): Promise<Uint8Array> {
  const signingTime = options.signingTime ?? new Date();

  pdflibAddPlaceholder({
    appName: "SignuDoc",
    contactInfo: options.contactInfo ?? "",
    location: options.location ?? "",
    name: options.name,
    pdfDoc: pdfDocument,
    reason: options.reason,
    // @signpdf takes the number of hex characters, two per DER byte.
    signatureLength: sealCmsCapacity(identity) * 2,
    signingTime,
    subFilter: SUBFILTER_ETSI_CADES_DETACHED,
  });

  const unsigned = await pdfDocument.save({ useObjectStreams: false });
  const signed = await new SignPdf().sign(
    Buffer.from(unsigned),
    new CadesSigner(identity, options.timestampUrl ?? null),
    signingTime,
  );

  return new Uint8Array(signed);
}

export type GeneratedSealIdentity = SealIdentity & { certificatePem: string };

/** Names can contain accents and punctuation outside ASN.1 PrintableString. */
export function certificateNameAttribute(
  type: string,
  value: string,
): forge.pki.CertificateField {
  return {
    type,
    value,
    // Forge expects the ASN.1 value tag here despite its TypeScript declaration.
    valueTagClass: forge.asn1.Type.UTF8 as unknown as forge.asn1.Class,
  };
}

/**
 * A certificate made and signed by the install itself. It proves only that
 * the holder of this key sealed the file, which is what tamper evidence needs.
 */
export function createSelfSignedSealIdentity({
  commonName,
  organization,
  privateKeyPem,
  publicKeyPem,
  validYears = 20,
}: {
  commonName: string;
  organization?: string | null;
  privateKeyPem: string;
  publicKeyPem: string;
  validYears?: number;
}): GeneratedSealIdentity {
  const certificate = forge.pki.createCertificate();
  const now = new Date();
  const notAfter = new Date(now);

  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + validYears);

  const serial = randomBytes(16);

  // A positive 16-byte INTEGER without a redundant leading zero.
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  certificate.serialNumber = serial.toString("hex");
  certificate.publicKey = forge.pki.publicKeyFromPem(publicKeyPem);
  certificate.validity.notBefore = now;
  certificate.validity.notAfter = notAfter;

  const subject = [
    certificateNameAttribute("2.5.4.3", [...commonName].slice(0, 64).join("")),
    ...(organization
      ? [
          certificateNameAttribute(
            "2.5.4.10",
            [...organization].slice(0, 64).join(""),
          ),
        ]
      : []),
  ];

  certificate.setSubject(subject);
  certificate.setIssuer(subject);
  certificate.setExtensions([
    { cA: false, critical: true, name: "basicConstraints" },
    {
      critical: true,
      digitalSignature: true,
      name: "keyUsage",
      nonRepudiation: true,
    },
    { name: "subjectKeyIdentifier" },
  ]);
  certificate.sign(
    forge.pki.privateKeyFromPem(privateKeyPem),
    forge.md.sha256.create(),
  );

  const certificatePem = forge.pki.certificateToPem(certificate);

  return {
    certificateChainPem: [certificatePem],
    certificatePem,
    privateKeyPem,
  };
}

/** Reads a PKCS#12 bundle (from a certificate authority) into an identity. */
export function sealIdentityFromPkcs12(
  p12: Uint8Array,
  passphrase: string,
): SealIdentity {
  const parsed = forge.pkcs12.pkcs12FromAsn1(
    asn1.fromDer(toBinary(p12)),
    false,
    passphrase,
  );
  const keyBag =
    parsed.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ]?.[0] ??
    parsed.getBags({ bagType: forge.pki.oids.keyBag })[
      forge.pki.oids.keyBag
    ]?.[0];
  const certificates = (
    parsed.getBags({ bagType: forge.pki.oids.certBag })[
      forge.pki.oids.certBag
    ] ?? []
  )
    .map((bag) => bag.cert)
    .filter((cert): cert is forge.pki.Certificate => Boolean(cert));
  const privateKey = keyBag?.key as forge.pki.rsa.PrivateKey | undefined;

  if (!privateKey || certificates.length === 0) {
    throw new PdfSealError(
      "SEAL_P12_BASE64 must hold one private key and its certificate.",
    );
  }

  const matching = certificates.find((certificate) => {
    const publicKey = certificate.publicKey as forge.pki.rsa.PublicKey;

    return (
      publicKey.n.compareTo(privateKey.n) === 0 &&
      publicKey.e.compareTo(privateKey.e) === 0
    );
  });

  if (!matching) {
    throw new PdfSealError(
      "No certificate in SEAL_P12_BASE64 matches its private key.",
    );
  }

  return {
    certificateChainPem: [
      matching,
      ...certificates.filter((certificate) => certificate !== matching),
    ].map((certificate) => forge.pki.certificateToPem(certificate)),
    privateKeyPem: forge.pki.privateKeyToPem(privateKey),
  };
}

export const SEAL_TEST_OIDS = CMS_OIDS;
