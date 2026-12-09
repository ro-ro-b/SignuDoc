import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import { decryptArchivePdf } from "./crypto.ts";
import {
  archiveDigest,
  archiveRecoveryKitSchema,
  decodeArchiveAsset,
  encodeArchiveAsset,
  ARCHIVE_MAX_ASSET_BYTES,
  ARCHIVE_MAX_PDF_BYTES,
  type ArchiveRecoveryKit,
} from "./proof.ts";
import {
  MAX_BROWSER_ASSET_BYTES,
  pdfByteLimit,
  prepareOwnerArchive,
  readBoundedBytes,
  readOwnerKey,
  recoverLegacyPdf,
  recoverOwnerPdf,
  verifiedOwnerKit,
  type OwnerKey,
} from "./browser-crypto.ts";
import { readRecordedDualArchiveCopy } from "./storage.ts";

const identity = {
  agreementId: "8da680d5-2e24-4cda-b257-10e9b4283057",
  reference: "SDT-EXAMPLE",
};
const pdf = new TextEncoder().encode(
  "%PDF-1.7\nWorkspace archive fixture\n%%EOF",
);
const options = {
  sealedPdfSha256: archiveDigest(pdf),
  maximumPdfBytes: ARCHIVE_MAX_PDF_BYTES,
  uploadPrefix: "private/agreement/",
};
const jsonFile = (value: unknown) =>
  new Blob([JSON.stringify(value)], { type: "application/json" });

function manifestFor(key: OwnerKey): Omit<ArchiveRecoveryKit, "recoveryKey"> {
  const object = "a".repeat(24);
  const hash = "1".repeat(64);
  return {
    schema: "signudoc-archive-recovery-v1",
    ownerAddress: "0x" + "1".repeat(40),
    agreementRecord: { business_ref: identity.reference, object_id: object },
    copies: {
      dualStorageId: object,
      dualIpfsId: object,
      ipfsPath: "/ipfs/b" + "a".repeat(52),
    },
    receipt: {
      objectId: object,
      actionId: object,
      templateId: object,
      nonce: 1,
      stateHash: "0x" + hash,
      previousStateHash: null,
      stateChangeId: object,
      feeWei: "1",
      snapshot: {
        schema: "signudoc-agreement-archive-v1",
        organization_id: object,
        agreement_object_id: object,
        completion_action_id: object,
        sealed_pdf_sha256: key.sealedPdfSha256,
        asset_sha256: key.assetSha256,
        ciphertext_sha256: key.ciphertextSha256,
        storage_receipt_sha256: hash,
        revision: 1,
        retained_until: 1800000000000,
      },
    },
  };
}

test("browser archive and refreshed retry are byte identical and recover through the Node implementation", async () => {
  const { asset, ownerKey } = await prepareOwnerArchive(pdf, options, identity);
  const ciphertext = decodeArchiveAsset(asset, ownerKey.assetSha256);
  assert.equal(archiveDigest(ciphertext), ownerKey.ciphertextSha256);
  assert.deepEqual(Buffer.from(asset), encodeArchiveAsset(ciphertext));
  assert.deepEqual(
    decryptArchivePdf(ciphertext, ownerKey.recoveryKey, ownerKey),
    Buffer.from(pdf),
  );
  assert.doesNotMatch(
    new TextDecoder().decode(asset),
    /recoveryKey|sealedPdfSha256/,
  );
  const saved = await readOwnerKey(jsonFile(ownerKey), identity);
  const resumed = await prepareOwnerArchive(pdf, options, identity, saved);
  assert.deepEqual(resumed.asset, asset);
  assert.deepEqual(resumed.ownerKey, ownerKey);
  const other = await prepareOwnerArchive(pdf, options, identity);
  assert.notEqual(other.ownerKey.recoveryKey, ownerKey.recoveryKey);
  assert.notEqual(other.ownerKey.nonce, ownerKey.nonce);

  const manifest = manifestFor(ownerKey);
  const kit = await verifiedOwnerKit(manifest, identity, saved, asset);
  assert.deepEqual(archiveRecoveryKitSchema.parse(kit), {
    ...manifest,
    recoveryKey: ownerKey.recoveryKey,
  });
});

