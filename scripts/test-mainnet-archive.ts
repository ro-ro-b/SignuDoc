import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import {
  changeAgreementArchive,
  reviewAgreementArchiveFees,
  agreementArchiveRecoveryExport,
  agreementArchiveEncryptedCopy,
  authorizeArchiveUpload,
} from "../src/lib/dual-archive/service.ts";
import { archiveStorageConfirmationBytes } from "../src/lib/dual-archive/storage-terms.ts";
import { archiveDigest } from "../src/lib/dual-archive/proof.ts";
import { captureArchiveRecordEvidence } from "../src/lib/dual-archive/evidence.ts";
import { recoverArchive } from "./recover-dual-archive.ts";
import { runAgreementAction } from "../src/lib/dual-tenant/actions.ts";
import type { TenantRouting } from "../src/lib/dual-tenant/protocol.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import {
  checkAgainstDual,
  checkTenantFileSeal,
} from "../public/verify/tenant/record-check.js";
import { openTestDatabase } from "../src/lib/db/test-database.ts";
import { getWorkspaceEnvelopeDownload } from "../src/lib/downloads.ts";
import { senderPresence } from "../src/lib/dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  tenantContextFrom,
} from "../src/lib/dual-tenant/context.ts";
import { createTenantDraft } from "../src/lib/dual-tenant/draft.ts";
import { readMainnetAgreementReview } from "../src/lib/dual-tenant/mainnet-review.ts";
import { tenantHolderReceiptDocument } from "../src/lib/dual-tenant/publish.ts";
import { recordAgreement } from "../src/lib/dual-tenant/record.ts";
import { readTenantAgreement } from "../src/lib/dual-tenant/store.ts";
import { advanceTenantAgreement } from "../src/lib/dual-tenant/worker.ts";
import { readWorkspaceMode } from "../src/lib/dual-workspace/config.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../src/lib/dual-workspace/flow.ts";
import { DUAL_MAINNET_ORIGIN } from "../src/lib/dual-workspace/protocol.ts";
import { DualStandIn } from "../src/lib/dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../src/lib/electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../src/lib/services/email.ts";
import { createStorageService } from "../src/lib/services/storage.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../src/lib/signing.ts";

