import {
  generateKeyPairSync,
  randomBytes,
  sign,
  X509Certificate,
} from "node:crypto";
import {
  contextTag,
  der,
  encode,
  encodeSmallInteger,
  encodeUnsignedInteger,
  TAG,
} from "./der.ts";
import type { GeneratedSealIdentity } from "./pdf-seal.ts";

export const ML_DSA_65_OID = "2.16.840.1.101.3.4.3.18";

function certificateTime(date: Date): Buffer {
  const digits = date.toISOString().slice(0, 19).replace(/[-:T]/g, "");
  return date.getUTCFullYear() < 2050
    ? encode(TAG.utcTime, Buffer.from(digits.slice(2) + "Z"))
    : encode(TAG.generalizedTime, Buffer.from(digits + "Z"));
}

function nameAttribute(oid: string, text: string) {
  const value = Buffer.from([...text].slice(0, 64).join(""), "utf8");
  return der.set(der.sequence(der.oid(oid), encode(0x0c, value)));
}

/** RFC 9881 self-issued end-entity certificate for this install's PDF seal. */
export function createMlDsaSealIdentity(
  commonName: string,
  organization?: string | null,
): GeneratedSealIdentity {
  const { privateKey, publicKey } = generateKeyPairSync("ml-dsa-65");
  const name = der.sequence(
    nameAttribute("2.5.4.3", commonName),
    ...(organization ? [nameAttribute("2.5.4.10", organization)] : []),
  );
  const algorithm = der.sequence(der.oid(ML_DSA_65_OID));
  const issued = new Date();
  const expires = new Date(issued);
  expires.setUTCFullYear(issued.getUTCFullYear() + 20);
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const critical = encode(TAG.boolean, Buffer.from([0xff]));
  const extensions = der.sequence(
    der.sequence(der.oid("2.5.29.19"), critical, der.octets(der.sequence())),
    der.sequence(
      der.oid("2.5.29.15"),
      critical,
      der.octets(encode(TAG.bitString, Buffer.from([6, 0xc0]))),
    ),
  );
  const body = der.sequence(
    encode(contextTag(0), encodeSmallInteger(2)),
    encodeUnsignedInteger(serial),
    algorithm,
    name,
    der.sequence(certificateTime(issued), certificateTime(expires)),
    name,
    publicKey.export({ format: "der", type: "spki" }),
    encode(contextTag(3), extensions),
  );
  const certificate = new X509Certificate(
    der.sequence(
      body,
      algorithm,
      encode(TAG.bitString, Buffer.from([0]), sign(null, body, privateKey)),
    ),
  );
  const certificatePem = certificate.toString();
  return {
    certificateChainPem: [certificatePem],
    certificatePem,
    privateKeyPem: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
  };
}