test("PDF recovery returns the exact sealed bytes and authenticates the ciphertext before releasing them", async () => {
  const { asset, ownerKey } = await prepareOwnerArchive(pdf, options, identity);
  const recovered = await recoverOwnerPdf(
    manifestFor(ownerKey),
    identity,
    ownerKey,
    asset,
  );
  assert.deepEqual(recovered, pdf);
  recovered.fill(0);

  const ciphertext = decodeArchiveAsset(asset, ownerKey.assetSha256);
  ciphertext[ciphertext.length - 1] ^= 1;
  const alteredAsset = Uint8Array.from(encodeArchiveAsset(ciphertext));
  const alteredKey = {
    ...ownerKey,
    assetSha256: archiveDigest(alteredAsset),
    ciphertextSha256: archiveDigest(ciphertext),
  };
  await assert.rejects(
    recoverOwnerPdf(
      manifestFor(alteredKey),
      identity,
      alteredKey,
      alteredAsset,
    ),
    /exact sealed PDF/,
  );
});

test("the recorded Google Cloud Storage and IPFS copies each recover the original PDF independently", async () => {
  const original = await readFile(
    new URL(
      "../../../public/quote-demo/first-quote-QS-1048-unsigned.pdf",
      import.meta.url,
    ),
  );
  const { asset, ownerKey } = await prepareOwnerArchive(
    Uint8Array.from(original),
    { ...options, sealedPdfSha256: archiveDigest(original) },
    identity,
  );
  const manifest = manifestFor(ownerKey);
  const copies = {
    ...manifest.copies,
    dualStorageId: "b".repeat(24),
    dualIpfsId: "c".repeat(24),
  };
  const organizationId = manifest.receipt.snapshot.organization_id;
  const presence = {
    access: {
      credential: () => ({
        kind: "access" as const,
        organizationId,
        token: "fixture",
      }),
    },
    workspace: { organizationId },
  };
  const bases = {
    identity: "https://api.dual.network",
    sandbox: DUAL_SANDBOX_ORIGIN,
  };

  for (const provider of ["gcs", "ipfs"] as const) {
    const gcs = provider === "gcs";
    const id = gcs ? copies.dualStorageId : copies.dualIpfsId;
    const name = `archive-${provider}.json`;
    const path = gcs
      ? `${organizationId}/assets/${id}`
      : copies.ipfsPath.slice(6);
    const url = gcs
      ? `https://storage.googleapis.com/bucket/${path}`
      : `https://ipfs.io${copies.ipfsPath}`;
    const download = gcs ? `${url}?X-Goog-Signature=fixture` : url;
    const api = `${DUAL_SANDBOX_ORIGIN}/assets/${id}`;
    const read = (body: Uint8Array<ArrayBuffer>) => {
      const calls: string[] = [];
      const fetch: typeof globalThis.fetch = async (request, init) => {
        calls.push(String(request));
        if (request === api)
          return Response.json({
            id,
            name,
            path,
            url,
            provider,
            folder: "assets",
            size: asset.length,
            is_public: !gcs,
            hash: path,
          });
        if (request === `${api}/download?noRedirect=true`)
          return Response.json({ url: download });
        if (gcs && request === url && init?.method === "HEAD")
          return new Response(null, { status: 403 });
        assert.equal(request, download);
        return new Response(body);
      };
      const bytes = readRecordedDualArchiveCopy(
        { transport: { bases, fetch } },
        presence,
        {
          copies,
          name,
          provider,
          sha256: ownerKey.assetSha256,
        },
      );
      return { bytes, calls };
    };

    const expectedCalls = [
      api,
      `${api}/download?noRedirect=true`,
      ...(gcs ? [url] : []),
      download,
    ];
    const correct = read(asset);
    const encrypted = Uint8Array.from(await correct.bytes);
    assert.deepEqual(correct.calls, expectedCalls);
    const recovered = await recoverOwnerPdf(
      { ...manifest, copies },
      identity,
      ownerKey,
      encrypted,
    );
    assert.deepEqual(Buffer.from(recovered), original);
    recovered.fill(0);

    const altered = asset.slice();
    altered[0] ^= 1;
    const wrong = read(altered);
    await assert.rejects(wrong.bytes, /SHA-256/);
    assert.deepEqual(wrong.calls, expectedCalls);
  }
});

