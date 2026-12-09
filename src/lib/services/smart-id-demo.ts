import { createHash, verify } from "node:crypto";
import { z } from "zod";
import { issuer, root } from "./smart-id-demo-ca.ts";
import {
  buildOcspRequest,
  parseCertificate,
  readOcspResponse,
  type Certificate,
} from "./pdf-ltv.ts";
import {
  assembleSignedData,
  buildSignedAttributes,
  certificateMatchesName,
  isQualifiedSignatureCertificate,
  signatureAlgorithmFor,
} from "./signer-cms.ts";
import type { SigningProvider } from "./signing-providers.ts";
import {
  SigningProviderError,
  SigningProviderUnavailable,
} from "./signing-providers.ts";
import type { EnvSource } from "../utils/env.ts";

export const SMART_DEMO_ID = "sk-smart-id-demo";
export const SMART_DEMO_NAME = "SK Smart-ID Demo";
export const SMART_DEMO_POLICY = "sk-smart-id-demo-v1";
export const SMART_DEMO_SIGNER_NAME = "OK TEST";
const API = "https://sid.demo.sk.ee/smart-id-rp/v3";
const IDENTIFIER = "PNOEE-40504040001";
const DOCUMENT = IDENTIFIER + "-DEM2-Q";
const rp = {
  relyingPartyUUID: "00000000-0000-4000-8000-000000000000",
  relyingPartyName: "DEMO",
  certificateLevel: "QUALIFIED",
};
const ocspUrls = [
  "http://aia.demo.sk.ee/eidq2024e",
  "http://demo.sk.ee/ocsp",
] as const;
const reject = () =>
  new SigningProviderError("The Smart-ID Demo response could not be verified.");
const unavailable = () =>
  new SigningProviderUnavailable(
    "Smart-ID Demo verification is awaiting readback.",
  );
export function smartDemoWorkspaceId(env: EnvSource = process.env): string | null {
  const id = env.SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID;
  return id && /^ws_[0-9a-f]{24}$/.test(id) ? id : null;
}

export function smartDemoEnabled(
  workspace: string | null,
  env: EnvSource = process.env,
) {
  return !!workspace && smartDemoWorkspaceId(env) === workspace;
}
const fixedName = (name: string) =>
  name.trim().replace(/\s+/g, " ").toUpperCase() === SMART_DEMO_SIGNER_NAME;
export const matchesDemoGuest = fixedName;
const b64 = z
  .string()
  .max(48000)
  .regex(/^[A-Za-z0-9+/]+={0,2}$/);
const responseSchema = z.object({
  state: z.enum(["RUNNING", "COMPLETE"]),
  result: z
    .object({ endResult: z.string(), documentNumber: z.string().optional() })
    .optional(),
  cert: z.object({ value: b64, certificateLevel: z.string() }).optional(),
  signatureProtocol: z.string().optional(),
  signature: z
    .object({
      value: b64.optional(),
      signatureAlgorithm: z.string().optional(),
      signatureAlgorithmParameters: z.undefined().optional(),
      flowType: z.string().optional(),
    })
    .optional(),
  interactionTypeUsed: z.string().optional(),
});
const session = z.string().uuid();
const sessionPair = z
  .object({ certificateChoice: session, signing: session })
  .strict()
  .refine(({ certificateChoice, signing }) => certificateChoice !== signing);
export const validDemoSessions = (value: unknown) =>
  sessionPair.safeParse(value).success;
