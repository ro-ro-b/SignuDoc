"use client";

import { useState, type ChangeEvent } from "react";
import type { VerifyResult } from "@/lib/verify";
import {
  checkCertificateAgreement,
  checkWorkspaceSeal,
  VERDICT,
} from "../../../public/verify/dual/lib/seal-check.js";
import { sha256Hex } from "../../../public/verify/dual/lib/bytes.js";

type SealCheck = { verified: boolean; detail: string };

const dateFormatter = new Intl.DateTimeFormat("en-US", {
  dateStyle: "long",
  timeStyle: "short",
  timeZone: "UTC",
});

const STATUS_WORDS = {
  completed: "completed",
  declined: "declined",
  voided: "voided",
} as const;

async function checkRecordedSeal(
  bytes: Uint8Array,
  sha256: string,
  record: Extract<VerifyResult, { match: true }>,
): Promise<SealCheck> {
  const input = {
    bytes,
    expectedFileSha256: sha256,
    pinSha256: record.sealCertificateSha256,
    pinSource: "the completion record",
  };
  const result:
    | {
        verdict: string;
        summary: string;
        signed_attributes?: { signature_algorithm: string } | null;
      }
    | undefined =
    record.sealGuestCount > 0
      ? await checkCertificateAgreement(input, record.sealGuestCount)
      : await checkWorkspaceSeal(input);
  const algorithm =
    result && "signed_attributes" in result
      ? result.signed_attributes?.signature_algorithm
      : null;
  if (result?.verdict === VERDICT.VALID_PINNED && algorithm) {
    const label =
      algorithm === "ML-DSA-65" ? "post-quantum ML-DSA-65" : "classical RSA";
    return {
      verified: true,
      detail: `This device verified the ${label} installation seal against the signing certificate fingerprint in the completion record.`,
    };
  }
  if (
    result?.verdict === VERDICT.INTACT_UNPINNED &&
    !record.sealCertificateSha256 &&
    algorithm
  ) {
    return {
      verified: false,
      detail: `This device verified a ${algorithm} signature with the certificate inside the file. The completion record has no independent certificate fingerprint for this signature.`,
    };
  }
  return {
    verified: false,
    detail:
      result?.summary ||
      "The local verifier could not verify a seal covering this entire file.",
  };
}

export function VerifyForm() {
  const [fileName, setFileName] = useState<string | null>(null);
  const [hash, setHash] = useState<string | null>(null);
  const [answer, setAnswer] = useState<VerifyResult | null>(null);
  const [seal, setSeal] = useState<SealCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isChecking, setIsChecking] = useState(false);

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];

    setAnswer(null);
    setSeal(null);
    setError(null);
    setHash(null);

    if (!file) {
      setFileName(null);
      return;
    }

    setFileName(file.name);
    setIsChecking(true);

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sha256 = await sha256Hex(bytes);

      setHash(sha256);

      const response = await fetch("/api/verify", {
        body: JSON.stringify({ sha256 }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as
        (VerifyResult & { error?: string }) | null;

      if (!response.ok || !payload) {
        setError(payload?.error ?? "The file could not be checked right now.");
        return;
      }

      if (payload.match) {
        try {
          setSeal(await checkRecordedSeal(bytes, sha256, payload));
        } catch {
          setSeal({
            verified: false,
            detail:
              "The local seal check could not be completed on this device.",
          });
        }
      }
      setAnswer(payload);
    } catch {
      setError("The file could not be read.");
    } finally {
      setIsChecking(false);
    }
  }

  return (
    <div className="space-y-6">
      <label className="block cursor-pointer rounded-[1.25rem] border-2 border-dashed border-(--border-strong) bg-(--surface) px-6 py-8 text-center transition hover:border-(--accent) hover:bg-(--accent-softer)">
        <span className="block text-[0.9375rem] font-bold text-(--fg)">
          Choose a signed PDF or audit certificate
        </span>
        <span className="mt-1 block text-sm text-(--secondary)">
          The file stays on your device. Only its SHA-256 fingerprint is sent.
        </span>
        <input
          accept="application/pdf,.pdf"
          aria-label="PDF to verify"
          className="mx-auto mt-4 block max-w-full text-sm text-(--secondary) file:mr-3 file:min-h-10 file:cursor-pointer file:rounded-xl file:border-0 file:bg-(--accent) file:px-4 file:text-sm file:font-bold file:text-white hover:file:bg-(--accent-hover)"
          // One file at a time, so a verdict cannot land on the wrong one.
          disabled={isChecking}
          onChange={handleFile}
          type="file"
        />
      </label>

      <div aria-live="polite" className="space-y-3" role="status">
        {isChecking ? <p>Checking {fileName}...</p> : null}
        {error ? <p className="notice notice-danger">{error}</p> : null}
        {answer?.match === true ? (
          <div className="well rounded-2xl px-5 py-4">
            <p className="font-bold">
              The file fingerprint matches the{" "}
              {answer.fileKind === "signed-document"
                ? "signed document"
                : "audit certificate"}{" "}
              this site recorded for &ldquo;{answer.title}&rdquo;.
            </p>
            {seal && (
              <p className="mt-2 text-sm">
                <strong>
                  {seal.verified
                    ? "Installation seal verified."
                    : "Installation seal unconfirmed."}
                </strong>{" "}
                {seal.detail}
              </p>
            )}
            <p className="mt-2 text-sm text-(--secondary)">
              The envelope was {STATUS_WORDS[answer.status]}
              {answer.finishedAt
                ? ` on ${dateFormatter.format(new Date(answer.finishedAt * 1000))} UTC`
                : ""}{" "}
              with {answer.signerCount} signer
              {answer.signerCount === 1 ? "" : "s"}. Envelope ID{" "}
              {answer.envelopeId}.
            </p>
          </div>
        ) : null}
        {answer?.match === false ? (
          <div className="rounded-2xl bg-(--danger-soft) px-5 py-4">
            <p className="font-bold text-(--danger)">No match.</p>
            <p className="mt-2 text-sm text-(--secondary)">
              This site did not produce this exact file. It may have been
              changed, saved again by another program, or come from somewhere
              else. Ask the sender for the copy kept on this site.
            </p>
          </div>
        ) : null}
        {hash ? (
          <p className="well break-all px-4 py-3 font-mono text-xs text-(--secondary)">
            SHA-256: {hash}
          </p>
        ) : null}
      </div>
    </div>
  );
}
