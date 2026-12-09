import { digest, equalBytes, toHex } from './bytes.js';
import { DerError, TAG, childrenOf, contentBytes, elementBytes, expectTag, readOid, readText, readTime, readWhole } from './der.js';

/**
 * Verifying a detached CMS signature, as found in a sealed PDF, with the browser's own
 * cryptography (Web Crypto for hashing and RSA, a bundled FIPS 204 implementation for ML-DSA).
 *
 * What "verifies" means here, in the order it is checked:
 *
 *   1. the structure is a SignedData with exactly one signer, over content that is not inside
 *      it (detached);
 *   2. the signer's certificate is in the structure, named by the signer's issuer and serial;
 *   3. the signature verifies, under that certificate's key, over the signed attributes exactly
 *      as they are encoded;
 *   4. the signed attributes say what was signed: the content type, and a digest that equals
 *      the digest of the content handed to this function;
 *   5. the signed attributes name the signing certificate by its hash (the CAdES
 *      signing-certificate attribute), and that hash is this certificate's.
 *
 * It does not decide whose certificate it is. The caller compares its fingerprint with a pin.
 */

export const OID = Object.freeze({
  signedData: '1.2.840.113549.1.7.2',
  data: '1.2.840.113549.1.7.1',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  rsaEncryption: '1.2.840.113549.1.1.1',
  mlDsa65: '2.16.840.1.101.3.4.3.18',
  cmsAlgorithmProtection: '1.2.840.113549.1.9.52',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
});

const DIGEST_BY_OID = Object.freeze({
  '1.3.14.3.2.26': 'SHA-1',
  '2.16.840.1.101.3.4.2.1': 'SHA-256',
  '2.16.840.1.101.3.4.2.2': 'SHA-384',
  '2.16.840.1.101.3.4.2.3': 'SHA-512',
});

/** RSA with PKCS#1 v1.5 padding. A hash named here must agree with the signer's digest. */
const RSA_SIGNATURE_BY_OID = Object.freeze({
  '1.2.840.113549.1.1.1': null,
  '1.2.840.113549.1.1.11': 'SHA-256',
  '1.2.840.113549.1.1.12': 'SHA-384',
  '1.2.840.113549.1.1.13': 'SHA-512',
});

/** Hashes this check accepts for the signature itself. SHA-1 is read, never accepted. */
const ACCEPTED_DIGESTS = Object.freeze(['SHA-256', 'SHA-384', 'SHA-512']);

export class CmsProblem extends Error {
  /** kind: 'invalid' (the signature is wrong) or 'unrecognised' (this check cannot judge it). */
  constructor(kind, code, message) {
    super(message);
    this.name = 'CmsProblem';
    this.kind = kind;
    this.code = code;
  }
}

const invalid = (code, message) => new CmsProblem('invalid', code, message);
const unrecognised = (code, message) => new CmsProblem('unrecognised', code, message);

function algorithmOid(bytes, element, what) {
  expectTag(element, TAG.SEQUENCE, what);
  const parts = childrenOf(bytes, element);
  if (parts.length < 1 || parts.length > 2) throw new DerError(`${what} is malformed`);
  return { oid: readOid(bytes, parts[0]), parameters: parts[1] ?? null };
}

