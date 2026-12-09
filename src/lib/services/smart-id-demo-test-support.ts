// Local-only signing and OCSP peers with independent keys. No provider traffic.
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import forge from "node-forge";
import {
  algorithm,
  children,
  contextTag,
  der,
  elementBytes,
  encode,
  readTlv,
  TAG,
} from "./der.ts";
import { parseCertificate } from "./pdf-ltv.ts";
import { createSmartIdDemoProvider } from "./smart-id-demo.ts";

const sha256Rsa = "1.2.840.113549.1.1.11";
const signature = (key: string, data: Buffer) =>
  encode(TAG.bitString, Buffer.from([0]), sign("sha256", data, key));
const time = (n: number) =>
  encode(
    TAG.generalizedTime,
    Buffer.from(
      new Date(n)
        .toISOString()
        .replace(/[-:T]/g, "")
        .replace(/\.\d+Z$/, "Z"),
    ),
  );
const identity = "PNOEE-40504040001";
type Issuer = ReturnType<typeof keys> & { cert: forge.pki.Certificate };
function keys() {
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return { ...pair, signer: forge.pki.privateKeyFromPem(pair.privateKey) };
}
function issue(
  type: "root" | "issuer" | "signer",
  parent?: Issuer,
  gn = "OK",
  serial = identity,
) {
  const pair = keys(),
    cert = forge.pki.createCertificate(),
    endpoint =
      type === "issuer"
        ? "http://demo.sk.ee/ocsp"
        : "http://aia.demo.sk.ee/eidq2024e";
  cert.publicKey = forge.pki.publicKeyFromPem(pair.publicKey);
  cert.serialNumber = type === "root" ? "01" : type === "issuer" ? "02" : "03";
  cert.validity.notBefore = new Date(Date.now() - 86400000);
  cert.validity.notAfter = new Date(Date.now() + 86400000);
  cert.setSubject(
    type === "signer"
      ? [
          { name: "commonName", value: "TEST," + gn },
          { type: "2.5.4.4", value: "TEST" },
          { type: "2.5.4.42", value: gn },
          { type: "2.5.4.5", value: serial },
        ]
      : [{ name: "commonName", value: "Local fixture " + type }],
  );
  cert.setIssuer(parent?.cert.subject.attributes ?? cert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: type !== "signer", critical: true },
    {
      name: "keyUsage",
      keyCertSign: type !== "signer",
      nonRepudiation: type === "signer",
      digitalSignature: true,
      critical: true,
    },
    {
      id: "1.3.6.1.5.5.7.1.1",
      value: der
        .sequence(
          der.sequence(
            der.oid("1.3.6.1.5.5.7.48.1"),
            encode(0x86, Buffer.from(endpoint)),
          ),
        )
        .toString("binary"),
    },
    {
      id: "2.5.29.32",
      value: der
        .sequence(der.sequence(der.oid("1.3.6.1.4.1.10015.17.2")))
        .toString("binary"),
    },
    {
      id: "1.3.6.1.5.5.7.1.3",
      value: der
        .sequence(
          der.sequence(der.oid("0.4.0.1862.1.1")),
          der.sequence(der.oid("0.4.0.1862.1.4")),
        )
        .toString("binary"),
    },
  ]);
  cert.sign(parent?.signer ?? pair.signer, forge.md.sha256.create());
  const bytes = Buffer.from(
    forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(),
    "binary",
  );
  return { ...pair, cert, bytes, parsed: parseCertificate(bytes) };
}
export function smartIdFixture() {
  const root = issue("root"),
    issuer = issue("issuer", root),
    leaf = issue("signer", issuer),
    wrongName = issue("signer", issuer, "OTHER"),
    wrongSerial = issue("signer", issuer, "OK", "PNOEE-00000000000");
  const state = {
    beforeChoice: undefined as (() => Promise<void>) | undefined,
    badOcsp: "",
    badEndpoint: "",
    badCertificate: "",
    wrongDocument: false,
    unexpectedChoiceSignature: false,
    wrongSignature: false,
    unexpectedParameters: false,
    loseSigningReply: false,
    delay: 0,
  };
  let choiceId = "",
    signatureId = "",
    signedDigest = Buffer.alloc(0);
  const posts: string[] = [],
    reads: string[] = [],
    statuses: string[] = [];
  const get: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    if (init?.redirect !== "error")
      throw Error("All vendor requests must refuse redirects");
    if (u.protocol === "http:") {
      const isLeaf = u.href === "http://aia.demo.sk.ee/eidq2024e";
      if (!isLeaf && u.href !== "http://demo.sk.ee/ocsp")
        throw Error("Unexpected OCSP address");
      const which = isLeaf ? "leaf" : "issuer",
        parent = isLeaf ? issuer : root;
      statuses.push(which);
      const fault = which === state.badEndpoint ? state.badOcsp : "";
      if (fault === "offline") return new Response(null, { status: 503 });
      if (fault === "malformed") return new Response(new Uint8Array([1, 2]));
      const request = Buffer.from(init!.body as Uint8Array);
      let n = readTlv(request);
      for (let i = 0; i < 4; i++) n = children(request, n)[0]!;
      const match = elementBytes(request, n),
        now = Date.now() - (fault === "expired" ? 86400000 : 1000);
      const one = der.sequence(
        match,
        encode(
          fault === "revoked" ? 0xa1 : fault === "unknown" ? 0x82 : 0x80,
          fault === "malformedStatus" ? Buffer.from([1]) : Buffer.alloc(0),
        ),
        time(now),
        encode(contextTag(0), time(now + 600000)),
      );
      const tbs = der.sequence(
        encode(
          contextTag(2),
          der.octets(
            createHash("sha1")
              .update(
                fault === "wrongResponder"
                  ? leaf.parsed.subjectKey
                  : parent.parsed.subjectKey,
              )
              .digest(),
          ),
        ),
        time(now),
        der.sequence(one, ...(fault === "duplicate" ? [one] : [])),
      );
      const basic = der.sequence(
        tbs,
        algorithm(sha256Rsa),
        signature(
          fault === "forged" ? leaf.privateKey : parent.privateKey,
          tbs,
        ),
      );
      return new Response(
        new Uint8Array(
          der.sequence(
            encode(TAG.enumerated, Buffer.from([0])),
            encode(
              contextTag(0),
              der.sequence(der.oid("1.3.6.1.5.5.7.48.1.1"), der.octets(basic)),
            ),
          ),
        ),
      );
    }
    if (u.origin !== "https://sid.demo.sk.ee")
      throw Error("Unexpected RP address");
    if (init?.method === "POST") {
      posts.push(u.pathname);
      const body = JSON.parse(String(init.body));
      if (
        u.pathname.endsWith("/certificate-choice/notification/etsi/" + identity)
      ) {
        await state.beforeChoice?.();
        choiceId = randomUUID();
        return Response.json({ sessionID: choiceId });
      }
      if (
        !u.pathname.endsWith(
          "/signature/notification/document/" + identity + "-DEM2-Q",
        ) ||
        !choiceId
      )
        throw Error("Unexpected signing request");
      signatureId = randomUUID();
      signedDigest = Buffer.from(
        body.signatureProtocolParameters.digest,
        "base64",
      );
      if (state.loseSigningReply) throw Error("Lost acknowledgement");
      return Response.json({
        sessionID: signatureId,
        vc: { type: "numeric4", value: "0047" },
      });
    }
    reads.push(u.pathname);
    const id = u.pathname.split("/").at(-1);
    if (!id || (id !== choiceId && id !== signatureId))
      return new Response(null, { status: 404 });
    if (state.delay-- > 0) return Response.json({ state: "RUNNING" });
    const result = {
      state: "COMPLETE",
      result: {
        endResult: "OK",
        documentNumber: state.wrongDocument ? "other" : identity + "-DEM2-Q",
      },
      cert: {
        value: (state.badCertificate === "name"
          ? wrongName
          : state.badCertificate === "id"
            ? wrongSerial
            : leaf
        ).bytes.toString("base64"),
        certificateLevel: "QUALIFIED",
      },
    };
    if (id === choiceId)
      return Response.json({
        ...result,
        signature: {
          flowType: "Notification",
          ...(state.unexpectedChoiceSignature ? { value: "Zm9yZ2Vk" } : {}),
        },
      });
    // The vendor signs a prehashed PKCS#1 DigestInfo. No private customer content passes through this stub.
    const { privateEncrypt, constants } = await import("node:crypto");
    const digestInfo = der.sequence(
      algorithm("2.16.840.1.101.3.4.2.1"),
      der.octets(state.wrongSignature ? Buffer.alloc(32) : signedDigest),
    );
    return Response.json({
      ...result,
      signatureProtocol: "RAW_DIGEST_SIGNATURE",
      interactionTypeUsed: "confirmationMessage",
      signature: {
        flowType: "Notification",
        ...(state.unexpectedParameters
          ? { signatureAlgorithmParameters: { hashAlgorithm: "SHA-512" } }
          : {}),
        signatureAlgorithm: "sha256WithRSAEncryption",
        value: privateEncrypt(
          { key: leaf.privateKey, padding: constants.RSA_PKCS1_PADDING },
          digestInfo,
        ).toString("base64"),
      },
    });
  };
  return {
    provider: createSmartIdDemoProvider({
      ca: issuer.parsed,
      anchor: root.parsed,
      get,
    }),
    get sessions() {
      return { certificateChoice: choiceId, signing: signatureId };
    },
    posts,
    reads,
    statuses,
    state,
  };
}