const localStep = (returnUrl: string, state: string) => {
  const url = new URL("/sign/smart-id-demo", returnUrl);
  url.searchParams.set("state", state);
  return url.toString();
};
const stateSchema = z.discriminatedUnion("step", [
  z.object({ step: z.literal("start"), until: z.number() }),
  z.object({ step: z.literal("review"), until: z.number() }),
  z.object({ step: z.literal("choice"), until: z.number(), choiceId: session }),
  z.object({
    step: z.literal("signature"),
    until: z.number(),
    choiceId: session,
    signatureId: session,
    certificate: b64,
    code: z.string().regex(/^\d{4}$/),
  }),
]);
async function boundedBytes(response: Response, limit: number) {
  if (!response.body) throw reject();
  const reader = response.body.getReader(),
    chunks: Buffer[] = [];
  let n = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      n += part.value.length;
      if (n > limit) throw reject();
      chunks.push(Buffer.from(part.value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks);
}
async function api(get: typeof fetch, path: string, data?: unknown) {
  const response = await get(API + path, {
    method: data ? "POST" : "GET",
    body: data ? JSON.stringify(data) : undefined,
    headers: {
      accept: "application/json",
      ...(data ? { "content-type": "application/json" } : {}),
    },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw reject();
  return JSON.parse(
    (await boundedBytes(response, 96 * 1024)).toString("utf8"),
  ) as unknown;
}
function live(c: Certificate, now: Date) {
  return (
    +now >= Date.parse(c.x509.validFrom) && +now <= Date.parse(c.x509.validTo)
  );
}
// Dependencies are explicit for local PKI fixtures. Runtime always supplies the pinned demo anchors and global fetch.
export async function verifyDemoChain(
  c: Certificate,
  ca: Certificate,
  anchor: Certificate,
  now: Date,
  get: typeof fetch,
) {
  if (
    ![c, ca, anchor].every((cert) => live(cert, now)) ||
    c.x509.ca ||
    !ca.x509.ca ||
    !anchor.x509.ca ||
    !c.issuerName.equals(ca.subjectName) ||
    !ca.issuerName.equals(anchor.subjectName) ||
    !c.x509.verify(ca.x509.publicKey) ||
    !ca.x509.verify(anchor.x509.publicKey) ||
    !anchor.x509.verify(anchor.x509.publicKey)
  )
    throw reject();
  await Promise.all(
    (
      [
        [c, ca],
        [ca, anchor],
      ] as const
    ).map(async ([subject, authority], i) => {
      const url = ocspUrls[i]!;
      if (subject.ocspUrls.length !== 1 || subject.ocspUrls[0] !== url)
        throw reject();
      const response = await get(url, {
        method: "POST",
        headers: {
          "content-type": "application/ocsp-request",
          accept: "application/ocsp-response",
        },
        body: new Uint8Array(buildOcspRequest(subject, authority)),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }).catch(() => {
        throw unavailable();
      });
      if (!response.ok) throw unavailable();
      const bytes = await boundedBytes(response, 96 * 1024);
      const answer = readOcspResponse(bytes, subject, authority, now, true);
      if (
        answer.status !== "good" ||
        +answer.staleAt <= +now ||
        !answer.data.equals(bytes)
      )
        throw reject();
    }),
  );
}
function unpack(value: string) {
  const b = Buffer.from(value, "base64");
  if (!b.length || b.toString("base64") !== value) throw reject();
  return b;
}

export function createSmartIdDemoProvider({
  ca = parseCertificate(Buffer.from(issuer, "base64")),
  anchor = parseCertificate(Buffer.from(root, "base64")),
  get = fetch,
}: {
  ca?: Certificate;
  anchor?: Certificate;
  get?: typeof fetch;
} = {}): SigningProvider {
  return {
    id: SMART_DEMO_ID,
    name: SMART_DEMO_NAME,
    async start({ signer, returnUrl, state, level }) {
      if (level !== "advanced" || !fixedName(signer.name)) throw reject();
      return {
        kind: "redirect",
        redirectUrl: localStep(returnUrl, state),
        data: { step: "start", until: Date.now() + 120000 },
      };
    },
    async resume({ data, returnUrl, state, contentDigest }) {
      const saved = stateSchema.parse(data);
      const ensureCurrent = () => {
        if (Date.now() >= saved.until) throw reject();
      };
      ensureCurrent();
      const redirect = (next: Record<string, unknown>) => ({
        kind: "redirect" as const,
        redirectUrl: localStep(returnUrl, state),
        data: { ...saved, ...next },
      });
      // A lost response to either POST ends this local operation. Only saved provider IDs can be polled.
      if (saved.step === "review") throw unavailable();
      const submit = async (path: string, body: unknown) => {
        try {
          return z
            .object({
              sessionID: session,
              vc: z
                .object({
                  type: z.literal("numeric4"),
                  value: z.string().regex(/^\d{4}$/),
                })
                .optional(),
            })
            .parse(await api(get, path, body));
        } catch {
          return null;
        } // The server may have accepted an action despite a lost response.
      };
      if (saved.step === "start") {
        const response = await submit(
          "/signature/certificate-choice/notification/etsi/" + IDENTIFIER,
          { ...rp, nonce: state.slice(0, 30) },
        );
        return response
          ? redirect({ step: "choice", choiceId: response.sessionID })
          : redirect({ step: "review" });
      }
      const id = saved.step === "choice" ? saved.choiceId : saved.signatureId;
      let raw: unknown;
      try {
        raw = await api(get, "/session/" + id + "?timeoutMs=1500");
      } catch (error) {
        if (error instanceof SigningProviderError) throw error;
        throw unavailable();
      }
      const result = responseSchema.parse(raw);
      if (result.state === "RUNNING") {
        if (result.result || result.cert || result.signature) throw reject();
        return redirect({});
      }
      if (
        result.result?.endResult !== "OK" ||
        result.result.documentNumber !== DOCUMENT ||
        result.cert?.certificateLevel !== "QUALIFIED" ||
        !result.cert.value
      )
        throw reject();
      const leaf = unpack(result.cert.value),
        c = parseCertificate(leaf);
      const subject = c.x509.toLegacyObject().subject;
      if (
        subject.GN !== "OK" ||
        subject.SN !== "TEST" ||
        subject.serialNumber !== IDENTIFIER ||
        !c.der.equals(leaf) ||
        c.x509.publicKey.asymmetricKeyType !== "rsa" ||
        !isQualifiedSignatureCertificate(c) ||
        !certificateMatchesName(c, SMART_DEMO_SIGNER_NAME) ||
        !c.contentCommitment ||
        !c.policyIds.includes("1.3.6.1.4.1.10015.17.2")
      )
        throw reject();
      await verifyDemoChain(c, ca, anchor, new Date(), get);
      ensureCurrent();
      const signedAttributes = buildSignedAttributes({
        certificate: leaf,
        contentDigest,
      });
      if (saved.step === "choice") {
        // Certificate selection can include the notification flow without a signature.
        if (
          result.signatureProtocol ||
          (result.signature &&
            (result.signature.flowType !== "Notification" ||
              result.signature.value !== undefined ||
              result.signature.signatureAlgorithm !== undefined))
        )
          throw reject();
        const response = await submit(
          "/signature/notification/document/" + DOCUMENT,
          {
            ...rp,
            nonce: state.slice(-30),
            signatureProtocol: "RAW_DIGEST_SIGNATURE",
            signatureProtocolParameters: {
              digest: createHash("sha256")
                .update(signedAttributes)
                .digest("base64"),
              signatureAlgorithm: "sha256WithRSAEncryption",
            },
            interactions: Buffer.from(
              JSON.stringify([
                {
                  type: "confirmationMessage",
                  displayText200: "Sign the SignuDoc Sandbox test agreement",
                },
              ]),
            ).toString("base64"),
          },
        );
        if (!response?.vc || response.sessionID === saved.choiceId)
          return redirect({ step: "review" });
        return redirect({
          step: "signature",
          signatureId: response.sessionID,
          certificate: result.cert.value,
          code: response.vc.value,
        });
      }
      if (
        result.cert.value !== saved.certificate ||
        result.signatureProtocol !== "RAW_DIGEST_SIGNATURE" ||
        result.interactionTypeUsed !== "confirmationMessage" ||
        result.signature?.flowType !== "Notification" ||
        result.signature.signatureAlgorithm !== "sha256WithRSAEncryption" ||
        !result.signature.value
      )
        throw reject();
      const signature = unpack(result.signature.value);
      if (!verify("sha256", signedAttributes, c.x509.publicKey, signature))
        throw reject();
      return {
        kind: "signed",
        method: SMART_DEMO_ID,
        demoSessions: {
          certificateChoice: saved.choiceId,
          signing: saved.signatureId,
        },
        cms: assembleSignedData({
          certificates: [leaf, ca.der, anchor.der],
          signedAttributes,
          signature,
          signatureAlgorithm: signatureAlgorithmFor(c),
        }),
      };
    },
  };
}