/** The parts of a certificate this check uses. The certificate itself is never judged here. */
export function readCertificate(bytes, element) {
  expectTag(element, TAG.SEQUENCE, 'a certificate');
  const [tbs] = childrenOf(bytes, element);
  expectTag(tbs, TAG.SEQUENCE, 'the certificate body');
  const fields = childrenOf(bytes, tbs);
  // [0] version is optional; then serial, signature algorithm, issuer, validity, subject, key.
  const offset = fields[0]?.tag === 0xa0 ? 1 : 0;
  const [serial, , issuer, validity, subject, publicKey] = fields.slice(offset);
  expectTag(serial, TAG.INTEGER, 'the certificate serial number');
  expectTag(issuer, TAG.SEQUENCE, 'the certificate issuer');
  expectTag(validity, TAG.SEQUENCE, 'the certificate validity');
  expectTag(subject, TAG.SEQUENCE, 'the certificate subject');
  expectTag(publicKey, TAG.SEQUENCE, 'the certificate public key');
  const [notBefore, notAfter] = childrenOf(bytes, validity);
  const [keyAlgorithm, keyBits] = childrenOf(bytes, publicKey);
  const algorithm = algorithmOid(bytes, keyAlgorithm, 'the public key algorithm');
  const bits = contentBytes(bytes, expectTag(keyBits, TAG.BIT_STRING, 'the public key'));
  if (algorithm.oid === OID.mlDsa65 && (algorithm.parameters || bits.length !== 1953 || bits[0] !== 0)) {
    throw invalid('KEY_UNREADABLE', 'the certificate contains a malformed ML-DSA-65 public key');
  }
  return {
    der: elementBytes(bytes, element),
    serial: contentBytes(bytes, serial),
    issuerDer: elementBytes(bytes, issuer),
    subjectDer: elementBytes(bytes, subject),
    subject: describeName(bytes, subject),
    issuer: describeName(bytes, issuer),
    notBefore: notBefore ? readTime(bytes, notBefore) : null,
    notAfter: notAfter ? readTime(bytes, notAfter) : null,
    publicKeyDer: elementBytes(bytes, publicKey),
    publicKeyAlgorithm: algorithm.oid,
    publicKeyBytes: bits.subarray(1),
    rsaBits: algorithm.oid === OID.rsaEncryption ? rsaModulusBits(bytes, keyBits) : null,
  };
}

/** A name as "CN=..., O=...", for display only. Nothing is decided from it. */
function describeName(bytes, name) {
  const labels = { [OID.commonName]: 'CN', [OID.organization]: 'O' };
  const parts = [];
  try {
    for (const set of childrenOf(bytes, name)) {
      for (const pair of childrenOf(bytes, set)) {
        const [type, value] = childrenOf(bytes, pair);
        const label = labels[readOid(bytes, type)];
        if (label && value) parts.push(`${label}=${readText(bytes, value)}`);
      }
    }
  } catch {
    return '';
  }
  return parts.join(', ');
}

function rsaModulusBits(bytes, bitString) {
  try {
    expectTag(bitString, TAG.BIT_STRING, 'the public key');
    const inner = contentBytes(bytes, bitString).subarray(1);
    const [modulus] = childrenOf(inner, readWhole(inner));
    const value = contentBytes(inner, modulus);
    let start = 0;
    while (start < value.length && value[start] === 0) start += 1;
    if (start === value.length) return null;
    return (value.length - start - 1) * 8 + (32 - Math.clz32(value[start]));
  } catch {
    return null;
  }
}

/** Reads the signed attributes into a map of type to its single value element. */
function readAttributes(bytes, signedAttrs) {
  const byType = new Map();
  for (const attribute of childrenOf(bytes, signedAttrs)) {
    expectTag(attribute, TAG.SEQUENCE, 'a signed attribute');
    const [type, values] = childrenOf(bytes, attribute);
    const oid = readOid(bytes, type);
    expectTag(values, TAG.SET, 'the values of a signed attribute');
    const list = childrenOf(bytes, values);
    if (byType.has(oid)) throw invalid('ATTRIBUTE_REPEATED', `signed attribute ${oid} appears more than once`);
    byType.set(oid, list);
  }
  return byType;
}

function single(list, what) {
  if (!list || list.length !== 1) throw invalid('ATTRIBUTE_MALFORMED', `${what} does not hold exactly one value`);
  return list[0];
}

/**
 * The hash a signing-certificate attribute names, and with which digest.
 * v2: SEQUENCE { certs SEQUENCE OF ESSCertIDv2 { hashAlgorithm DEFAULT sha256, certHash, ... } }
 * v1: SEQUENCE { certs SEQUENCE OF ESSCertID { certHash (SHA-1), ... } }
 */