// Run with 'node --test scripts/test-mainnet-archive.ts'. The standard Postgres test
// suite uses a Sandbox database. This suite uses its own database on the same local server.
test("Mainnet archive consent, reconciliation, renewal and independent recovery", async (t) => {
  const endpoint = new URL(
    process.env.E2E_DATABASE_URL ??
      "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e",
  );
  assert.match(endpoint.protocol, /^postgres(?:ql)?:$/);
  assert.ok(
    ["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) &&
      !endpoint.search,
    "Use a local disposable Postgres server",
  );
  endpoint.pathname = "/signudoc_mainnet_archive_e2e";
  Object.assign(process.env, {
    E2E_DATABASE_URL: endpoint.href,
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_NETWORK: "mainnet",
    DUAL_WORKSPACE_SECRET: "disposable-mainnet-agreement-stand-in-only",
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:3100",
    DUAL_WORKSPACES: "on",
    EMAIL_DRIVER: "agentmail",
    AGENTMAIL_API_KEY: "fictional-in-memory-outbox",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: join(
      tmpdir(),
      `signudoc-mainnet-archive-e2e-${endpoint.port || "5432"}`,
    ),
    SIGNUDOC_MAINNET_DELIVERY: "on",
  });
  for (const name of [
    "AGENTMAIL_INBOX_ID",
    "DUAL_HOSTED",
    "DUAL_HUMAN_REF",
    "HOSTED_MODE",
    "SEAL_TIMESTAMP_URL",
    "SIGNUDOC_MAINNET_PILOT_ORG_ID",
    "VERCEL",
  ])
    delete process.env[name];

  const mode = readWorkspaceMode();
  assert.ok(mode.state === "on");
  // Use the real Mainnet origin in the signed receipt, intercepted entirely in memory.
  const provider = new DualStandIn({
    network: "mainnet",
    bases: { ...mode.config.bases, mainnet: DUAL_MAINNET_ORIGIN },
  });
  const unexpectedHosts: string[] = [];
  const assets = new Map<
    string,
    { metadata: Record<string, unknown>; bytes: Buffer }
  >();
  let uploads = 0,
    lostUpload = false,
    lostNative = false;
  const storageRequests: string[] = [];

  const fixtureFetch: typeof fetch = async (input, init) => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    if (
      ["https://storage.googleapis.com", "https://ipfs.dual.network"].includes(
        url.origin,
      )
    ) {
      assert.ok(!new Headers(init?.headers).has("authorization"));
      storageRequests.push(url.href);
      const asset = [...assets.values()].find(({ metadata }) =>
        url.href.startsWith(String(metadata.url)),
      );
      assert.ok(asset);
      if (init?.method === "HEAD") return new Response(null, { status: 403 });
      return new Response(new Uint8Array(asset.bytes));
    }
    if (
      url.origin === DUAL_MAINNET_ORIGIN &&
      url.pathname.startsWith("/assets")
    ) {
      storageRequests.push(url.href);
      assert.ok(new Headers(init?.headers).get("authorization"));
      if (init?.method === "POST") {
        uploads++;
        const form = init.body as FormData,
          file = form.get("file") as File;
        const id = (900000 + uploads).toString(16).padStart(24, "0"),
          kind = String(form.get("provider"));
        const cid =
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3ftevgilx77dewu7u4sx2ua5q";
        const path =
          kind === "gcs"
            ? organizationId + "/assets/" + id
            : cid + "/" + file.name;
        const bytes = Buffer.from(await file.arrayBuffer());
        const metadata = {
          id,
          name: file.name,
          folder: "assets",
          provider: kind,
          is_public: kind === "ipfs",
          path,
          url:
            (kind === "gcs"
              ? "https://storage.googleapis.com/archive-fixture/"
              : "https://ipfs.dual.network/ipfs/") + path,
          size: bytes.length,
          hash: cid,
        };
        assets.set(id, { metadata, bytes });
        if (lostUpload) {
          lostUpload = false;
          throw new Error("Fictional lost upload reply");
        }
        return Response.json(metadata);
      }
      if (url.pathname === "/assets")
        return Response.json({
          assets: [...assets.values()]
            .map((x) => x.metadata)
            .filter((x) => x.name === url.searchParams.get("name")),
          next: null,
        });
      const asset = assets.get(url.pathname.split("/")[2]!);
      assert.ok(asset);
      return Response.json(
        url.pathname.endsWith("/download")
          ? {
              url:
                asset.metadata.url +
                (asset.metadata.provider === "gcs"
                  ? "?X-Goog-Signature=fixture"
                  : ""),
            }
          : asset.metadata,
      );
    }
    if (
      url.origin !== DUAL_MAINNET_ORIGIN &&
      url.origin !== "http://127.0.0.1:3100"
    ) {
      unexpectedHosts.push(url.origin);
      throw new Error("Unexpected request outside the fixture");
    }
    // The general stand-in exposes a compact workspace activity list here.
    // Archive confirmation needs the exact authenticated action-log contract.
    if (url.pathname === "/ebus/action-logs") {
      const authenticated = await provider.fetch(input, init);
      if (!authenticated.ok) return authenticated;
      return provider.fetch(
        DUAL_MAINNET_ORIGIN + "/public/action-logs" + url.search,
      );
    }
    const response = await provider.fetch(input, init);
    if (lostNative && url.pathname === "/ebus/execute") {
      lostNative = false;
      throw new Error("Fictional lost native action response");
    }
    return response;
  };
  t.mock.method(globalThis, "fetch", fixtureFetch);
  const database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  t.after(() => database.end());
  const outbox: TransactionalEmailMessage[] = [];
  const mail: EmailService = {
    async send(message, options) {
      options?.beforeSubmit?.();
      outbox.push(message);
      return {
        accepted: [message.to],
        rejected: [],
        messageId: `local-${outbox.length}`,
      };
    },
    async sendBatch(messages, options) {
      return Promise.all(
        messages.map((message) => this.send(message, options)),
      );
    },
  };
  const storage = createStorageService();
  replaceTenantSeamsForTests({
    email: () => mail,
    storage: () => storage,
    fetch: fixtureFetch,
    sleep: async () => {},
    settleDelaysMs: [0, 0, 0],
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const ctx = tenantContextFrom(
    { ...mode.config, bases: provider.bases },
    { database },
  );
  const email = `owner-${randomUUID()}@example.test`;
  const organizationName = "Fictional Onboarding QA";
  const started = await startSignup(ctx.workspace, null, {
    consent: true,
    email,
    organizationName,
  });
  assert.ok(started.session);
  const token = started.session.token;
  await confirmEmail(ctx.workspace, token, {
    code: provider.latestCode(email, "confirm"),
  });
  const created = await createOrganization(ctx.workspace, token, {
    confirm: true,
    organizationName,
  });
  assert.ok(created.view.step === "active");
  const organizationId = created.view.organization.id;
  const organization = provider.organization(organizationId);
  assert.ok(organization);
  organization.balances.mainnet = BigInt("100000000000000000000");
  const owner = await senderPresence(ctx, token);
  process.env.AGENTMAIL_INBOX_ID = "fixture-sender@example.test";
  const pdf = await PDFDocument.create();
  pdf
    .addPage([612, 792])
    .drawText("Fictional Mainnet parity QA. No legal effect.");
  const source = await pdf.save();
  const sha256 = (bytes: Uint8Array) =>
    createHash("sha256").update(bytes).digest("hex");
  const meta = { ipAddress: null, userAgent: null };
  const paid = () => provider.count("mainnet", "POST", /^\/ebus\/execute$/);
  const guests = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      name: ["Ada Alder", "Ben Birch", "Cy Cedar"][i]!,
      email: `guest-${i}-${randomUUID()}@example.test`,
    }));
  const make = async (routing: TenantRouting = "ordered", count = 2) => {
    const parties = guests(count);
    const { envelopeId } = await createTenantDraft(ctx, owner, {
      filename: "fictional.pdf",
      pdf: source,
      title: `Fictional ${routing} agreement`,
      guests: parties,
      recordVersion: 2,
      routing,
    });
    return { id: envelopeId, parties };
  };
  const record = async (id: string) => {
    const review = await readMainnetAgreementReview(ctx, owner, id);
    assert.deepEqual(review.problems, []);
    const before = paid();
    await assert.rejects(recordAgreement(ctx, owner, id), /approve.*fees/);
    assert.equal(paid(), before);
    await runAgreementAction(
      ctx,
      owner,
      id,
      { action: "record", mainnetReviewSha256: review.digest },
      meta,
    );
    const a = await readTenantAgreement(database, id);
    assert.ok(a?.objectId);
    return review;
  };
  const act = (id: string, body: Record<string, unknown>) =>
    runAgreementAction(ctx, owner, id, body, meta);
  const invitation = (email: string) => {
    const message = outbox.findLast(
      (m) => m.to === email && m.template === "signing_invitation",
    );
    const raw = /\/sign\/([^\s"<]+)/.exec(message?.textBody ?? "")?.[1];
    assert.ok(raw, `Missing invitation for ${email}`);
    return decodeURIComponent(raw);
  };
  const verifyGuest = async (email: string) => {
    const guestToken = invitation(email);
    await sendSignerEmailCode(guestToken, { database, emailService: mail });
    const code = /^\d{6}$/m.exec(
      outbox.findLast((m) => m.to === email && m.template === "signing_code")!
        .textBody,
    )?.[0];
    assert.ok(code);
    await verifySignerCheck(
      guestToken,
      { code, method: "email_code" },
      { database },
    );
    await recordSignerConsent(
      guestToken,
      { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
      { database, verifiedMethods: ["email_code"] },
    );
    return guestToken;
  };
  const sign = async (id: string, guest: { email: string; name: string }) => {
    const guestToken = await verifyGuest(guest.email);
    const fields = await database.query<{ id: string }>(
      "select f.id from fields f join signers s on s.id=f.signer_id where f.envelope_id=$1 and s.email=$2",
      [id, guest.email],
    );
    await submitSigningForToken(
      guestToken,
      {
        clientTimezoneOffsetMinutes: 0,
        fields: fields.rows.map(({ id }) => ({
          fieldId: id,
          inputMethod: "typed",
          type: "signature",
          value: guest.name,
        })),
      },
      {
        database,
        verifiedMethods: ["email_code"],
        emailService: mail,
        storageService: storage,
        tenant: ctx,
      },
    );
    await advanceTenantAgreement(ctx, id);
  };
  const verify = async (id: string, count: number) => {
    for (
      let i = 0;
      i < 4 && !(await readTenantAgreement(database, id))?.completionReleasedAt;
      i++
    )
      await advanceTenantAgreement(ctx, id);
    const a = await readTenantAgreement(database, id);
    assert.ok(a?.completionReleasedAt);
    const native = provider.smartObjects.get(a.objectId!);
    assert.ok(native);
    assert.deepEqual(Object.keys(native.custom), ["fingerprint"]);
    assert.equal(native.history.length, count + 2);
    const before = paid();
    await advanceTenantAgreement(ctx, id);
    await act(id, { action: "check" });
    assert.equal(paid(), before, "completed replay must not spend again");
    const holder = await tenantHolderReceiptDocument(
      database,
      owner.workspace.id,
      id,
    );
    assert.ok(holder);
    const receipt = JSON.parse(holder);
    assert.equal(receipt.network, "dual-mainnet");
    assert.equal(receipt.dual_origin, DUAL_MAINNET_ORIGIN);
    const download = await getWorkspaceEnvelopeDownload(
      owner.workspace.id,
      id,
      "signed",
      { database },
    );
    const bytes = (await storage.getObject(download.key)).body;
    const seal = await checkTenantFileSeal(
      receipt,
      bytes,
      "fixture private holder receipt",
    );
    assert.equal(seal?.verdict, "SEAL_VALID_PINNED");
    const result = await checkAgainstDual({
      record: receipt,
      fileSha256: sha256(bytes),
      getJson: async (url: string) => {
        assert.equal(new URL(url).origin, DUAL_MAINNET_ORIGIN);
        const response = await fixtureFetch(url);
        return { status: response.status, json: await response.json() };
      },
    });
    assert.equal(result.outcome, "pass", JSON.stringify(result.checks));
    return receipt;
  };

  const draft = await make("ordered", 1);
  await record(draft.id);
  await act(draft.id, { action: "send", confirm: true, expiresInDays: 7 });
  await sign(draft.id, draft.parties[0]!);
  await verify(draft.id, 1);
  const archiveInput = { context: ctx, presence: owner, envelopeId: draft.id };
  const initial = { action: "archive" as const, revision: 0 };
  const before = paid();
  await t.test(
    "base agreement consent and unbound staging cannot dispatch archive providers",
    async () => {
      await assert.rejects(
        changeAgreementArchive(archiveInput, initial),
        /additional Mainnet fees/,
      );
      await assert.rejects(
        authorizeArchiveUpload(archiveInput, initial),
        /additional Mainnet fees/,
      );
      assert.equal(uploads, 0);
      assert.equal(paid(), before);
    },
  );
  const review = await reviewAgreementArchiveFees(archiveInput, initial);
  assert.equal(review.intent.keyCustody, "service");
  await t.test("changed term and fee digest cannot dispatch", async () => {
    await assert.rejects(
      changeAgreementArchive(archiveInput, {
        ...initial,
        retainedUntil: review.intent.retainedUntil - 1,
        mainnetReviewSha256: review.digest,
      }),
      /operation changed/,
    );
    assert.equal(uploads, 0);
    assert.equal(paid(), before);
  });
  await t.test(
    "lost upload reconciles exact saved approval without a duplicate upload",
    async () => {
      lostUpload = true;
      await assert.rejects(
        changeAgreementArchive(archiveInput, {
          ...initial,
          retainedUntil: review.intent.retainedUntil,
          mainnetReviewSha256: review.digest,
        }),
        /confirmed response/,
      );
      assert.equal(uploads, 1);
      assert.equal(paid(), before);
      const archived = await changeAgreementArchive(archiveInput, {
        action: "check",
        revision: 0,
      });
      assert.equal(archived.state, "confirmed");
      if (archived.state !== "confirmed") throw new Error("Archive held");
      assert.equal(archived.receipt.snapshot.network, "mainnet");
      assert.equal(
        archived.receipt.snapshot.retained_until,
        review.intent.retainedUntil,
      );
      assert.equal(uploads, 2);
      assert.equal(paid(), before + 1);
      await changeAgreementArchive(archiveInput, {
        ...initial,
        retainedUntil: review.intent.retainedUntil,
        mainnetReviewSha256: review.digest,
      });
      assert.equal(uploads, 2);
      assert.equal(paid(), before + 1);
    },
  );
  await t.test(
    "renewal binds signed terms and reconciles a lost action response without another charge",
    async () => {
      const keys = ["alpha", "beta"].map((id) => ({
        id,
        ...generateKeyPairSync("ed25519"),
      }));
      process.env.DUAL_ARCHIVE_STORAGE_OPERATORS = JSON.stringify(
        keys.map(({ id, publicKey }) => ({
          id,
          publicKey: publicKey
            .export({ type: "spki", format: "der" })
            .subarray(-32)
            .toString("base64url"),
        })),
      );
      const { readAgreementArchive } =
        await import("../src/lib/dual-archive/service.ts");
      const archived = await readAgreementArchive(archiveInput);
      assert.ok(archived.state === "confirmed" && archived.renewal);
      const target = archived.renewal.target;
      assert.equal(target.network, "mainnet");
      const storageConfirmations = keys.map(({ id, privateKey }) => {
        const body = {
          schema: "signudoc-archive-storage-confirmation-v1" as const,
          operatorId: id,
          confirmedAt: ctx.now(),
          target,
        };
        return {
          ...body,
          signature: signBytes(
            null,
            archiveStorageConfirmationBytes(body),
            privateKey,
          ).toString("base64url"),
        };
      });
      const renewal = {
        action: "renew" as const,
        revision: 1,
        storageConfirmations,
      };
      await assert.rejects(
        changeAgreementArchive(archiveInput, renewal),
        /additional Mainnet fees/,
      );
      const reviewed = await reviewAgreementArchiveFees(archiveInput, renewal);
      await assert.rejects(
        changeAgreementArchive(archiveInput, {
          ...renewal,
          mainnetReviewSha256: review.digest,
        }),
        /operation changed/,
      );
      lostNative = true;
      const renewed = await changeAgreementArchive(archiveInput, {
        ...renewal,
        mainnetReviewSha256: reviewed.digest,
      });
      assert.equal(renewed.state, "confirmed");
      assert.equal(uploads, 2);
      assert.equal(paid(), before + 2);
      await changeAgreementArchive(archiveInput, {
        action: "check",
        revision: 2,
      });
      assert.equal(paid(), before + 2);
      delete process.env.DUAL_ARCHIVE_STORAGE_OPERATORS;
    },
  );
  await t.test(
    "live capture and offline recovery verify exact Mainnet sealed PDF",
    async () => {
      const exported = await agreementArchiveRecoveryExport(archiveInput);
      assert.ok(exported.kit);
      const encrypted = await agreementArchiveEncryptedCopy(archiveInput);
      const evidence = await captureArchiveRecordEvidence(exported.kit);
      assert.equal(JSON.parse(evidence.toString()).origin, DUAL_MAINNET_ORIGIN);
      const dir = await mkdtemp(join(tmpdir(), "archive-mainnet-recovery-"));
      await writeFile(join(dir, "kit.json"), JSON.stringify(exported.kit), {
        mode: 0o600,
      });
      await writeFile(join(dir, "encrypted.json"), encrypted);
      await writeFile(join(dir, "evidence.json"), evidence);
      const savedFetch = globalThis.fetch;
      globalThis.fetch = async () => {
        throw new Error("Offline recovery attempted network");
      };
      try {
        await recoverArchive(
          join(dir, "kit.json"),
          join(dir, "recovered.pdf"),
          { asset: join(dir, "encrypted.json") },
          {
            path: join(dir, "evidence.json"),
            expectedSha256: archiveDigest(evidence),
          },
        );
        assert.equal(
          archiveDigest(await readFile(join(dir, "recovered.pdf"))),
          exported.kit.receipt.snapshot.sealed_pdf_sha256,
        );
      } finally {
        globalThis.fetch = savedFetch;
      }
    },
  );

  await t.test(
    "owner-held encryption binds approval before staging and preserves private key custody",
    async () => {
      const second = await make("ordered", 1);
      await record(second.id);
      await act(second.id, { action: "send", confirm: true, expiresInDays: 7 });
      await sign(second.id, second.parties[0]!);
      await verify(second.id, 1);
      const input = { ...archiveInput, envelopeId: second.id };
      const { readAgreementArchive } =
        await import("../src/lib/dual-archive/service.ts");
      const { prepareOwnerArchive, verifiedOwnerKit } =
        await import("../src/lib/dual-archive/browser-crypto.ts");
      const download = await getWorkspaceEnvelopeDownload(
        owner.workspace.id,
        second.id,
        "signed",
        { database },
      );
      const pdf = (await storage.getObject(download.key)).body;
      process.env.STORAGE_DRIVER = "blob"; // Provider operations still use the injected local store.
      try {
        const available = await readAgreementArchive(input);
        assert.ok(available.state === "available" && available.ownerEncryption);
        const agreement = await readTenantAgreement(database, second.id);
        assert.ok(agreement);
        const identity = {
          agreementId: second.id,
          reference: agreement.businessRef,
        };
        const { asset, ownerKey } = await prepareOwnerArchive(
          Uint8Array.from(pdf),
          available.ownerEncryption,
          identity,
        );
        const uploadKey =
          available.ownerEncryption.uploadPrefix +
          ownerKey.assetSha256 +
          ".json";
        const encryptedUpload = {
          uploadKey,
          assetSha256: ownerKey.assetSha256,
          sealedPdfSha256: ownerKey.sealedPdfSha256,
        };
        const command = {
          action: "archive" as const,
          revision: 0,
          encryptedUpload,
        };
        const beforeUploads = uploads,
          beforeActions = paid();
        await assert.rejects(
          authorizeArchiveUpload(input, command),
          /additional Mainnet fees/,
        );
        const review = await reviewAgreementArchiveFees(input, command);
        const approved = {
          ...command,
          mainnetReviewSha256: review.digest,
          retainedUntil: review.intent.retainedUntil,
        };
        const wrongSha = "a".repeat(64);
        await assert.rejects(
          authorizeArchiveUpload(input, {
            ...approved,
            encryptedUpload: {
              ...encryptedUpload,
              assetSha256: wrongSha,
              uploadKey:
                available.ownerEncryption.uploadPrefix + wrongSha + ".json",
            },
          }),
          /operation changed/,
        );
        assert.equal(uploads, beforeUploads);
        assert.equal(paid(), beforeActions);
        await authorizeArchiveUpload(input, approved);
        await storage.putObject({
          body: asset,
          contentType: "application/json",
          key: uploadKey,
        });
        const archived = await changeAgreementArchive(input, approved);
        assert.equal(archived.state, "confirmed");
        const exported = await agreementArchiveRecoveryExport(input);
        assert.ok(exported.manifest && !exported.kit);
        const bytes = await agreementArchiveEncryptedCopy(input);
        const kit = await verifiedOwnerKit(
          exported.manifest,
          identity,
          ownerKey,
          Uint8Array.from(bytes),
        );
        assert.equal(kit.recoveryKey, ownerKey.recoveryKey);
        const row = (
          await database.query(
            "select key_sealed from dual_agreement_archives where envelope_id=$1",
            [second.id],
          )
        ).rows[0];
        assert.equal(row.key_sealed, null);
        assert.equal(uploads, beforeUploads + 2);
        assert.equal(paid(), beforeActions + 1);
      } finally {
        process.env.STORAGE_DRIVER = "local";
      }
    },
  );
  assert.equal(
    provider.requests.filter((r) => r.plane === "sandbox").length,
    0,
  );
  assert.deepEqual(unexpectedHosts, []);
  assert.equal(
    storageRequests.filter((url) => url.includes("sandbox")).length,
    0,
  );
  t.diagnostic(
    `Four encrypted uploads, three archive actions, exact Mainnet recovery and owner-held keys, no Sandbox calls and no real network dispatch.`,
  );
});