test("legacy kits recover the exact PDF only when the agreement and ciphertext match", async () => {
  const { asset, ownerKey } = await prepareOwnerArchive(pdf, options, identity);
  const kit = { ...manifestFor(ownerKey), recoveryKey: ownerKey.recoveryKey };
  const recovered = await recoverLegacyPdf(kit, identity.reference, asset);
  assert.deepEqual(recovered, pdf);
  recovered.fill(0);
  await assert.rejects(recoverLegacyPdf(kit, "SDT-WRONG", asset), /must match/);
  const altered = asset.slice();
  altered[0] ^= 1;
  await assert.rejects(
    recoverLegacyPdf(kit, identity.reference, altered),
    /must match/,
  );
});

test("recovery and resumed upload reject other agreements, altered keys, wrong PDF and substituted encrypted copies", async () => {
  const { asset, ownerKey } = await prepareOwnerArchive(pdf, options, identity);
  const other = await prepareOwnerArchive(pdf, options, identity);
  const manifest = manifestFor(ownerKey);
  await assert.rejects(
    readOwnerKey(jsonFile(ownerKey), { ...identity, agreementId: "other" }),
    /different agreement/,
  );
  await assert.rejects(
    readOwnerKey(
      jsonFile({ ...ownerKey, recoveryKey: "%".repeat(43) }),
      identity,
    ),
    /valid SignuDoc/,
  );
  await assert.rejects(
    prepareOwnerArchive(new Uint8Array([1]), options, identity, ownerKey),
    /sealed agreement/,
  );
  await assert.rejects(
    prepareOwnerArchive(pdf, options, identity, {
      ...ownerKey,
      recoveryKey: other.ownerKey.recoveryKey,
    }),
    /original archive/,
  );
  await assert.rejects(
    verifiedOwnerKit(
      manifest,
      identity,
      { ...ownerKey, recoveryKey: other.ownerKey.recoveryKey },
      asset,
    ),
    /exact sealed PDF/,
  );
  await assert.rejects(
    verifiedOwnerKit(manifest, identity, ownerKey, other.asset),
    /must match/,
  );
  await assert.rejects(
    verifiedOwnerKit(
      {
        ...manifest,
        agreementRecord: {
          business_ref: "other",
          object_id: manifest.agreementRecord.object_id,
        },
      },
      identity,
      ownerKey,
      asset,
    ),
    /must match/,
  );
  // Even internally matching outer commitments cannot bless the wrong plaintext.
  const wrongPdf = { ...ownerKey, sealedPdfSha256: "0".repeat(64) };
  await assert.rejects(
    verifiedOwnerKit(manifestFor(wrongPdf), identity, wrongPdf, asset),
    /exact sealed PDF/,
  );
});

test("download bounds cover streamed bodies regardless of content-length", async () => {
  assert.equal(
    pdfByteLimit({ ...options, maximumPdfBytes: Number.MAX_SAFE_INTEGER }),
    ARCHIVE_MAX_PDF_BYTES,
  );
  assert.equal(MAX_BROWSER_ASSET_BYTES, ARCHIVE_MAX_ASSET_BYTES);
  assert.deepEqual(await readBoundedBytes(new Response(pdf), pdf.length), pdf);
  await assert.rejects(
    readBoundedBytes(
      new Response(pdf, { headers: { "content-length": "1" } }),
      1,
    ),
    /exceeds/,
  );
  await assert.rejects(
    readBoundedBytes(
      new Response(pdf, { headers: { "content-length": "5000" } }),
      128,
    ),
    /size limit/,
  );
  await assert.rejects(
    readBoundedBytes(new Response(null, { status: 204 }), 128),
    /empty/,
  );
});