function readSigningCertificate(bytes, value, version) {
  expectTag(value, TAG.SEQUENCE, 'the signing-certificate attribute');
  const [certs] = childrenOf(bytes, value);
  expectTag(certs, TAG.SEQUENCE, 'the signing-certificate list');
  const [first] = childrenOf(bytes, certs);
  expectTag(first, TAG.SEQUENCE, 'the signing-certificate entry');
  const parts = childrenOf(bytes, first);
  if (version === 1) {
    return { algorithm: 'SHA-1', hash: contentBytes(bytes, expectTag(parts[0], TAG.OCTET_STRING, 'the certificate hash')) };
  }
  let algorithm = 'SHA-256';
  let at = 0;
  if (parts[0]?.tag === TAG.SEQUENCE) {
    const named = DIGEST_BY_OID[algorithmOid(bytes, parts[0], 'the certificate hash algorithm').oid];
    if (!named) throw unrecognised('UNSUPPORTED_ALGORITHM', 'the signing-certificate attribute uses a hash this check does not know');
    algorithm = named;
    at = 1;
  }
  return { algorithm, hash: contentBytes(bytes, expectTag(parts[at], TAG.OCTET_STRING, 'the certificate hash')) };
}

/**
 * Verifies `cmsDer`, a detached signature, over `content`.
 *
 * requireSigningCertificate: a CAdES signature must name its certificate in the signed
 * attributes. Other detached CMS signatures may; when they do, it is checked all the same.
 *
 * Resolves to what was established. Throws CmsProblem when the signature is wrong ('invalid')
 * or when this check cannot judge it ('unrecognised'); it never returns a half-result.
 */
export async function verifyDetachedCms({ cmsDer, content, requireSigningCertificate }) {
  try {
    return await verifyParsed(parseSignedData(cmsDer), content, requireSigningCertificate);
  } catch (error) {
    // A structure this reader cannot follow is not a signature it can accept.
    if (error instanceof DerError) throw invalid('STRUCTURE_UNREADABLE', `the signature structure cannot be read: ${error.message}`);
    throw error;
  }
}

async function verifyParsed({ bytes, signer, certificates }, content, requireSigningCertificate) {

  // 2. The signer's certificate, by issuer and serial number.
  const matches = certificates.filter(
    (certificate) => equalBytes(certificate.issuerDer, signer.issuerDer) && equalBytes(certificate.serial, signer.serial),
  );
  if (matches.length !== 1) {
    throw invalid('SIGNER_CERTIFICATE_MISSING', `the structure holds ${matches.length} certificate(s) for its signer; exactly one is needed`);
  }
  const certificate = matches[0];
  const mlDsa = signer.signatureOid === OID.mlDsa65;
  if (certificate.publicKeyAlgorithm !== (mlDsa ? OID.mlDsa65 : OID.rsaEncryption)) {
    throw invalid('ALGORITHM_MISMATCH', 'the signing certificate key and the signature algorithm disagree');
  }

  // CMS signs the DER SET tag, in place of the stored implicit [0] tag.
  const signedAttributes = Uint8Array.from(elementBytes(bytes, signer.signedAttrs));
  signedAttributes[0] = TAG.SET;
  let signatureOk;
  if (mlDsa) {
    const { verify } = await import('../../pqc/ml-dsa-65.mjs');
    signatureOk = signer.signature.length === 3309 && verify(signer.signature, signedAttributes, certificate.publicKeyBytes);
  } else {
    let key;
    try {
      key = await globalThis.crypto.subtle.importKey(
        'spki', certificate.publicKeyDer, { name: 'RSASSA-PKCS1-v1_5', hash: signer.digest }, false, ['verify'],
      );
    } catch {
      throw unrecognised('KEY_UNREADABLE', 'the browser could not read the public key in the signing certificate');
    }
    signatureOk = await globalThis.crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signer.signature, signedAttributes);
  }
  if (!signatureOk) {
    throw invalid('SIGNATURE_INVALID', 'the signature does not verify under the certificate inside it: the seal is not genuine, or its value was changed');
  }

  // 4. What the signed attributes say was signed.
  const attributes = readAttributes(bytes, signer.signedAttrs);
  if (attributes.has(OID.cmsAlgorithmProtection)) {
    const value = single(attributes.get(OID.cmsAlgorithmProtection), 'the algorithm protection attribute');
    const pair = childrenOf(bytes, expectTag(value, TAG.SEQUENCE, 'the protected algorithms'));
    const digest = algorithmOid(bytes, pair[0], 'the protected digest algorithm');
    const sig = expectTag(pair[1], 0xa1, 'the protected signature algorithm');
    const sigParts = childrenOf(bytes, sig);
    if (pair.length !== 2 || sigParts.length < 1 || sigParts.length > 2 ||
        digest.oid !== signer.digestOid || readOid(bytes, sigParts[0]) !== signer.signatureOid ||
        !equalBytes(contentBytes(bytes, sig), contentBytes(bytes, signer.signatureAlgorithm)) ||
        !equalBytes(elementBytes(bytes, pair[0]), elementBytes(bytes, signer.digestAlgorithm))) {
      throw invalid('ALGORITHM_MISMATCH', 'the protected algorithms differ from the declared algorithms');
    }
  }
  const contentType = readOid(bytes, single(attributes.get(OID.contentType), 'the content-type attribute'));
  if (contentType !== OID.data) throw invalid('CONTENT_TYPE_MISMATCH', 'the signed content type is not plain data');
  const claimedDigest = contentBytes(
    bytes,
    expectTag(single(attributes.get(OID.messageDigest), 'the message-digest attribute'), TAG.OCTET_STRING, 'the message digest'),
  );
  const actualDigest = await digest(signer.digest, content);
  if (!equalBytes(claimedDigest, actualDigest)) {
    throw invalid('CONTENT_DIGEST_MISMATCH', 'the signed bytes are not the bytes that were sealed: the file was changed after it was sealed');
  }

  // 5. The certificate the signed attributes name.
  let namedCertificate = 'absent';
  const version = attributes.has(OID.signingCertificateV2) ? 2 : attributes.has(OID.signingCertificate) ? 1 : 0;
  if (version !== 0) {
    const list = attributes.get(version === 2 ? OID.signingCertificateV2 : OID.signingCertificate);
    const named = readSigningCertificate(bytes, single(list, 'the signing-certificate attribute'), version);
    if (!equalBytes(named.hash, await digest(named.algorithm, certificate.der))) {
      throw invalid('SIGNING_CERTIFICATE_MISMATCH', 'the signed attributes name a different certificate than the one that verifies the signature');
    }
    namedCertificate = `matches (${named.algorithm})`;
  } else if (requireSigningCertificate) {
    throw invalid('SIGNING_CERTIFICATE_ABSENT', 'the signed attributes do not name the signing certificate, which this kind of signature must');
  }

  const signingTime = attributes.has(OID.signingTime) ? readTime(bytes, single(attributes.get(OID.signingTime), 'the signing-time attribute')) : null;
  return {
    digestAlgorithm: signer.digest,
    signatureAlgorithm: mlDsa ? 'ML-DSA-65' : 'RSASSA-PKCS1-v1_5',
    contentDigest: toHex(actualDigest),
    signedAttributes: { contentType: 'data', messageDigest: 'matches the signed bytes', signingCertificate: namedCertificate, signingTime },
    certificate: {
      sha256: toHex(await digest('SHA-256', certificate.der)),
      subject: certificate.subject,
      issuer: certificate.issuer,
      selfIssued: equalBytes(certificate.subjectDer, certificate.issuerDer),
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
      publicKey: mlDsa ? 'ML-DSA-65' : `rsa${certificate.rsaBits ? ` ${certificate.rsaBits}` : ''}`,
    },
    certificatesInStructure: certificates.length,
  };
}

/** 1. The structure: one SignedData, one signer, detached content. */
function parseSignedData(cmsDer) {
  const bytes = cmsDer;
  const contentInfo = expectTag(readWhole(bytes), TAG.SEQUENCE, 'the signature structure');
  const [type, wrapped] = childrenOf(bytes, contentInfo);
  if (readOid(bytes, type) !== OID.signedData) throw invalid('NOT_SIGNED_DATA', 'the signature value is not a CMS signed-data structure');
  if (!wrapped || wrapped.tag !== 0xa0) throw new DerError('the signed data is not where it should be');
  const [signedData] = childrenOf(bytes, wrapped);
  expectTag(signedData, TAG.SEQUENCE, 'the signed data');

  const fields = childrenOf(bytes, signedData);
  let at = 0;
  expectTag(fields[at], TAG.INTEGER, 'the signed-data version');
  at += 1;
  const digestSet = childrenOf(bytes, expectTag(fields[at], TAG.SET, 'the digest algorithms'));
  at += 1;
  const encapsulated = expectTag(fields[at], TAG.SEQUENCE, 'the content description');
  at += 1;
  const encapsulatedParts = childrenOf(bytes, encapsulated);
  if (readOid(bytes, encapsulatedParts[0]) !== OID.data) throw invalid('CONTENT_TYPE_MISMATCH', 'the signature is not over plain data');
  if (encapsulatedParts.length !== 1) throw invalid('NOT_DETACHED', 'the signature carries its own content; a PDF seal must be detached');

  const certificates = [];
  if (fields[at]?.tag === 0xa0) {
    for (const entry of childrenOf(bytes, fields[at])) {
      // Other certificate formats may sit beside X.509 certificates; only those are read.
      if (entry.tag === TAG.SEQUENCE) certificates.push(readCertificate(bytes, entry));
    }
    at += 1;
  }
  if (fields[at]?.tag === 0xa1) at += 1; // revocation lists, not used
  const signerInfos = expectTag(fields[at], TAG.SET, 'the signers');
  if (at !== fields.length - 1) throw new DerError('unexpected content after the signers');
  const signers = childrenOf(bytes, signerInfos);
  if (signers.length !== 1) {
    throw unrecognised('NOT_ONE_SIGNER', `the signature has ${signers.length} signers; this check handles a seal made by one`);
  }

  const info = childrenOf(bytes, expectTag(signers[0], TAG.SEQUENCE, 'the signer'));
  let index = 0;
  expectTag(info[index], TAG.INTEGER, 'the signer version');
  index += 1;
  const identifier = info[index];
  index += 1;
  if (identifier.tag !== TAG.SEQUENCE) {
    throw unrecognised('SIGNER_IDENTIFIER_UNSUPPORTED', 'the signer is named by key identifier; this check reads issuer and serial number');
  }
  const [issuer, serial] = childrenOf(bytes, identifier);
  expectTag(issuer, TAG.SEQUENCE, 'the signer issuer');
  expectTag(serial, TAG.INTEGER, 'the signer serial number');

  const digestAlgorithm = info[index];
  const digestId = algorithmOid(bytes, digestAlgorithm, 'the digest algorithm');
  const digestName = DIGEST_BY_OID[digestId.oid];
  index += 1;
  if (!digestName || !ACCEPTED_DIGESTS.includes(digestName)) {
    throw unrecognised('UNSUPPORTED_ALGORITHM', 'the signature uses a digest this check does not accept (SHA-256, SHA-384 or SHA-512 are)');
  }
  const signedAttrs = info[index];
  if (!signedAttrs || signedAttrs.tag !== 0xa0) {
    throw invalid('SIGNED_ATTRIBUTES_ABSENT', 'the signature has no signed attributes, so nothing binds it to this content');
  }
  index += 1;
  const signatureAlgorithm = info[index];
  const signatureId = algorithmOid(bytes, signatureAlgorithm, 'the signature algorithm');
  index += 1;
  if (signatureId.oid === OID.mlDsa65) {
    if (signatureId.parameters || digestId.parameters || digestName !== 'SHA-512' ||
        digestSet.length !== 1 || !equalBytes(elementBytes(bytes, digestSet[0]), elementBytes(bytes, digestAlgorithm))) {
      throw invalid('ALGORITHM_MISMATCH', 'the ML-DSA-65 seal must declare ML-DSA-65 and SHA-512 consistently with absent parameters');
    }
  } else {
    if (!Object.hasOwn(RSA_SIGNATURE_BY_OID, signatureId.oid)) {
      throw unrecognised('UNSUPPORTED_ALGORITHM', 'this verifier supports ML-DSA-65 and RSA with PKCS#1 v1.5');
    }
    const impliedDigest = RSA_SIGNATURE_BY_OID[signatureId.oid];
    if (impliedDigest !== null && impliedDigest !== digestName) {
      throw invalid('ALGORITHM_MISMATCH', 'the signature algorithm and the digest algorithm disagree');
    }
  }
  const signature = contentBytes(bytes, expectTag(info[index], TAG.OCTET_STRING, 'the signature'));

  return {
    bytes,
    certificates,
    signer: {
      issuerDer: elementBytes(bytes, issuer),
      serial: contentBytes(bytes, serial),
      digest: digestName,
      digestOid: digestId.oid, signatureOid: signatureId.oid, digestAlgorithm, signatureAlgorithm,
      signedAttrs,
      signature,
    },
  };
}
