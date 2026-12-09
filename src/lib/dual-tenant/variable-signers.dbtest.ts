import { sealedTestDocument } from "../services/sealed-test-document.ts";
import { saveTenantTemplate, createTenantDraftFromTemplate, listTenantTemplates } from "./templates.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import { Wallet } from "ethers";
import type pg from "pg";

import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import { createAgentMailEmailService } from "../services/email-agentmail.ts";
import { verifyAuditChain } from "../services/audit.ts";
import { createDownloadResponse } from "../download-response.ts";
import {
  createRecipientDownloadLink,
  ExpiredDownloadLinkError,
  getPublicEnvelopeDownloadForToken,
  getWorkspaceEnvelopeDownload,
  getWorkspaceVerificationBundleDownload,
  renewRecipientDownloadLinks,
} from "../downloads.ts";
import { recipientDownloadCapability } from "../services/downloads.ts";
import { readSignedGuestQuote } from "../dual-contracts/guest-quote.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  prepareWalletConsentForToken,
  getSigningPayloadForToken,
  SigningVerificationRequiredError,
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import { PERMITTED_USE_VERSION } from "../permitted-uses.ts";
import { checkAgreementKickoff, runKickoffWorker } from "./kickoff.ts";
import { readMainnetAgreementReview } from "./mainnet-review.ts";
import { checkAgreement, removeAgreement, runAgreementAction } from "./actions.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";
import { tenantContextFrom, withTenantWorkDeadline, type TenantContext } from "./context.ts";
import { deriveInvitationToken } from "./crypto.ts";
import { createTenantDraft, guestsFromForm, guestSignaturePlacement, validateV2Guests } from "./draft.ts";
import { readGuestCompletion } from "./guest-completion.ts";
import { INVITATION_LEASE_STALE_MS } from "./invitations.ts";
import {
  TenantError,
  tenantV2Stages,
  type TenantRouting,
  type TenantWriteStep,
  type TenantV2Snapshot,
} from "./protocol.ts";
import {
  buildTenantRegistration,
  tenantRecordDocument,
  tenantRegistry,
} from "./publish.ts";
import { recordAgreement } from "./record.ts";
import { nativeSnapshotFor, PRIVATE_FINGERPRINT_NATIVE_MODE } from "./private-fingerprint.ts";
import { sendAgreement } from "./send.ts";
import {
  tenantDataHash,
  tenantV2SnapshotProblems,
  v2CarriesForward,
} from "./snapshot.ts";
import {
  destroyAuthority,
  latestWrite,
  listOpenTenantAgreements,
  noteTenantReleaseProblem,
  readSignerEvidence,
  readTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
} from "./store.ts";
import { tenantAgreementView } from "./view.ts";
import { providerCallbacks, providerRequest, useProviderFixture } from "./provider-callback-test-support.ts";
import { advanceTenantAgreement, kickTenantAgreement, runTenantWorker, TENANT_WORK_BUDGET_MS } from "./worker.ts";

// Workspace agreements of 1 to 10 guests (owner-update-v2) end to end,
// against a real Postgres. Dual is SIMULATED by the in-memory stand-in
// (src/lib/dual-workspace/stand-in.ts) and so is email; no test reaches a
// network. Run with `npm run test:db`.

const SECRET = "variable-signers-dbtest-secret-0123456789";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const envBefore = new Map<string, string | undefined>();
const outbox: TransactionalEmailMessage[] = [];
const nativeCustomAt = async (envelopeId: string, step: TenantWriteStep) => {
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const write = latestWrite(await readTenantWrites(database, envelopeId), step)!;

  return nativeSnapshotFor(agreement, write.snapshot!);
};
const emailService = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);

    return {
      accepted: [message.to],
      messageId: `m-${String(outbox.length)}`,
      rejected: [],
    };
  },
  sendBatch: async () => [],
} as unknown as EmailService;

/** The mail provider takes the message, and its answer is lost on the way back. */
const answerLost = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);

    throw new Error(
      "AgentMail could not be reached, or did not answer in time (AbortError). The message was not sent again.",
    );
  },
  sendBatch: async () => [],
} as unknown as EmailService;

function setEnv(values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    if (!envBefore.has(name)) envBefore.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-variable-signers-"));
  setEnv({
    APP_URL: "http://localhost:3100",
    DUAL_HOSTED: undefined,
    DUAL_HUMAN_REF: undefined,
    DUAL_WORKSPACE_SECRET: SECRET,
    DUAL_WORKSPACE_STAND_IN_URL: undefined,
    DUAL_WORKSPACES: undefined,
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    HOSTED_MODE: undefined,
    SEAL_TIMESTAMP_URL: undefined,
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
    VERCEL: undefined,
  });
  storageService = createStorageService();
});

after(async () => {
  // A workspace's envelopes keep their workspace from being deleted; the
  // workspace tests delete every workspace, so these go first.
  await database.query(`delete from envelopes where workspace_id is not null`);
  await database.end();

  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  await rm(workDir, { force: true, recursive: true });
});

function harness(publicOrigins = false) {
  let clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock, ...(publicOrigins ? { bases: { identity: "https://identity.dual-stand-in.test", sandbox: "https://api-sandbox.dual.network" } } : {}) });
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
  const workspace: WorkspaceContext = {
    config: {
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key: key.key,
      keyId: key.keyId,
      secureCookies: true,
      standIn: true,
    },
    database,
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
    transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: noWait },
  };
  const tenant = (overrides: Partial<TenantContext> = {}): TenantContext =>
    tenantContextFrom(workspace.config, {
      database,
      email: () => emailService,
      now: () => clock,
      settleDelaysMs: [0, 0, 0],
      sleep: noWait,
      storage: () => storageService,
      transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: noWait },
      workspace,
      ...overrides,
    });

  return {
    advance(ms: number) {
      clock += ms;
    },
    standIn,
    tenant,
    workspace,
  };
}

type Harness = ReturnType<typeof harness>;

async function signUp(h: Harness, label: string) {
  const email = `${label}+${randomUUID().slice(0, 8)}@example.test`;
  const started = await startSignup(h.workspace, null, {
    consent: true,
    email,
    organizationName: `${label} Studio`,
  });
  const token = started.session!.token;

  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  const created = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: `${label} Studio`,
  });

  assert.ok(created.view.step === "active");

  return { email, organizationId: created.view.organization.id, token };
}

async function fund(h: Harness, sender: { organizationId: string; token: string }) {
  await claimFaucet(h.workspace, sender.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: sender.organizationId,
  });
}

async function samplePdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  pdf.addPage([612, 792]).drawText("A fictional, non-binding agreement.", {
    font,
    x: 72,
    y: 720,
  });

  return pdf.save();
}

const NAMES = [
  "Ada Alder",
  "Ben Birch",
  "Cy Cedar",
  "Di Dogwood",
  "Eli Elm",
  "Flo Fir",
  "Gus Gum",
  "Hal Hazel",
  "Ivy Ilex",
  "Jo Juniper",
];

const people = (count: number) =>
  NAMES.slice(0, count).map((name) => ({
    email: `${name.split(" ")[0]!.toLowerCase()}+${randomUUID().slice(0, 8)}@example.test`,
    name,
  }));

type Party = { email: string; fields: string[]; name: string };

/**
 * A record version 2 draft from the composer: `count` guests, in order; or,
 * with `routing` "parallel", as a template saved so makes it.
 */
async function draftV2(
  h: Harness,
  presence: SenderPresence,
  count: number,
  routing: TenantRouting = "ordered",
  signerAssurance?: string,
  signingWallets?: readonly string[],
) {
  const guests = people(count).map((guest, index) => ({
    ...guest,
    ...(signingWallets ? { signingWalletAddress: signingWallets[index] } : {}),
  }));
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "agreement.pdf",
    guests,
    pdf: await samplePdf(),
    recordVersion: 2,
    routing,
    signerAssurance,
    title: "Fictional supply agreement",
  });
  const fields = await database.query<{ email: string; id: string }>(
    `select s.email, f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );

  return {
    envelopeId,
    parties: guests.map(
      (person): Party => ({
        ...person,
        fields: fields.rows
          .filter((row) => row.email === person.email)
          .map((row) => row.id),
      }),
    ),
  };
}

/** A funded sender's record version 2 agreement of `count` guests, recorded and sent. */
async function sentV2(h: Harness, label: string, count: number) {
  const sender = await signUp(h, label);

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, count);

  await recordAgreement(h.tenant(), presence, envelopeId);

  const sent = await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  return { envelopeId, parties, presence, sender, sent };
}

/** The link in the latest invitation a guest received. */
function invitedToken(party: Party): string {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast(
      (message) => message.to === party.email && message.template === "signing_invitation",
    )?.textBody ?? "",
  )?.[1];

  assert.ok(invited, `${party.name} has an invitation`);

  return decodeURIComponent(invited);
}

/**
 * A guest signs with the link they were sent: code, consent, signature.
 * `checked`: they did the code and consent already, and submit again.
 */
async function sign(
  envelopeId: string,
  party: Party,
  {
    checked = false,
    presentedViewSha256,
    submitWith = database,
  }: { checked?: boolean; presentedViewSha256?: string; submitWith?: pg.Pool } = {},
) {
  const token = invitedToken(party);
  const passed = { database, verifiedMethods: ["email_code" as const] };

  if (!checked) {
    await sendSignerEmailCode(token, { database, emailService });

    const code = /^\d{6}$/m.exec(
      outbox.findLast((m) => m.to === party.email && m.template === "signing_code")
        ?.textBody ?? "",
    )?.[0];

    await verifySignerCheck(token, { code, method: "email_code" }, { database });
    await recordSignerConsent(
      token,
      { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
      passed,
    );
  }

  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      ...(presentedViewSha256 ? { presentedViewSha256 } : {}),
      fields: party.fields.map((fieldId) => ({
        fieldId,
        inputMethod: "typed",
        type: "signature",
        value: party.name,
      })),
    },
    { ...passed, database: submitWith, emailService, storageService },
  );
}

const statuses = async (envelopeId: string) =>
  (
    await database.query<{ status: string }>(
      `select status from signers where envelope_id = $1 order by sign_order`,
      [envelopeId],
    )
  ).rows.map((row) => row.status);

const invitationsTo = (party: Party) =>
  outbox.filter(
    (message) => message.to === party.email && message.template === "signing_invitation",
  ).length;

const isTenantError = (code: string) => (error: unknown) =>
  error instanceof TenantError && error.code === code;

test("signed guests can read waiting and confirmed completion and retrieve the same private bundle", async (t) => {
  const h = harness(true);
  const c = h.tenant();
  const { envelopeId, parties, presence } = await sentV2(h, "guest-completion", 2);
  const [first, second] = parties;
  const firstToken = invitedToken(first);

  await providerCallbacks(t, c);
  const { GET } = await import("../../app/api/signing/[token]/completion/route.ts");
  const request = async (token: string, query = "", cookieToken: string | null = token) => {
    const previous = process.env.DUAL_WORKSPACES;
    process.env.DUAL_WORKSPACES = "on";
    try {
      const url = new URL(
        `/api/signing/${encodeURIComponent(token)}/completion${query}`,
        "http://localhost:3100",
      );
      return await GET(providerRequest(url, cookieToken ?? token, "GET", cookieToken !== null), {
        params: Promise.resolve({ token }),
      });
    } finally {
      if (previous === undefined) delete process.env.DUAL_WORKSPACES;
      else process.env.DUAL_WORKSPACES = previous;
    }
  };

  const assertUnavailable = async (response: Response) => {
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), { error: "Signing confirmation is unavailable." });
  };
  const file = "?file=verification-bundle";
  await assertUnavailable(await request(firstToken));
  await assertUnavailable(await request(firstToken, file));

  await sign(envelopeId, first);
  const waiting = await request(firstToken, "?title=Spoofed");
  assert.equal(waiting.status, 200);
  assert.equal(waiting.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await waiting.json(), {
    title: "Fictional supply agreement",
    networkName: "Dual Sandbox",
    state: "waiting",
    remainingSigners: 1,
    nextSignerPosition: 2,
  });
  await assertUnavailable(await request(firstToken, file));

  await advanceTenantAgreement(h.tenant({ email: () => answerLost }), envelopeId);
  const secondToken = invitedToken(second);
  assert.equal((await readTenantInvitations(database, envelopeId))[1]?.state, "unknown");
  await assertUnavailable(await request(firstToken, "", secondToken));
  await assertUnavailable(await request(firstToken, file, secondToken));
  await assertUnavailable(await request(secondToken));

  await sign(envelopeId, second);
  for (const token of [firstToken, secondToken]) {
    const pending = await request(token);
    assert.equal(pending.status, 200);
    assert.deepEqual(await pending.json(), {
      title: "Fictional supply agreement",
      networkName: "Dual Sandbox",
      state: "confirming",
    });
    await assertUnavailable(await request(token, file));
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    if ((await readTenantAgreement(database, envelopeId))?.completionReleasedAt) break;
    await advanceTenantAgreement(c, envelopeId);
  }
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.completionReleasedAt);
  assert.equal((await readGuestCompletion(c, secondToken, ["email_code"]))?.state, "ready");

  const ownerDownload = await getWorkspaceVerificationBundleDownload(
    presence.workspace.id, envelopeId, database,
  );
  const ownerBundle = Buffer.from(await (await createDownloadResponse(ownerDownload, { storageService })).arrayBuffer());
  const tokenCount = async () => (await database.query(
    "SELECT 1 FROM recipient_download_tokens WHERE envelope_id = $1", [envelopeId],
  )).rowCount;
  const existingLinks = await tokenCount();
  for (const token of [firstToken, secondToken]) {
    await assertUnavailable(await request(token, "", null));
    await assertUnavailable(await request(token, file, null));
    const status = await request(token);
    assert.deepEqual(await status.json(), {
      title: "Fictional supply agreement",
      networkName: "Dual Sandbox",
      state: "ready",
      reference: agreement.businessRef,
      verificationPath: "/verify/tenant",
      bundleAvailable: true,
    });
    const download = await request(token, file);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "application/octet-stream");
    assert.equal(download.headers.get("cache-control"), "private, no-store");
    assert.match(download.headers.get("content-disposition") ?? "", /\.signudoc/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), ownerBundle);
  }
  assert.equal(await tokenCount(), existingLinks);
  h.advance(8 * 24 * 60 * 60 * 1000);
  await assertUnavailable(await request(firstToken));
  await assertUnavailable(await request(firstToken, file));
});

test("quote invitations, code, private signing view and receipt identify the original and amendment", async () => {
  const h = harness(true);
  const c = h.tenant();
  const sender = await signUp(h, "quote-guest");
  await fund(h, sender);
  const presence = await senderPresence(c, sender.token);
  const guest = people(1)[0]!;
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  page.drawText("Service quote QS-4317", { x: 72, y: 730 });
  page.drawText("Quote total A$1,250", { x: 72, y: 700 });
  const { envelopeId } = await createTenantDraft(c, presence, {
    guests: [guest], pdf: await pdf.save(), filename: "quote.pdf", recordVersion: 2,
    title: "Service quote QS-4317 for A$1,250",
  });
  await assert.rejects(
    getWorkspaceVerificationBundleDownload(presence.workspace.id, envelopeId, database),
    { statusCode: 404 },
  );
  await recordAgreement(c, presence, envelopeId);
  await sendAgreement(c, presence, envelopeId, { confirm: true, expiresInDays: 7 });
  const id = (await readTenantAgreement(database, envelopeId))!.businessRef;
  const fields = (await database.query<{ id: string }>("SELECT id FROM fields WHERE envelope_id = $1", [envelopeId])).rows;
  const party = { ...guest, fields: fields.map((row) => row.id) };
  const firstToken = invitedToken(party);
  const latest = (template: string) => outbox.findLast((m) => m.to === guest.email && m.template === template)!;
  assert.match(latest("signing_invitation").subject, /QS-4317 · Original · A\$1,250/);
  assert.ok(latest("signing_invitation").textBody.includes(id));
  const { controlInvitation } = await import("./link-controls.ts");
  for (const action of ["resend", "replace"] as const) {
    await controlInvitation(c, presence, envelopeId, { action, position: 1, requestId: randomUUID(), confirm: true });
    const html = latest("signing_invitation").htmlBody ?? "";
    assert.match(html, />QS-4317 · Original</);
    assert.match(html, />Review and sign quote</);
  }
  const token = invitedToken(party);
  assert.notEqual(token, firstToken);
  const verified = ["email_code"] as const;
  await assert.rejects(getSigningPayloadForToken(token, { database, tenant: c }), (error) =>
    error instanceof SigningVerificationRequiredError && !JSON.stringify(error.details).includes("1,250"));
  const live = await getSigningPayloadForToken(token, { database, tenant: c, verifiedMethods: verified });
  const version = { quoteId: "QS-4317", label: "Original", total: "A$1,250", previousTotal: null, businessRef: id };
  assert.deepEqual(live.quoteVersion, version);
  assert.equal(await readSignedGuestQuote(c, token, verified), null);
  const { signingViewDocument } = await import("../signed-view.ts");
  const { sourceSha256 } = (await readTenantAgreement(database, envelopeId))!;
  const presentedViewSha256 = sha256(Buffer.from(signingViewDocument(sourceSha256, live)));
  const done = await sign(envelopeId, party, { presentedViewSha256 });
  assert.equal(done.redirectPath, `/sign/${token}/done`);
  assert.match(latest("signing_code").subject, /QS-4317 · Original · A\$1,250/);
  assert.deepEqual(await readSignedGuestQuote(c, token, verified), version);
  assert.equal(await readSignedGuestQuote(c, firstToken, verified), null);
  assert.equal(await readSignedGuestQuote(c, token, []), null);
  for (let i = 0; i < 5 && !latest("completion_notification"); i++) {
    await advanceTenantAgreement(c, envelopeId);
  }
  const completion = latest("completion_notification");
  assert.match(completion.subject, /QS-4317 · Original/);
  assert.match(completion.textBody, /You signed QS-4317 · Original/);
  assert.ok(completion.textBody.includes("Original total A$1,250"));
  assert.ok(completion.htmlBody?.includes(id));
  assert.ok(
    completion.attachments?.some(
      ({ contentType, filename }) =>
        contentType === "application/json" && filename.endsWith(" - holder receipt.json"),
    ),
  );
  assert.match(completion.htmlBody ?? "", /Keep the attached holder receipt/);
  assert.match(completion.textBody, /\/verify\/tenant/);
  const bundleUrl = /Download verification bundle: (https?:[^\s]+)/.exec(completion.textBody)?.[1];
  assert.ok(bundleUrl);
  const bundleToken = new URL(bundleUrl).pathname.split("/").at(-1)!;
  assert.match(bundleToken, /^bundle-v1\./);
  const download = await getPublicEnvelopeDownloadForToken(bundleToken, { database });
  assert.equal(download.fileType, "verification-bundle");
  const ownerDownload = await getWorkspaceVerificationBundleDownload(presence.workspace.id, envelopeId, database);
  const ownerResponse = await createDownloadResponse(ownerDownload, { storageService });
  const guestResponse = await createDownloadResponse(download, { storageService });
  const bundle = Buffer.from(await guestResponse.arrayBuffer());
  assert.deepEqual(Buffer.from(await ownerResponse.arrayBuffer()), bundle);
  const receiptLength = bundle.readUInt32BE(8);
  assert.equal(bundle.subarray(0, 8).toString("ascii"), "SDOCVB01");
  assert.deepEqual(bundle.subarray(12, 12 + receiptLength), Buffer.from(
    completion.attachments!.find(file => file.contentType === "application/json")!.content,
  ));
  assert.deepEqual(bundle.subarray(12 + receiptLength), Buffer.from(
    completion.attachments!.find(file => file.filename.endsWith(" - signed.pdf"))!.content,
  ));
  await assert.rejects(
    getWorkspaceVerificationBundleDownload(randomUUID(), envelopeId, database),
    { statusCode: 404 },
  );

  const signedUrl = /Signed PDF: (https?:[^\s]+)/.exec(completion.textBody)![1]!;
  const pdfToken = new URL(signedUrl).pathname.split("/").at(-1)!;
  assert.equal((await getPublicEnvelopeDownloadForToken(pdfToken, { database })).fileType, "signed");
  await assert.rejects(getPublicEnvelopeDownloadForToken(`bundle-v1.${pdfToken}`, { database }), {
    statusCode: 410,
  });

  // Give a copy-recipient row even a correctly formed bundle capability.
  // A token cannot override recipient role.
  const copyId = randomUUID();
  await database.query(
    `INSERT INTO signers (id, envelope_id, name, email, sign_order, status, role)
     VALUES ($1, $2, 'Copy recipient', 'copy@example.test', 2, 'pending', 'cc')`,
    [copyId, envelopeId],
  );
  const copyLink = await createRecipientDownloadLink(
    { envelopeId, signerId: copyId, fileType: "signed", includeVerificationBundle: true },
    { database },
  );
  const copyBundleToken = new URL(copyLink.verificationBundleUrl!).pathname.split("/").at(-1)!;
  await assert.rejects(getPublicEnvelopeDownloadForToken(copyBundleToken, { database }), {
    statusCode: 410,
  });
  assert.equal((await getPublicEnvelopeDownloadForToken(copyLink.token, { database })).fileType, "signed");
  await database.query("DELETE FROM signers WHERE id = $1 AND envelope_id = $2", [copyId, envelopeId]);

  const { tokenHash } = recipientDownloadCapability(bundleToken);
  await database.query(
    "UPDATE recipient_download_tokens SET expires_at = created_at WHERE token_hash = $1",
    [tokenHash],
  );
  await assert.rejects(getPublicEnvelopeDownloadForToken(bundleToken, { database }), ExpiredDownloadLinkError);
  await renewRecipientDownloadLinks(bundleToken, {
    database,
    async sendLinks({ signer, verificationBundleUrl }) {
      assert.equal(signer.email, guest.email);
      assert.ok(verificationBundleUrl);
      const newToken = new URL(verificationBundleUrl).pathname.split("/").at(-1)!;
      assert.notEqual(newToken, bundleToken);
      assert.equal((await getPublicEnvelopeDownloadForToken(newToken, { database })).fileType, "verification-bundle");
    },
  });

  const originalReceipt = JSON.parse((await readTenantAgreement(database, envelopeId))!.registration!).record;
  assert.deepEqual(originalReceipt.browser_view_reports, [1]);
  assert.doesNotMatch(JSON.stringify(originalReceipt), new RegExp(presentedViewSha256));
  const { exportVerifiedWorkspaceAudit } = await import("./audit-export.ts");
  const { viewerPresence } = await import("./authority.ts");
  const owner = await viewerPresence(c, sender.token);
  const audit = await exportVerifiedWorkspaceAudit(c, owner, envelopeId);
  assert.match(audit.body, new RegExp(presentedViewSha256));
  assert.ok(audit.body.includes(guest.email));
  const { readContractView } = await import("../dual-contracts/register.ts");
  const { createContractSuccessor } = await import("../dual-contracts/successors.ts");
  const prior = await readContractView(database, presence.workspace.id, envelopeId, true);
  const revision = await createContractSuccessor(c, presence, envelopeId, {
    kind: "amendment", requestId: randomUUID(), confirm: true, effective: "2026-12-01", ends: "",
    terms: "Revised total A$1,850", guests: [guest], finalSha256: prior.agreement.finalSha256,
  });
  await recordAgreement(c, presence, revision.envelopeId);
  await sendAgreement(c, presence, revision.envelopeId, { confirm: true, expiresInDays: 7 });
  const revisedToken = invitedToken(party);
  const revised = await getSigningPayloadForToken(revisedToken, { database, tenant: c, verifiedMethods: verified });
  assert.notEqual(revised.quoteVersion?.businessRef, id);
  assert.equal(revised.quoteVersion?.label, "Revision 2");
  assert.equal(revised.quoteVersion?.total, "A$1,850");
  assert.equal(revised.quoteVersion?.previousTotal, "A$1,250");
  assert.match(latest("signing_invitation").subject, /QS-4317 · Revision 2 · A\$1,850/);
  assert.ok(latest("signing_invitation").textBody.includes("Earlier total A$1,250 → Revised total A$1,850"));
  const revisedFields = revised.currentSignerFields.map((field) => field.id);
  await sign(revision.envelopeId, { ...guest, fields: revisedFields });
  assert.deepEqual(await readSignedGuestQuote(c, revisedToken, verified), revised.quoteVersion);
  assert.deepEqual(await readSignedGuestQuote(c, token, verified), version);
  for (let i = 0; i < 5 && latest("completion_notification") === completion; i++) {
    await advanceTenantAgreement(c, revision.envelopeId);
  }
  assert.match(latest("completion_notification").subject, /QS-4317 · Revision 2/);
  const revisionReceipt = JSON.parse((await readTenantAgreement(database, revision.envelopeId))!.registration!).record;
  assert.deepEqual(revisionReceipt.browser_view_reports, []);
  assert.ok(latest("completion_notification").textBody.includes("You signed QS-4317 · Revision 2"));
  h.advance(8 * 24 * 60 * 60 * 1000);
  assert.equal(await readSignedGuestQuote(c, token, verified), null);
});

test("participant wallet drafts pair distinct wallets in order and require a digest at the signing update", async () => {
  const h = harness();
  const sender = await signUp(h, "wallet");
  const presence = await senderPresence(h.tenant(), sender.token);
  const form = new FormData();
  const wallets = ["0x" + "AB".repeat(20), "0x" + "cd".repeat(20)];
  for (const { email, name } of people(2)) {
    form.append("guestName", name);
    form.append("guestEmail", email);
  }
  form.append("guestWallet", wallets[0]!);
  assert.throws(() => guestsFromForm(form), isTenantError("invalid_request"));
  form.append("guestWallet", wallets[1]!);
  const { guests, recordVersion } = guestsFromForm(form);
  const input = { filename: "agreement.pdf", guests, pdf: await samplePdf(), recordVersion, title: "Wallet consent" };
  for (const address of [undefined, "", "0x1234", "0x" + "00".repeat(20), wallets[0]!.toLowerCase()]) {
    assert.throws(() => validateV2Guests([guests[0]!, { ...guests[1]!, signingWalletAddress: address }]), isTenantError("invalid_request"));
  }
  for (const override of [{ recordVersion: 1 as const }, { routing: "parallel" as const }, { signerAssurance: "eideasy-certificate-v1" }]) {
    await assert.rejects(createTenantDraft(h.tenant(), presence, { ...input, ...override }), isTenantError("invalid_request"));
  }
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, input);
  const { rows } = await database.query(
    "select id, email, signing_wallet_address, wallet_consent_sha256 from signers where envelope_id=$1 order by sign_order", [envelopeId],
  );
  assert.deepEqual(rows.map(({ email, signing_wallet_address, wallet_consent_sha256 }) =>
    [email, signing_wallet_address, wallet_consent_sha256]), guests.map((guest, i) => [guest.email, wallets[i]!.toLowerCase(), null]));
  const signer = rows[0]!.id;
  const checkFailure = (error: unknown) => (error as { code?: string }).code === "23514";
  await assert.rejects(database.query("update signers set status='signed' where id=$1", [signer]), checkFailure);
  await assert.rejects(database.query("update signers set signing_wallet_address=null where id=$1", [signer]), checkFailure);
  await assert.rejects(database.query("update signers set wallet_consent_sha256=repeat('a',64) where id=$1", [signer]), checkFailure);
  await assert.rejects(database.query("update signers set status='signed',wallet_consent_sha256=repeat('A',64) where id=$1", [signer]), checkFailure);
  await database.query("update signers set status='signed',wallet_consent_sha256=repeat('a',64) where id=$1", [signer]);
  await assert.rejects(database.query("update signers set wallet_consent_sha256=repeat('b',64) where id=$1", [signer]), checkFailure);
});

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

const executes = (h: Harness) =>
  h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);

type PublishedV2 = Record<string, unknown> & {
  final_sha256: string;
  signer_count: number;
  stages: Array<{
    data_hash: string;
    nonce: number;
    snapshot: TenantV2Snapshot;
    stage: string;
  }>;
};

test("a wallet-required agreement anchors two participant consents and holds the next turn during a Dual outage", async () => {
  const h = harness();
  const sender = await signUp(h, "wallet-consent");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const wallets = [Wallet.createRandom(), Wallet.createRandom()];
  const { envelopeId, parties } = await draftV2(
    h, presence, 2, "ordered", undefined, wallets.map((wallet) => wallet.address),
  );
  const recorded = await recordAgreement(h.tenant(), presence, envelopeId);
  assert.equal(recorded.issued, "confirmed");
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.deepEqual(
    JSON.parse(agreement.manifest.toString()).participant_wallets,
    wallets.map((wallet) => wallet.address.toLowerCase()),
  );
  await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7 });
  const options = { database, emailService, storageService, verifiedMethods: ["email_code" as const] };

  for (const [index, party] of parties.entries()) {
    await assert.rejects(sign(envelopeId, party), /assigned wallet/);
    const token = invitedToken(party);
    const fields = party.fields.map((fieldId) => ({
      fieldId, inputMethod: "typed", type: "signature", value: party.name,
    }));
    const view = await getSigningPayloadForToken(token, { database, tenant: h.tenant(), verifiedMethods: ["email_code"] });
    const { signingViewDocument } = await import("../signed-view.ts");
    const presentedViewSha256 = sha256(Buffer.from(signingViewDocument(agreement.sourceSha256, view)));
    const body = { clientTimezoneOffsetMinutes: 0, fields, presentedViewSha256 };
    await assert.rejects(prepareWalletConsentForToken(token, { ...body, presentedViewSha256: "0".repeat(64) }, options), /document or its signing fields changed/);
    const { typedData } = await prepareWalletConsentForToken(token, body, options);
    assert.equal(typedData.message.viewSha256, "0x" + presentedViewSha256);
    assert.equal(typedData.message.agreementObjectId, agreement.objectId);
    assert.equal(typedData.message.signerPosition, index + 1);
    const { AgreementConsent } = typedData.types;
    const signatureFrom = (wallet: (typeof wallets)[number]) =>
      wallet.signTypedData(typedData.domain, { AgreementConsent }, typedData.message);
    const wrong = await signatureFrom(wallets[1 - index]!);
    await assert.rejects(
      submitSigningForToken(token, { ...body, walletConsentSignature: wrong }, options),
      /wallet signature does not match/,
    );
    const signature = await signatureFrom(wallets[index]!);
    await assert.rejects(
      submitSigningForToken(token, {
        ...body,
        fields: fields.map((field) => ({ ...field, value: "Different answers" })),
        walletConsentSignature: signature,
      }, options),
      /wallet signature does not match/,
    );
    await submitSigningForToken(token, { ...body, walletConsentSignature: signature }, options);
    await assert.rejects(
      submitSigningForToken(token, { ...body, walletConsentSignature: signature }, options),
    );

    if (index === 0) {
      const failingTransport = {
        ...h.tenant().transport,
        fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
          if (init?.method === "POST" && new URL(String(request)).pathname === "/ebus/prepare")
            return new Response(null, { status: 503 });
          return h.standIn.fetch(request, init);
        },
      };
      await assert.rejects(
        advanceTenantAgreement(h.tenant({ transport: failingTransport }), envelopeId),
        isTenantError("dual_unavailable"),
      );
      assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
      assert.equal(invitationsTo(parties[1]!), 0);
    }
    for (let round = 0; round < 2; round++) await advanceTenantAgreement(h.tenant(), envelopeId);
    const stage = latestWrite(await readTenantWrites(database, envelopeId), `signed_${index + 1}` as "signed_1")!;
    assert.equal(stage.settled, "confirmed");
    const evidence = await readSignerEvidence(database, envelopeId, index + 1);
    assert.ok(evidence);
    assert.equal(sha256(evidence.evidence), (stage.snapshot as TenantV2Snapshot).evidence_sha256);
    const recoveredProof = JSON.parse(evidence.evidence.toString()).wallet_consent;
    assert.equal(recoveredProof.signature, signature);
    assert.equal(recoveredProof.scope.walletAddress, wallets[index]!.address.toLowerCase());
    assert.equal(h.standIn.actionLogs.filter((log) => log.id === stage.resultId).length, 1);
  }
  assert.ok((await readTenantAgreement(database, envelopeId))!.completionReleasedAt);
  const file = await getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", { database });
  const completion = latestWrite(await readTenantWrites(database, envelopeId), "completed")!;
  assert.equal(completion.settled, "confirmed");
  assert.equal(
    sha256((await storageService.getObject(file.key)).body),
    (completion.snapshot as TenantV2Snapshot).final_sha256,
  );
  const { createContractSuccessor } = await import("../dual-contracts/successors.ts");
  const successor = await createContractSuccessor(h.tenant(), presence, envelopeId, {
    confirm: true, kind: "amendment", requestId: randomUUID(), effective: "2026-12-01",
    ends: "", terms: "Revised total A$1,850", guests: parties.map(({ name, email }) => ({ name, email })),
    finalSha256: (completion.snapshot as TenantV2Snapshot).final_sha256,
  });
  await recordAgreement(h.tenant(), presence, successor.envelopeId);
  const linked = (await readTenantAgreement(database, successor.envelopeId))!;
  assert.deepEqual(JSON.parse(linked.manifest.toString()).participant_wallets,
    wallets.map(wallet => wallet.address.toLowerCase()));
  await sendAgreement(h.tenant(), presence, successor.envelopeId, { confirm: true, expiresInDays: 7 });
  const first = parties[0]!;
  const token = invitedToken(first);
  const revised = await getSigningPayloadForToken(token, { database, tenant: h.tenant(), verifiedMethods: ["email_code"] });
  assert.equal(revised.walletConsent?.address, wallets[0]!.address.toLowerCase());
  await assert.rejects(sign(successor.envelopeId, { ...first, fields: revised.currentSignerFields.map(field => field.id) }), /assigned wallet/);

});

test("a funded workspace sends one PDF to three email-code guests under owner-update-v2: each signs only in turn, each signature is read back on Dual before the next guest is invited, and the published record is the exact chain", async () => {
  const h = harness();
  const sender = await signUp(h, "variable");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 3);

  // Marked record version 2, one Signature field per guest in the grid.
  const marked = await database.query<{ recordVersion: number }>(
    `select tenant_record_version as "recordVersion" from envelopes where id = $1`,
    [envelopeId],
  );
  const placed = await database.query<{ x: number; y: number }>(
    `select f.x, f.y from fields f join signers s on s.id = f.signer_id
     where f.envelope_id = $1 and f.type = 'signature' order by s.sign_order`,
    [envelopeId],
  );

  assert.equal(Number(marked.rows[0]!.recordVersion), 2);
  assert.deepEqual(
    placed.rows.map((row) => [Number(row.x), Number(row.y)]),
    [0, 1, 2].map((index) => {
      const place = guestSignaturePlacement(index, 3);

      return [place.x, place.y];
    }),
  );

  // Recorded under owner-update-v2, frozen with its three guests.
  const recorded = await recordAgreement(h.tenant(), presence, envelopeId);

  assert.equal(recorded.issued, "confirmed");

  let agreement = (await readTenantAgreement(database, envelopeId))!;
  const template = h.standIn.richTemplates.get(agreement.templateId!)!;
  const object = () => h.standIn.smartObjects.get(agreement.objectId!)!;

  assert.equal(agreement.policy, "owner-update-v2");
  assert.equal(agreement.nativeMode, PRIVATE_FINGERPRINT_NATIVE_MODE);
  assert.equal(agreement.privateFingerprintSalt?.length, 32);
  assert.equal(agreement.signerCount, 3);
  assert.equal(agreement.recordVersion, 2);
  assert.deepEqual([...template.publicCustom], ["fingerprint"]);
  assert.deepEqual(template.actions, [
    { access: { type: "private" }, name: "mint" },
    { name: "update" },
  ]);
  const issued = latestWrite(await readTenantWrites(database, envelopeId), "issued")!;
  assert.deepEqual(
    object().custom,
    nativeSnapshotFor(agreement, issued.snapshot!),
  );

  // The ordered identity and field manifest stays private: only its hash is on Dual.
  const manifest = JSON.parse(agreement.manifest.toString("utf8")) as {
    policy: string;
    signer_count: number;
    signers: Array<{ email: string; order: number; position: number; slot?: string }>;
  };

  assert.equal(object().custom.manifest_sha256, undefined);
  assert.equal((issued.snapshot as TenantV2Snapshot).manifest_sha256, sha256(agreement.manifest));
  assert.equal(manifest.policy, "owner-update-v2");
  assert.equal(manifest.signer_count, 3);
  assert.deepEqual(
    manifest.signers.map((signer) => [signer.position, signer.order, signer.email, signer.slot]),
    parties.map((party, index) => [index + 1, index + 1, party.email, undefined]),
  );

  for (const value of Object.values(object().custom)) {
    assert.ok(
      typeof value === "string" && !value.includes("@") && !/Alder|Birch|Cedar|Fictional/.test(value),
      "no name, address or title on Dual",
    );
  }

  // Sent: only the first guest has a turn and an invitation.
  const sent = await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  assert.equal(sent.delivery, "sent");
  assert.equal(sent.notifiedGuest, "Ada Alder");
  assert.deepEqual(await statuses(envelopeId), ["notified", "pending", "pending"]);
  assert.deepEqual(parties.map(invitationsTo), [1, 0, 0]);

  const first = (await readTenantInvitations(database, envelopeId))[0]!;
  const tokens = await database.query<{ hash: string | null }>(
    `select signing_token_hash as hash from signers where envelope_id = $1 order by sign_order`,
    [envelopeId],
  );

  assert.deepEqual(
    [first.position, first.state, first.predecessorStep],
    [1, "sent", "issued"],
  );
  // No plaintext link anywhere: the guest's link hash, and nobody else's.
  assert.deepEqual(
    tokens.rows.map((row) => row.hash),
    [first.tokenSha256, null, null],
  );
  assert.equal(sha256(invitedToken(parties[0]!)), first.tokenSha256);

  for (const [index, party] of parties.entries()) {
    const position = index + 1;

    await sign(envelopeId, party);

    // Held: no one else has a turn until Dual shows this signature.
    assert.deepEqual(
      await statuses(envelopeId),
      parties.map((_, at) => (at < position ? "signed" : "pending")),
    );

    if (position === parties.length) {
      // Sealed, but nothing is handed out before the completion is on Dual.
      await assert.rejects(
        getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", {
          database,
        }),
        /released once its completion is confirmed on Dual/,
      );
    }

    for (let round = 0; round < 2; round += 1) {
      await advanceTenantAgreement(h.tenant(), envelopeId);
    }

    const writes = await readTenantWrites(database, envelopeId);
    const stage = latestWrite(writes, `signed_${String(position)}` as "signed_1")!;

    assert.equal(stage.settled, "confirmed");

    if (position < parties.length) {
      const next = (await readTenantInvitations(database, envelopeId)).find(
        (invitation) => invitation.position === position + 1,
      )!;

      assert.deepEqual(
        object().custom,
        nativeSnapshotFor(agreement, stage.snapshot!),
      );
      assert.equal(next.state, "sent");
      assert.equal(next.predecessorStep, `signed_${String(position)}`);
      assert.equal(next.predecessorActionId, stage.resultId);
      assert.ok(next.activatedAt >= stage.confirmedAt!, "the turn starts after the read-back");
      assert.equal((await statuses(envelopeId))[position], "notified");
      assert.equal(invitationsTo(parties[position]!), 1);
    }
  }

  agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.completionReleasedAt);
  assert.ok(agreement.completionEmailsSentAt);
  assert.equal(agreement.authoritySealed, null, "the key is cleared at the end");

  // Each stage sent once, and the object's whole history exactly those.
  const writes = await readTenantWrites(database, envelopeId);
  const stages = tenantV2Stages(3);

  for (const stage of stages) {
    const attempts = writes.filter((write) => write.step === stage);

    assert.equal(attempts.length, 1, `${stage} was sent once`);
    assert.equal(attempts[0]!.settled, "confirmed");
  }

  assert.deepEqual(
    object().history.map((change) => [change.action_name, change.action_id]),
    stages.map((stage, index) => [
      index === 0 ? "mint" : "update",
      latestWrite(writes, stage)!.resultId,
    ]),
  );

  // Each guest's evidence: frozen once, private, linked to the one before.
  const evidence = await Promise.all(
    [1, 2, 3].map(async (position) =>
      (await readSignerEvidence(database, envelopeId, position))!,
    ),
  );

  evidence.forEach((row, index) => {
    const document = JSON.parse(row.evidence.toString("utf8")) as {
      position: number;
      predecessor_evidence_sha256: string;
      signer: { email: string };
      stage: string;
      turn: { predecessor_step: string };
    };

    assert.equal(row.stage, `signed_${String(index + 1)}`);
    assert.equal(row.evidenceSha256, sha256(row.evidence));
    assert.equal(document.position, index + 1);
    assert.equal(document.stage, `signed_${String(index + 1)}`);
    assert.equal(document.signer.email, parties[index]!.email);
    assert.equal(
      document.predecessor_evidence_sha256,
      index === 0 ? "" : evidence[index - 1]!.evidenceSha256,
    );
    assert.equal(document.turn.predecessor_step, index === 0 ? "issued" : `signed_${String(index)}`);
  });

  // The finished files, the completion emails, and the public record.
  const signed = await getWorkspaceEnvelopeDownload(
    presence.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const finalSha256 = sha256((await storageService.getObject(signed.key)).body);

  for (const person of [...parties.map((party) => party.email), sender.email]) {
    assert.ok(
      outbox.some(
        (message) => message.to === person && message.template === "completion_notification",
      ),
      `${person} was told`,
    );
  }

  const recordText = await tenantRecordDocument(database, agreement.businessRef);
  const registry = await tenantRegistry(database);
  assert.equal(recordText, null, "a private agreement has no public record by reference");
  assert.ok(!registry.includes(agreement.businessRef), "a private agreement is not in the public registry");

  const record = JSON.parse(agreement.registration!).record as PublishedV2;

  for (const key of [
    "record_schema",
    "network",
    "dual_origin",
    "snapshot_schema",
    "policy",
    "signer_count",
    "business_ref",
    "organization_id",
    "owner",
    "template_id",
    "template_sha256",
    "object_id",
    "final_sha256",
    "stages",
    "seal",
    "completed_on",
    "provenance",
  ]) {
    assert.ok(Object.hasOwn(record, key), key);
  }

  assert.equal(record.record_schema, "signudoc-private-agreement-receipt-v1");
  assert.equal(record.snapshot_schema, "signudoc-tenant-agreement-v2");
  assert.equal(record.policy, "owner-update-v2");
  assert.equal(record.signer_count, 3);
  assert.equal(record.final_sha256, finalSha256);
  assert.equal(record.business_ref, agreement.businessRef);
  assert.equal(record.organization_id, sender.organizationId);
  assert.deepEqual(record.stages.map((entry) => entry.stage), stages);

  record.stages.forEach((entry, index) => {
    assert.deepEqual(
      tenantV2SnapshotProblems(entry.snapshot, entry.stage, {
        businessRef: agreement.businessRef,
        organizationId: sender.organizationId,
        signerCount: 3,
      }),
      [],
    );
    assert.equal(entry.data_hash, tenantDataHash(nativeSnapshotFor(agreement, entry.snapshot)));

    if (index > 0) {
      const before = record.stages[index - 1]!;

      assert.ok(v2CarriesForward(before.snapshot, entry.snapshot), entry.stage);
      assert.ok(entry.nonce > before.nonce, "action numbers rise");
    }
  });

  const completed = record.stages[4]!.snapshot;

  assert.equal(record.stages[1]!.snapshot.evidence_sha256, evidence[0]!.evidenceSha256);
  assert.equal(completed.evidence_sha256, evidence[2]!.evidenceSha256);
  assert.equal(completed.previous_evidence_sha256, evidence[1]!.evidenceSha256);
  assert.equal(completed.final_sha256, finalSha256);
  assert.deepEqual(object().custom, nativeSnapshotFor(agreement, completed));

  // The sender's page: positions in signing order, every stage confirmed.
  const view = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );

  assert.deepEqual(
    view.guests.map((guest) => [guest.position, guest.status, guest.invitation?.state, guest.slot]),
    [
      [1, "signed", "sent", undefined],
      [2, "signed", "sent", undefined],
      [3, "signed", "sent", undefined],
    ],
  );
  assert.equal(view.envelope.recordVersion, 2);
  assert.equal(view.record?.recordVersion, 2);
  assert.equal(view.record?.signerCount, 3);
  assert.equal(view.record?.policy, "owner-update-v2");
  assert.deepEqual(
    view.record?.stages.map((stage) => [stage.stage, stage.state]),
    stages.map((stage) => [stage, "confirmed"]),
  );
  assert.equal(view.record?.stages[2]?.label, "The signature of guest 2 of 3");
  assert.equal(view.next.step, "done");
  assert.equal(
    view.record?.verifyPath,
    `/verify/tenant?ref=${encodeURIComponent(agreement.businessRef)}`,
  );

  // Checked again: nothing is sent twice, and the cleared key is revoked.
  const executed = executes(h);

  await checkAgreement(h.tenant(), presence, envelopeId);
  assert.equal(executes(h), executed);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1]);
  assert.equal(h.standIn.liveApiKeys().length, 0);

  // A run that looked while the completion was being read back left a note
  // that no longer holds; a completion email problem is still shown.
  const shown = async (problem: string) => {
    await noteTenantReleaseProblem(database, envelopeId, problem, Date.now());

    const noted = await tenantAgreementView(
      database,
      presence.workspace.id,
      envelopeId,
      Date.now(),
    );

    return noted.record?.releaseProblem;
  };
  const emails =
    "some completion emails did not go out and are not sent again automatically: provider down";

  assert.equal(
    await shown(
      'completed not sent: custom is not the stage before: "stage" differs',
    ),
    null,
  );
  assert.equal(await shown(emails), emails);
});

test("one guest, and two named one by one, are record version 2 agreements too; the two-guest form keeps record version 1", async () => {
  const h = harness();
  const sender = await signUp(h, "counts");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);

  // One guest: issued, signed_1, completed.
  const solo = await draftV2(h, presence, 1);

  await recordAgreement(h.tenant(), presence, solo.envelopeId);
  await sendAgreement(h.tenant(), presence, solo.envelopeId, { confirm: true, expiresInDays: 7 });
  await sign(solo.envelopeId, solo.parties[0]!);

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), solo.envelopeId);
  }

  const soloAgreement = (await readTenantAgreement(database, solo.envelopeId))!;
  const soloRecord = JSON.parse(soloAgreement.registration!).record as PublishedV2;

  assert.ok(soloAgreement.completionReleasedAt);
  assert.equal(soloRecord.signer_count, 1);
  assert.deepEqual(
    soloRecord.stages.map((entry) => entry.stage),
    ["issued", "signed_1", "completed"],
  );
  assert.equal(soloRecord.stages[2]!.snapshot.previous_evidence_sha256, "");

  // Two named one by one: owner-update-v2, with its own stages.
  const pair = await draftV2(h, presence, 2);

  await recordAgreement(h.tenant(), presence, pair.envelopeId);

  const pairAgreement = (await readTenantAgreement(database, pair.envelopeId))!;

  assert.equal(pairAgreement.policy, "owner-update-v2");
  assert.equal(pairAgreement.signerCount, 2);

  // The two-guest form (and every draft made before): record version 1,
  // owner-update-v1, exactly as before.
  const { envelopeId: classic } = await createTenantDraft(h.tenant(), presence, {
    filename: "agreement.pdf",
    guests: people(2),
    pdf: await samplePdf(),
    // This is the explicit backwards-compatibility fixture.  Unspecified
    // drafts, including older form inputs, now receive private v2 records.
    recordVersion: 1,
    title: "Fictional supply agreement",
  });

  await recordAgreement(h.tenant(), presence, classic);

  const classicAgreement = (await readTenantAgreement(database, classic))!;
  const classicTemplate = h.standIn.richTemplates.get(classicAgreement.templateId!)!;

  assert.equal(classicAgreement.policy, "owner-update-v1");
  assert.equal(classicAgreement.nativeMode, "legacy");
  assert.equal(classicAgreement.privateFingerprintSalt, null);
  assert.equal(classicAgreement.signerCount, null);
  assert.equal(classicAgreement.recordVersion, 1);
  assert.ok(classicTemplate.publicCustom.includes("first_sha256"));
  assert.ok(!classicTemplate.publicCustom.includes("signer_count"));

  const view = await tenantAgreementView(database, presence.workspace.id, classic, Date.now());

  assert.deepEqual(
    view.guests.map((guest) => [guest.position, guest.slot]),
    [
      [1, "first"],
      [2, "second"],
    ],
  );
  assert.deepEqual(
    view.record?.stages.map((stage) => stage.stage),
    ["issued", "first_signed", "second_signed", "completed"],
  );

  // Bounded: none, eleven or the same address twice is no draft at all.
  const count = async () =>
    Number(
      (
        await database.query<{ total: number }>(
          `select count(*)::int as total from envelopes where workspace_id = $1`,
          [presence.workspace.id],
        )
      ).rows[0]!.total,
    );
  const total = await count();
  const [ada] = people(1);

  for (const guests of [
    [],
    [...people(10), { email: "kim+x@example.test", name: "Kim Kauri" }],
    [ada!, { ...ada!, email: ada!.email.toUpperCase(), name: "Ada Again" }],
  ]) {
    await assert.rejects(
      createTenantDraft(h.tenant(), presence, {
        filename: "agreement.pdf",
        guests,
        pdf: await samplePdf(),
        recordVersion: 2,
        title: "Fictional supply agreement",
      }),
      isTenantError("invalid_request"),
    );
  }

  assert.equal(await count(), total);
});

test("each guest's turn is given once: runs at once invite them once; an invitation whose answer is lost is never sent again, unlocks no one, and its link still signs", async () => {
  const h = harness();
  const { envelopeId, parties, presence } = await sentV2(h, "release", 3);

  await sign(envelopeId, parties[0]!);

  // Dual has not settled the first signature: no one is given a turn.
  h.standIn.pendingReads = 50;
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending", "pending"]);
  assert.equal((await readTenantInvitations(database, envelopeId)).length, 1);

  for (const log of h.standIn.actionLogs) {
    log.pendingReadsLeft = 0;
  }

  h.standIn.pendingReads = 0;

  // Two runs at once, and the mail provider's answer for the second guest's
  // invitation is lost: one turn, one invitation, posted once.
  const lossy = () => h.tenant({ email: () => answerLost });

  await Promise.all([
    advanceTenantAgreement(lossy(), envelopeId),
    advanceTenantAgreement(lossy(), envelopeId),
  ]);

  let invitations = await readTenantInvitations(database, envelopeId);

  assert.deepEqual(await statuses(envelopeId), ["signed", "notified", "pending"]);
  assert.deepEqual(
    invitations.map((invitation) => [invitation.position, invitation.state, invitation.attempts]),
    [
      [1, "sent", 1],
      [2, "unknown", 1],
    ],
  );
  assert.equal(invitationsTo(parties[1]!), 1);
  assert.match(invitations[1]!.lastProblem ?? "", /may or may not have been delivered/);

  // The worker, the page and the owner look again: never sent again, and no
  // one else is given a turn.
  for (let round = 0; round < 3; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  await checkAgreement(h.tenant(), presence, envelopeId);
  invitations = await readTenantInvitations(database, envelopeId);
  assert.equal(invitationsTo(parties[1]!), 1);
  assert.equal(invitations[1]!.state, "unknown");
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified", "pending"]);

  // The page says so, and keeps waiting for the guest.
  const view = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );

  assert.equal(view.next.step, "wait_signed_2");
  assert.match(view.next.detail, /did not confirm their invitation/);
  assert.equal(view.guests[1]!.invitation?.state, "unknown");
  assert.match(view.record?.releaseProblem ?? "", /may not have been delivered/);

  // The guest did get it: its link is the one derived again, and signs.
  const token = deriveInvitationToken(h.tenant().key, {
    envelopeId,
    nonce: invitations[1]!.tokenNonce,
    position: 2,
    signerId: invitations[1]!.signerId,
  });

  assert.equal(invitedToken(parties[1]!), token);
  await sign(envelopeId, parties[1]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "signed", "notified"]);
  assert.equal(invitationsTo(parties[2]!), 1);
  assert.equal(
    (await readTenantInvitations(database, envelopeId))[2]!.state,
    "sent",
  );
});

test("the first guest's invitation: Send cannot go twice, a send whose answer is lost stays sent and is shown, and one that never reached the provider is tried again", async () => {
  const h = harness();
  const sender = await signUp(h, "first-invite");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);

  // The provider's answer is lost: the agreement stays out (the guest may
  // have the link), and nothing is sent again.
  const lost = await draftV2(h, presence, 2);

  await recordAgreement(h.tenant(), presence, lost.envelopeId);

  const unknown = await sendAgreement(
    h.tenant({ email: () => answerLost }),
    presence,
    lost.envelopeId,
    { confirm: true, expiresInDays: 7 },
  );

  assert.equal(unknown.delivery, "unknown");
  assert.deepEqual(await statuses(lost.envelopeId), ["notified", "pending"]);
  await assert.rejects(
    sendAgreement(h.tenant(), presence, lost.envelopeId, { confirm: true }),
    isTenantError("conflict"),
  );

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), lost.envelopeId);
  }

  assert.equal(invitationsTo(lost.parties[0]!), 1);

  const lostView = await tenantAgreementView(
    database,
    presence.workspace.id,
    lost.envelopeId,
    Date.now(),
  );

  assert.equal(lostView.next.step, "wait_signed_1");
  assert.equal(lostView.guests[0]!.invitation?.state, "unknown");

  // Nothing reached the provider: known not sent, and tried again (with the
  // same link) once mail works.
  const failed = await draftV2(h, presence, 2);

  await recordAgreement(h.tenant(), presence, failed.envelopeId);

  const notSent = await sendAgreement(
    h.tenant({
      email: () => {
        throw new Error("Email is not set up.");
      },
    }),
    presence,
    failed.envelopeId,
    { confirm: true, expiresInDays: 7 },
  );

  assert.equal(notSent.delivery, "failed");
  assert.equal(invitationsTo(failed.parties[0]!), 0);
  assert.deepEqual(
    (await readTenantInvitations(database, failed.envelopeId)).map((row) => [row.state, row.attempts]),
    [["failed", 1]],
  );

  await advanceTenantAgreement(h.tenant(), failed.envelopeId);
  assert.deepEqual(
    (await readTenantInvitations(database, failed.envelopeId)).map((row) => [row.state, row.attempts]),
    [["sent", 2]],
  );
  assert.equal(invitationsTo(failed.parties[0]!), 1);
  assert.ok((await readTenantAgreement(database, failed.envelopeId))!.sentAt);

  await sign(failed.envelopeId, failed.parties[0]!);
  await advanceTenantAgreement(h.tenant(), failed.envelopeId);
  assert.deepEqual(await statuses(failed.envelopeId), ["signed", "notified"]);
});

test("an invitation held while preparing email stays unsent if the agreement expires", async () => {
  const h = harness();
  const sender = await signUp(h, "invitation-preparation-deadline");

  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2);

  await recordAgreement(h.tenant(), presence, envelopeId);

  const result = await sendAgreement(
    h.tenant({
      email: () => {
        h.advance(8 * 24 * 60 * 60 * 1000);
        return emailService;
      },
    }),
    presence,
    envelopeId,
    { confirm: true, expiresInDays: 7 },
  );

  assert.equal(result.delivery, "ended");
  assert.equal(invitationsTo(parties[0]!), 0);
  assert.equal(invitationsTo(parties[1]!), 0);
  const [invitation] = await readTenantInvitations(database, envelopeId);
  assert.notEqual(invitation?.state, "unknown");
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(invitationsTo(parties[0]!), 0);
});

test("no guest is given a turn once the deadline has passed, and a signature is refused under the signing lock if it passes mid-submission, the last guest's too", async () => {
  const h = harness();
  const { envelopeId, parties } = await sentV2(h, "deadline", 3);

  await sign(envelopeId, parties[0]!);

  // The deadline passes before the worker runs: nothing is written, no one
  // is given a turn, and the key is cleared.
  const executed = executes(h);

  await database.query(`update envelopes set expires_at = $2 where id = $1`, [
    envelopeId,
    Math.floor(Date.now() / 1000) - 60,
  ]);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(executes(h), executed);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending", "pending"]);
  assert.equal((await readTenantInvitations(database, envelopeId)).length, 1);
  assert.equal((await readTenantAgreement(database, envelopeId))!.authoritySealed, null);

  // The deadline passes after a guest's link was accepted, before their
  // signature is stored: refused under the envelope's lock.
  const middle = await sentV2(h, "deadline-middle", 2);
  const passesDuring = (isTheLock: (text: string) => boolean, id: string) =>
    afterStatement(database, isTheLock, async (ranOn) => {
      await ranOn.query(`update envelopes set expires_at = $2 where id = $1`, [
        id,
        Math.floor(Date.now() / 1000) - 1,
      ]);
    });

  await assert.rejects(
    sign(middle.envelopeId, middle.parties[0]!, {
      submitWith: passesDuring(
        (text) => /\bUPDATE envelopes\s+SET updated_at =/.test(text) &&
          text.includes("RETURNING expires_at"),
        middle.envelopeId,
      ),
    }),
    /no longer active/,
  );
  assert.deepEqual(await statuses(middle.envelopeId), ["notified", "pending"]);

  // The last (here the only) guest: the same, before anything is sealed.
  const last = await sentV2(h, "deadline-last", 1);

  await assert.rejects(
    sign(last.envelopeId, last.parties[0]!, {
      submitWith: passesDuring(
        (text) => text.includes("WHERE id = $1 AND status = 'sent'") &&
          text.includes("FOR NO KEY UPDATE"),
        last.envelopeId,
      ),
    }),
    /no longer active/,
  );
  assert.deepEqual(await statuses(last.envelopeId), ["notified"]);

  const status = await database.query<{ status: string }>(
    `select status from envelopes where id = $1`,
    [last.envelopeId],
  );

  assert.equal(status.rows[0]!.status, "sent");

  // Inside the deadline, the same guest's submission is taken.
  await sign(last.envelopeId, last.parties[0]!, { checked: true });
  assert.deepEqual(await statuses(last.envelopeId), ["signed"]);
});

test("an agreement whose policy, number of guests or draft record version this version cannot account for is left exactly as it is: no key made, cleared or revoked, nothing written, released or published", async () => {
  const h = harness();
  const { envelopeId, parties, presence } = await sentV2(h, "guards", 3);

  await sign(envelopeId, parties[0]!);

  const original = (await readTenantAgreement(database, envelopeId))!;
  const keysMade = () => h.standIn.count("sandbox", "POST", /^\/api-keys$/);
  const keysDeleted = () => h.standIn.count("sandbox", "DELETE", /^\/api-keys\//);
  const restore = async () => {
    await database.query(
      `update dual_tenant_agreements
       set policy = 'owner-update-v2', signer_count = 3,
           authority_expires_at = $2
       where envelope_id = $1`,
      [envelopeId, original.authorityExpiresAt],
    );
    await database.query(
      `update envelopes set tenant_record_version = 2, expires_at = $2 where id = $1`,
      [envelopeId, Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60],
    );
  };

  for (const tamper of [
    `update dual_tenant_agreements set policy = 'owner-update-v9' where envelope_id = $1`,
    `update dual_tenant_agreements set signer_count = null where envelope_id = $1`,
    `update dual_tenant_agreements set signer_count = 11 where envelope_id = $1`,
    `update dual_tenant_agreements set policy = 'owner-update-v1' where envelope_id = $1`,
    `update envelopes set tenant_record_version = 1 where id = $1`,
    `update envelopes set tenant_record_version = 3 where id = $1`,
  ]) {
    // The constraint keeps 11 out of the table; the app refuses the rest.
    const applied = await database
      .query(tamper, [envelopeId])
      .then(() => true)
      .catch(() => false);

    if (!applied) {
      continue;
    }

    // The deadline passed and the key no longer usable: still nothing is
    // cleared, renewed or retired for it.
    await database.query(
      `update dual_tenant_agreements set authority_expires_at = 1 where envelope_id = $1`,
      [envelopeId],
    );

    const counts = [executes(h), keysMade(), keysDeleted()];

    await assert.rejects(
      checkAgreement(h.tenant(), presence, envelopeId, { submitHeld: true }),
      isTenantError("mismatch"),
      tamper,
    );
    await database.query(`update envelopes set expires_at = 1 where id = $1`, [envelopeId]);
    await assert.rejects(
      advanceTenantAgreement(h.tenant(), envelopeId),
      isTenantError("mismatch"),
      tamper,
    );
    await assert.rejects(
      buildTenantRegistration(h.tenant(), envelopeId),
      isTenantError("mismatch"),
      tamper,
    );
    assert.deepEqual([executes(h), keysMade(), keysDeleted()], counts, tamper);

    const kept = (await readTenantAgreement(database, envelopeId))!;

    assert.ok(kept.authoritySealed?.equals(original.authoritySealed!), tamper);
    assert.equal(kept.authorityDestroyedAt, null, tamper);
    assert.deepEqual(await statuses(envelopeId), ["signed", "pending", "pending"], tamper);
    await restore();
  }

  // Once it is again exactly as recorded, it goes on.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified", "pending"]);

  // A recorded draft of a policy this version does not know is neither
  // deleted nor has its key touched; a draft of an unknown record version is
  // never recorded.
  const draft = await draftV2(h, presence, 2);

  await recordAgreement(h.tenant(), presence, draft.envelopeId);
  await database.query(
    `update dual_tenant_agreements set policy = 'owner-update-v9' where envelope_id = $1`,
    [draft.envelopeId],
  );
  await assert.rejects(
    removeAgreement(h.tenant(), presence, draft.envelopeId),
    isTenantError("mismatch"),
  );
  await assert.rejects(
    sendAgreement(h.tenant(), presence, draft.envelopeId, { confirm: true }),
    isTenantError("mismatch"),
  );

  const unknownDraft = await draftV2(h, presence, 2);
  const templatesMade = h.standIn.count("sandbox", "POST", /^\/templates$/);

  await database.query(`update envelopes set tenant_record_version = 3 where id = $1`, [
    unknownDraft.envelopeId,
  ]);
  await assert.rejects(
    recordAgreement(h.tenant(), presence, unknownDraft.envelopeId),
    isTenantError("mismatch"),
  );
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), templatesMade);

  for (const id of [draft.envelopeId, unknownDraft.envelopeId]) {
    const left = await database.query(`select 1 from envelopes where id = $1`, [id]);

    assert.equal(left.rowCount, 1);
  }

  // Another workspace sees and moves none of it.
  const stranger = await signUp(h, "stranger");
  const strangerPresence = await senderPresence(h.tenant(), stranger.token);

  await assert.rejects(
    tenantAgreementView(database, strangerPresence.workspace.id, envelopeId, Date.now()),
    isTenantError("not_found"),
  );
  await assert.rejects(
    checkAgreement(h.tenant(), strangerPresence, envelopeId),
    isTenantError("not_found"),
  );
});

test("parallel: every guest's invitation goes on its own; one that never reached the mail provider is sent again even once Dual has moved past the issued record, one whose answer was lost is never sent again and its link still signs, and no turn rests on anything but the issued record", async () => {
  const h = harness();
  const sender = await signUp(h, "parallel-delivery");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 3, "parallel");
  const object = async () =>
    h.standIn.smartObjects.get(
      (await readTenantAgreement(database, envelopeId))!.objectId!,
    )!;
  const states = async () =>
    (await readTenantInvitations(database, envelopeId)).map((invitation) => [
      invitation.position,
      invitation.state,
      invitation.attempts,
    ]);
  const mailDown = () =>
    h.tenant({
      email: () => {
        throw new Error("Email is not set up.");
      },
    });

  await recordAgreement(h.tenant(), presence, envelopeId);

  // Send: the first invitation goes out, the second never reaches the mail
  // provider, and the provider's answer for the third is lost. Every guest
  // has their turn all the same.
  let made = 0;
  const sent = await sendAgreement(
    h.tenant({
      email: () => {
        made += 1;

        if (made === 2) {
          throw new Error("Email is not set up.");
        }

        return made === 3 ? answerLost : emailService;
      },
    }),
    presence,
    envelopeId,
    { confirm: true, expiresInDays: 7 },
  );

  assert.equal(sent.routing, "parallel");
  assert.deepEqual(
    sent.deliveries?.map((delivery) => delivery.outcome),
    ["sent", "failed", "unknown"],
  );
  assert.deepEqual(await statuses(envelopeId), ["notified", "notified", "notified"]);
  assert.deepEqual(parties.map(invitationsTo), [1, 0, 1]);
  assert.deepEqual(await states(), [
    [1, "sent", 1],
    [2, "failed", 1],
    [3, "unknown", 1],
  ]);

  // The page says so for each guest, and that any of them may sign now.
  const view = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );

  assert.deepEqual(
    view.guests.map((guest) => [guest.position, guest.status, guest.invitation?.state]),
    [
      [1, "notified", "sent"],
      [2, "notified", "failed"],
      [3, "notified", "unknown"],
    ],
  );
  assert.equal(view.next.step, "wait_signed_1");
  assert.match(view.next.detail, /Guest 2's invitation has not gone out yet/);
  assert.match(view.next.detail, /did not confirm guest 3's invitation/);

  // The first guest signs and Dual records it while mail is still down: the
  // second invitation fails again on each run, the third is not sent again.
  await sign(envelopeId, parties[0]!);

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(mailDown(), envelopeId);
  }

  assert.equal(
    latestWrite(await readTenantWrites(database, envelopeId), "signed_1")?.settled,
    "confirmed",
  );
  assert.deepEqual((await object()).custom, await nativeCustomAt(envelopeId, "signed_1"));
  assert.deepEqual(await states(), [
    [1, "sent", 1],
    [2, "failed", 3],
    [3, "unknown", 1],
  ]);

  // Mail works again, but Dual no longer shows signed_1 exactly: nothing is
  // sent on the journal's word, and the page is told why.
  const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;

  const signedNative = await nativeCustomAt(envelopeId, "signed_1");
  h.standIn.tamperObject(objectId, { fingerprint: "0x" + "0".repeat(64) });
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await states(), [
    [1, "sent", 1],
    [2, "failed", 3],
    [3, "unknown", 1],
  ]);
  assert.deepEqual(parties.map(invitationsTo), [1, 0, 1]);
  assert.match(
    (await readTenantAgreement(database, envelopeId))!.releaseProblem ?? "",
    /^invitations not sent: .*signed_1/,
  );
  h.standIn.tamperObject(objectId, signedNative);

  // Shown exactly again: the second invitation goes out once, on its turn of
  // the issued record, though Dual shows signed_1 now. The third, still not.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.doesNotMatch(
    (await readTenantAgreement(database, envelopeId))!.releaseProblem ?? "",
    /invitations not sent/,
  );
  assert.deepEqual(await states(), [
    [1, "sent", 1],
    [2, "sent", 4],
    [3, "unknown", 1],
  ]);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1]);
  assert.deepEqual((await object()).custom, await nativeCustomAt(envelopeId, "signed_1"));

  // A turn that no longer rests on the issued record confirmed on Dual is
  // refused under the signing lock; restored, the lost invitation's link
  // signs.
  const third = (await readTenantInvitations(database, envelopeId))[2]!;

  await database.query(
    `update dual_tenant_invitations set predecessor_action_id = 'another-action'
     where envelope_id = $1 and position = 3`,
    [envelopeId],
  );
  await assert.rejects(sign(envelopeId, parties[2]!), /no longer active/);
  await database.query(
    `update dual_tenant_invitations set predecessor_action_id = $2
     where envelope_id = $1 and position = 3`,
    [envelopeId, third.predecessorActionId],
  );
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified", "notified"]);

  await sign(envelopeId, parties[2]!, { checked: true });
  await sign(envelopeId, parties[1]!);
  assert.deepEqual(await statuses(envelopeId), ["signed", "signed", "signed"]);

  for (let round = 0; round < 5; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  // Completed on Dual, each stage once; no invitation made or sent twice.
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const writes = await readTenantWrites(database, envelopeId);

  assert.ok(agreement.completionReleasedAt);

  for (const stage of tenantV2Stages(3)) {
    assert.equal(
      writes.filter((write) => write.step === stage).length,
      1,
      `${stage} was sent once`,
    );
  }

  assert.equal((await readTenantInvitations(database, envelopeId)).length, 3);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1]);
});

test("parallel: an invitation whose run stopped mid-send is unknown before anything is counted as due and is never sent again, and Dual is not read while nothing is due", async () => {
  const h = harness();
  const sender = await signUp(h, "parallel-lease");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2, "parallel");

  await recordAgreement(h.tenant(), presence, envelopeId);

  let made = 0;
  const sent = await sendAgreement(
    h.tenant({
      email: () => {
        made += 1;

        if (made === 2) {
          throw new Error("Email is not set up.");
        }

        return emailService;
      },
    }),
    presence,
    envelopeId,
    { confirm: true, expiresInDays: 7 },
  );

  assert.deepEqual(sent.deliveries?.map((delivery) => delivery.outcome), ["sent", "failed"]);

  // A run leased the second invitation, and stopped before it recorded what
  // the mail provider answered.
  await database.query(
    `update dual_tenant_invitations
     set state = 'leased', attempts = attempts + 1, leased_at = $2, updated_at = $2
     where envelope_id = $1 and position = 2`,
    [envelopeId, h.tenant().now()],
  );
  h.advance(INVITATION_LEASE_STALE_MS + 1000);

  const dualCalls = h.standIn.requests.length;

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  assert.deepEqual(
    (await readTenantInvitations(database, envelopeId)).map((invitation) => [
      invitation.position,
      invitation.state,
      invitation.attempts,
    ]),
    [
      [1, "sent", 1],
      [2, "unknown", 2],
    ],
  );
  assert.deepEqual(parties.map(invitationsTo), [1, 0]);
  assert.equal(h.standIn.requests.length, dualCalls);
});

test("guest continuation reconciles a delayed signature receipt and releases the seal without an owner", async () => {
  const h = harness();
  const sender = await signUp(h, "guest-continuation");
  await fund(h, sender);
  const c = h.tenant();
  const presence = await senderPresence(c, sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2, "parallel");
  await recordAgreement(c, presence, envelopeId);
  await sendAgreement(c, presence, envelopeId, { confirm: true, expiresInDays: 7 });
  await sign(envelopeId, parties[1]!);
  const executeCount = () => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const issuedCount = executeCount();
  const deadline = c.now() + TENANT_WORK_BUDGET_MS;
  await kickTenantAgreement(h.tenant({ sleep: async () => assert.fail("still waiting for guest one") }), envelopeId, deadline);
  assert.equal(executeCount(), issuedCount);
  await sign(envelopeId, parties[0]!);
  await kickTenantAgreement(c, envelopeId, c.now());
  assert.deepEqual(await runTenantWorker(c, 5, c.now()), [], "an exhausted cron leaves all rows for its next batch");
  assert.equal(executeCount(), issuedCount, "an exhausted callback leaves the next attempt to the worker");

  // Dual accepts the action, but the response is lost and public reads are
  // unavailable until the callback has returned from its first pass.
  let lagging = false;
  let interrupted = false;
  const transport = {
    ...c.transport,
    fetch: async (request: RequestInfo | URL, init?: RequestInit) => {
      if (lagging && String(request).includes("/public/")) return new Response(null, { status: 503 });
      const response = await h.standIn.fetch(request, init);
      if (!interrupted && init?.method === "POST" && String(request).includes("/ebus/execute")) {
        interrupted = lagging = true;
        throw new Error("Dual response lost after acceptance");
      }
      return response;
    },
  };
  let reconciliations = 0;
  const guest = h.tenant({ transport, settleDelaysMs: [], sleep: async () => {
    reconciliations++;
    const writes = await readTenantWrites(database, envelopeId);
    assert.equal(latestWrite(writes, "signed_1")?.dispatch, "uncertain");
    assert.equal(latestWrite(writes, "signed_1")?.settled, null);
    assert.equal(latestWrite(writes, "signed_2"), null);
    assert.equal(executeCount(), issuedCount + 1);
    // A scheduled pass sees the same open intent and leaves it in place.
    await advanceTenantAgreement(h.tenant({ transport, settleDelaysMs: [] }), envelopeId);
    assert.equal(executeCount(), issuedCount + 1);
    lagging = false;
  } });
  await kickTenantAgreement(guest, envelopeId, deadline);
  assert.equal(reconciliations, 1);
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.completionReleasedAt);
  assert.ok(agreement.registration);
  const writes = await readTenantWrites(database, envelopeId);
  for (const stage of tenantV2Stages(2)) {
    const attempts = writes.filter(write => write.step === stage);
    assert.equal(attempts.length, 1, stage);
    assert.equal(attempts[0]!.settled, "confirmed", stage);
  }
  await kickTenantAgreement(c, envelopeId, deadline);
  assert.equal(executeCount(), issuedCount + 3);
  assert.deepEqual(parties.map(invitationsTo), [1, 1]);
  assert.deepEqual(parties.map(party => outbox.filter(message =>
    message.to === party.email && message.template === "completion_notification"
  ).length), [1, 1]);
});

test("mixed: groups [1,1,2] commit their plan natively; role 2 signs first, role 3 waits for both native readbacks", async () => {
  const h = harness();
  const sender = await signUp(h, "mixed-groups");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const source = await draftV2(h, presence, 3);
  const template = await saveTenantTemplate(h.tenant(), presence, source.envelopeId, {
    name: "Two reviewers then approver", routing: "mixed", groups: [1, 1, 2],
    roleNames: ["Reviewer A", "Reviewer B", "Approver"],
  });
  assert.equal((await listTenantTemplates(database, presence.workspace.id)).find((t) => t.id === template.id)!.routing, "mixed:1,1,2");
  const { envelopeId } = await createTenantDraftFromTemplate(h.tenant(), presence, template.id, {
    title: "Mixed group agreement", guests: source.parties,
  });
  const fields = await database.query<{ email: string; id: string }>(
    `select s.email, f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`, [envelopeId]);
  const parties = source.parties.map((party) => ({ ...party, fields: fields.rows.filter((f) => f.email === party.email).map((f) => f.id) }));
  assert.equal((await database.query(`select tenant_routing from envelopes where id = $1`, [source.envelopeId])).rows[0].tenant_routing, "ordered");
  await recordAgreement(h.tenant(), presence, envelopeId);
  const initial = (await readTenantAgreement(database, envelopeId))!;
  const object = h.standIn.smartObjects.get(initial.objectId!)!;
  assert.deepEqual(object.custom, await nativeCustomAt(envelopeId, "issued"));
  const sent = await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7 });
  assert.equal(sent.routing, "mixed:1,1,2");
  assert.deepEqual(await statuses(envelopeId), ["notified", "notified", "pending"]);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 0]);
  await sign(envelopeId, parties[1]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(object.custom, await nativeCustomAt(envelopeId, "issued"));
  assert.deepEqual(await statuses(envelopeId), ["notified", "signed", "pending"]);
  assert.equal((await readTenantInvitations(database, envelopeId)).length, 2);
  await sign(envelopeId, parties[0]!);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 0], "submission alone never releases the later group");
  h.standIn.historyLag = 1;
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 0], "missing native history readback cannot release a later group");
  h.standIn.historyLag = 0;
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "signed", "notified"]);
  const invitations = await readTenantInvitations(database, envelopeId);
  const writes = await readTenantWrites(database, envelopeId);
  assert.equal(invitations[2]!.predecessorStep, "signed_2");
  assert.equal(invitations[2]!.predecessorActionId, latestWrite(writes, "signed_2")!.resultId);
  assert.equal(latestWrite(writes, "signed_1")!.settled, "confirmed");
  assert.equal(latestWrite(writes, "signed_2")!.settled, "confirmed");
  await sign(envelopeId, parties[2]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.completionReleasedAt, agreement.releaseProblem ?? "completion held");
  const finalWrites = await readTenantWrites(database, envelopeId);
  for (const stage of tenantV2Stages(3)) {
    const write = latestWrite(finalWrites, stage)!;
    assert.equal(write.settled, "confirmed", stage);
    assert.equal((write.snapshot as TenantV2Snapshot).routing_plan, "1,1,2");
    assert.equal(write.dataHash, tenantDataHash(nativeSnapshotFor(agreement, write.snapshot!)));
  }
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1]);
  const registration = JSON.parse(agreement.registration!);
  assert.deepEqual(registration.record.stages.map((entry: { stage: string }) => entry.stage), tenantV2Stages(3));
  assert.equal(registration.record.stages[0].snapshot.routing_plan, "1,1,2");
  assert.deepEqual(object.history.map((change) => change.action_id), registration.record.stages.map((stage: { action_id: string }) => stage.action_id));
  await assert.rejects(saveTenantTemplate(h.tenant(), presence, source.envelopeId, { name: "Invalid", routing: "mixed", groups: [1, 3, 3] }), /signing groups/);
  await assert.rejects(saveTenantTemplate(h.tenant(), presence, source.envelopeId, { name: "Short", routing: "mixed", groups: [1, 1] }), /match the recorded roles/);
});


test("mixed: a later parallel group is activated atomically after native readback and its last role may sign first", async () => {
  const h = harness();
  const sender = await signUp(h, "mixed-later-group");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 4, "mixed:1,2,2,3");
  await recordAgreement(h.tenant(), presence, envelopeId);
  await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7 });
  assert.deepEqual(await statuses(envelopeId), ["notified", "pending", "pending", "pending"]);
  await sign(envelopeId, parties[0]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified", "notified", "pending"]);
  const turns = await readTenantInvitations(database, envelopeId);
  assert.equal(turns[1]!.predecessorStep, "signed_1");
  assert.equal(turns[1]!.predecessorActionId, turns[2]!.predecessorActionId);
  assert.equal(turns[1]!.activatedAt, turns[2]!.activatedAt);
  await sign(envelopeId, parties[2]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1, 0]);
  await sign(envelopeId, parties[1]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "signed", "signed", "notified"]);
  await sign(envelopeId, parties[3]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.ok((await readTenantAgreement(database, envelopeId))!.completionReleasedAt);
  assert.deepEqual(parties.map(invitationsTo), [1, 1, 1, 1]);
});

test("owner resends once, replaces exactly one invited link after native readback and requires fresh code, consent and answers", async () => {
  const { controlInvitation, invitationControlView } =
    await import("./link-controls.ts");
  const { saveSigningProgressForToken, getSigningPayloadForToken } =
    await import("../signing.ts");
  const {
    buildVerificationCookieValue,
    verifiedMethodsFromCookies,
    verificationCookieName,
  } = await import("../signer-checks.ts");
  const { hashOpaqueToken } = await import("../services/opaque-tokens.ts");
  const h = harness(),
    { presence, envelopeId, parties } = await sentV2(h, "link-control", 2);
  const recipient = parties[0]!,
    original = invitedToken(recipient);
  const invoke = (
    action: "replace" | "resend",
    requestId: string,
    ctx = h.tenant(),
    position = 1,
  ) =>
    controlInvitation(ctx, presence, envelopeId, {
      action,
      position,
      requestId,
      confirm: true,
    });
  const count = () =>
    outbox.filter(
      (m) => m.to === recipient.email && m.template === "signing_invitation",
    ).length;
  await assert.rejects(invoke("replace", randomUUID(), h.tenant(), 2));
  const again = randomUUID();
  await invoke("resend", again);
  await invoke("resend", again);
  assert.equal(count(), 2);
  assert.equal(invitedToken(recipient), original);
  await sendSignerEmailCode(original, { database, emailService });
  const oldCode = /^\d{6}$/m.exec(
    outbox.findLast(
      (m) => m.to === recipient.email && m.template === "signing_code",
    )!.textBody,
  )![0];
  await verifySignerCheck(
    original,
    { method: "email_code", code: oldCode },
    { database },
  );
  const oldHash = hashOpaqueToken(original),
    oldCookie = buildVerificationCookieValue(oldHash, ["email_code"]);
  const readCookie = (name: string) =>
    name === verificationCookieName(oldHash) ? oldCookie.value : undefined;
  const passed = {
    database,
    tenant: h.tenant(),
    verifiedMethods: ["email_code" as const],
  };
  await recordSignerConsent(
    original,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    passed,
  );
  await saveSigningProgressForToken(
    original,
    {
      revision: null,
      fields: [
        {
          fieldId: recipient.fields[0],
          type: "signature",
          inputMethod: "typed",
          value: "Earlier draft",
        },
      ],
    },
    passed,
  );
  const hold = randomUUID();
  let native = false,
    readHeld = true;
  const transport = {
    ...h.tenant().transport,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (native && readHeld && url.includes("/public/"))
        return new Response("fixture offline", { status: 503 });
      const resp = await h.standIn.fetch(input, init);
      if (init?.method === "POST" && url.includes("/ebus/execute")) {
        native = true;
        throw Error("response lost");
      }
      return resp;
    },
  };
  const ctx = h.tenant({ transport });
  await assert.rejects(invoke("replace", hold, ctx));
  assert.ok(native);
  assert.equal(count(), 2);
  await assert.rejects(
    sendSignerEmailCode(original, { database, emailService }),
  );
  await assert.rejects(sign(envelopeId, recipient, { checked: true }));
  assert.equal(
    (
      await database.query(
        "select 1 from dual_tenant_signing_progress where envelope_id=$1",
        [envelopeId],
      )
    ).rowCount,
    0,
  );
  const writes = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  readHeld = false;
  await invoke("replace", hold, ctx);
  await invoke("replace", hold, ctx);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), writes);
  const fresh = invitedToken(recipient);
  assert.notEqual(fresh, original);
  assert.equal(count(), 3);
  assert.deepEqual(verifiedMethodsFromCookies(fresh, readCookie), []);
  await assert.rejects(getSigningPayloadForToken(original, { database }));
  await assert.rejects(
    verifySignerCheck(
      fresh,
      { method: "email_code", code: oldCode },
      { database },
    ),
  );
  const view = await invitationControlView(h.tenant(), presence, envelopeId);
  const rotation = view.operations.find((x) => x.id === hold)!;
  assert.equal(rotation.state, "sent");
  assert.ok(rotation.actionId);
  const object = h.standIn.smartObjects.get(rotation.objectId!)!;
  assert.equal(object.custom.scope, "replace_pending_signing_link");
  assert.equal(
    object.custom.agreement_object_id,
    (await readTenantAgreement(database, envelopeId))!.objectId,
  );
  for (const hidden of [
    recipient.email,
    recipient.name,
    original,
    fresh,
    oldHash,
    hashOpaqueToken(fresh),
  ])
    assert.ok(!JSON.stringify(object.custom).includes(hidden));
  const lost = randomUUID();
  assert.equal(
    (await invoke("resend", lost, h.tenant({ email: () => answerLost }))).state,
    "unknown",
  );
  assert.equal((await invoke("resend", lost)).state, "unknown");
  assert.equal(count(), 4);
  assert.equal(invitedToken(recipient), fresh);
  await sign(envelopeId, recipient);
  await assert.rejects(invoke("replace", randomUUID()));
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await invoke("replace", randomUUID(), h.tenant(), 2);
  await sign(envelopeId, parties[1]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "signed"]);
});

test("parallel guest advances while a recipient's replacement is held; withdrawal wins before another replacement activates", async () => {
  const { controlInvitation } = await import("./link-controls.ts");
  const { withdrawAgreement } = await import("./withdrawal.ts");
  const h = harness(),
    owner = await signUp(h, "parallel-links");
  await fund(h, owner);
  const c = h.tenant(),
    p = await senderPresence(c, owner.token);
  const create = async () => {
    const result = await draftV2(h, p, 2, "parallel");
    await recordAgreement(c, p, result.envelopeId);
    await sendAgreement(c, p, result.envelopeId, {
      confirm: true,
      expiresInDays: 7,
    });
    return result;
  };
  const hold = async (envelope: string, position: number) => {
    const body = {
      action: "replace",
      position,
      requestId: randomUUID(),
      confirm: true,
    };
    let accepted = false;
    const blocked = h.tenant({
      transport: {
        ...c.transport,
        fetch: async (input, init) => {
          if (accepted && String(input).includes("/public/"))
            return new Response(null, { status: 503 });
          const result = await h.standIn.fetch(input, init);
          if (
            init?.method === "POST" &&
            String(input).includes("/ebus/execute")
          )
            accepted = true;
          return result;
        },
      },
    });
    await assert.rejects(controlInvitation(blocked, p, envelope, body));
    assert.ok(accepted);
    return body;
  };
  const { envelopeId, parties } = await create();
  const second = parties[1]!,
    original = invitedToken(second),
    body = await hold(envelopeId, 2);
  await sign(envelopeId, parties[0]!);
  await advanceTenantAgreement(c, envelopeId);
  const a = (await readTenantAgreement(database, envelopeId))!;
  assert.deepEqual(
    h.standIn.smartObjects.get(a.objectId!)!.custom,
    await nativeCustomAt(envelopeId, "signed_1"),
  );
  assert.equal((await controlInvitation(c, p, envelopeId, body)).state, "sent");
  assert.notEqual(invitedToken(second), original);
  await sign(envelopeId, second);
  await advanceTenantAgreement(c, envelopeId);
  assert.ok(
    (await readTenantAgreement(database, envelopeId))!.completionReleasedAt,
  );
  const later = await create(),
    stopped = await hold(later.envelopeId, 1),
    savedMail = outbox.length;
  await withdrawAgreement(c, p, later.envelopeId, { confirm: true });
  const writes = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  await assert.rejects(controlInvitation(c, p, later.envelopeId, stopped));
  await assert.rejects(
    controlInvitation(c, p, later.envelopeId, {
      ...stopped,
      action: "resend",
      requestId: randomUUID(),
    }),
  );
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), writes);
  assert.equal(outbox.length, savedMail);
});

test("completion mail recovers an interrupted owner and two guests from precise provider evidence without duplicate dispatch", async t => {
  const h = harness();
  const { envelopeId, parties, presence, sender } = await sentV2(h, "completion-mail", 2);
  await sign(envelopeId, parties[0]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await sign(envelopeId, parties[1]!);

  const inbox = "fixture@provider.test";
  const posted: Array<{ id: string; label: string; to: string[]; subject: string; text: string }> = [];
  let lookupMode: "absent" | "duplicate" | "wrong" | "exact" = "absent";
  const requests: string[] = [];
  const http: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.agentmail.to");
    const base = `/v0/inboxes/${encodeURIComponent(inbox)}/messages`;
    requests.push(String(init?.method));
    if (init?.method === "POST" && url.pathname === `${base}/send`) {
      const body = JSON.parse(String(init.body));
      const entry = { id: `<completion-${posted.length + 1}@provider.test>`, label: body.labels[0], to: body.to, subject: body.subject, text: body.text };
      assert.match(entry.label, /^signudoc-completion-[a-f\d-]{36}$/);
      posted.push(entry);
      return Response.json({ message_id: entry.id });
    }
    assert.equal(init?.method, "GET");
    if (url.pathname === base) {
      const matches = posted.filter(entry => entry.label === url.searchParams.get("labels"));
      const messages = matches.map(entry => ({ message_id: entry.id }));
      return Response.json({ messages: lookupMode === "absent" ? [] : lookupMode === "duplicate" ? [...messages, ...messages] : messages });
    }
    const entry = posted.find(candidate => url.pathname === `${base}/${encodeURIComponent(candidate.id)}`)!;
    assert.ok(entry);
    return Response.json({ inbox_id: inbox, message_id: entry.id, labels: [entry.label, "sent"],
      from: inbox, to: lookupMode === "wrong" ? ["wrong@fixture.test"] : entry.to, subject: entry.subject });
  };
  const email = () => createAgentMailEmailService({
    env: { AGENTMAIL_API_KEY: "synthetic-fixture", AGENTMAIL_INBOX_ID: inbox }, fetch: http,
    resolveAddresses: async () => ({ senderAddress: inbox, supportAddress: null }),
  });
  const rows = async () => (await database.query<{ state: string; role: string; id: string; message_id: string }>(
    "SELECT state, role, id, message_id FROM dual_tenant_completion_mail WHERE envelope_id = $1 ORDER BY ordinal", [envelopeId])).rows;
  const audits = async () => (await database.query<{ id: string }>(
    `SELECT metadata->>'messageId' AS id FROM audit_events WHERE event='email_sent' AND envelope_id=$1
      AND metadata->>'template'='completion_notification' ORDER BY sequence`, [envelopeId])).rows.map(a => a.id);
  const ownerView = async () => tenantAgreementView(database, presence.workspace.id, envelopeId, h.tenant().now(),
    { role: "owner", walletId: null });
  // The provider's HTTP acknowledgement reaches the worker, then execution
  // stops before persistence. The other recipients have not been attempted.
  const interrupted = new Proxy(database, { get(target, property) {
    if (property === "query") return (sql: string, args: unknown[]) => {
      if (sql.includes("SET state = 'accepted', message_id")) throw new Error("interrupted before ACK persistence");
      return target.query(sql, args);
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  }});
  await advanceTenantAgreement(h.tenant({ database: interrupted, email }), envelopeId);
  assert.deepEqual((await rows()).map(r => r.state), ["leased", "pending", "pending"]);
  assert.equal(posted.length, 1);
  assert.deepEqual(await audits(), []);
  const view = await ownerView();
  assert.equal(view.record?.published, true);
  assert.equal(view.record?.authority.state, "cleared");
  assert.equal(view.record?.released.emails, false);
  assert.equal(view.next.step, "done");
  assert.ok((await getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", { database })).key);

  // A resumed worker must read current completion before handing out a PDF.
  const current = h.standIn.smartObjects.get(view.record!.objectId!)!;
  const fingerprint = current.custom.fingerprint;
  current.custom.fingerprint = "0x" + "0".repeat(64);
  await advanceTenantAgreement(h.tenant({ email }), envelopeId);
  assert.equal(posted.length, 1);
  current.custom.fingerprint = fingerprint;

  // A failed local link write rolls back this recipient's lease and both
  // links. The provider has still only seen the owner message.
  const failedLinkWrite = afterStatement(database,
    sql => sql.includes("INSERT INTO recipient_download_tokens"),
    async () => { throw new Error("interrupted before link persistence"); },
  );
  await advanceTenantAgreement(h.tenant({ database: failedLinkWrite, email }), envelopeId);
  assert.deepEqual((await rows()).map(r => r.state), ["leased", "pending", "pending"]);
  assert.equal(posted.length, 1);
  assert.equal((await database.query(
    "SELECT 1 FROM recipient_download_tokens WHERE envelope_id = $1",
    [envelopeId],
  )).rowCount, 0);

  // The first guest's ID commits; termination precedes its audit insert.
  const known = afterStatement(database, sql => sql.includes("SET state = 'accepted', message_id"), async () => {
    throw new Error("interrupted after durable provider ID");
  });
  await advanceTenantAgreement(h.tenant({ database: known, email }), envelopeId);
  assert.deepEqual((await rows()).map(r => r.state), ["leased", "accepted", "pending"]);
  assert.equal((await rows())[1]?.message_id, posted[1]?.id);
  assert.deepEqual(await audits(), []);
  h.advance(61_000);
  await Promise.all([advanceTenantAgreement(h.tenant({ email }), envelopeId), advanceTenantAgreement(h.tenant({ email }), envelopeId)]);
  assert.deepEqual(posted.map(p => p.to), [[sender.email], [parties[0]!.email], [parties[1]!.email]]);
  assert.deepEqual((await rows()).map(r => r.state), ["leased", "audited", "audited"]);
  for (const guest of posted.slice(1)) {
    const bundleUrl = /Download verification bundle: (https?:[^\s]+)/.exec(guest.text)?.[1];
    assert.ok(bundleUrl);
    const token = new URL(bundleUrl).pathname.split("/").at(-1)!;
    assert.equal((await getPublicEnvelopeDownloadForToken(token, { database })).fileType, "verification-bundle");
  }
  assert.deepEqual((await ownerView()).record?.completionMail?.recipients.map(r => r.state), ["unknown", "accepted", "accepted"]);
  assert.deepEqual((await audits()).sort(), posted.slice(1).map(p => p.id).sort());
  const dueForCron = async () => (await listOpenTenantAgreements(database, 1000, h.tenant().now())).includes(envelopeId);
  assert.equal(await dueForCron(), false, "wait for the readback interval");
  for (lookupMode of ["duplicate", "wrong"] as const) {
    h.advance(61_000);
    assert.equal(await dueForCron(), true, "the remaining ambiguous lease gets read-only background recovery");
    await checkAgreement(h.tenant({ email }), presence, envelopeId);
    assert.equal((await rows())[0]!.state, "leased");
    assert.equal(posted.length, 3);
  }
  lookupMode = "exact";
  h.advance(61_000);
  assert.equal(await dueForCron(), false, "three automatic lookups exhaust the background budget");
  await checkAgreement(h.tenant({ email }), presence, envelopeId);
  await checkAgreement(h.tenant({ email }), presence, envelopeId);
  assert.deepEqual((await rows()).map(r => r.message_id), posted.map(p => p.id));
  assert.deepEqual((await audits()).sort(), posted.map(p => p.id).sort());
  assert.equal((await verifyAuditChain(envelopeId, database)).ok, true);
  assert.equal((await ownerView()).record?.released.emails, true);
  assert.equal(requests.filter(method => method === "POST").length, 3);
  t.diagnostic(`Recovered 3 provider IDs and 3 chained audit events from 3 provider POSTs for ${envelopeId}.`);

  // Reproduce a pre-journal completed envelope without an aggregate claim.
  // Apply the exact migration backfill and run the normal owner and cron paths.
  await database.query("DELETE FROM dual_tenant_completion_mail WHERE envelope_id = $1", [envelopeId]);
  await database.query("UPDATE dual_tenant_agreements SET completion_emails_sent_at = NULL WHERE envelope_id = $1", [envelopeId]);
  const migration = await readFile(new URL("../../../db/migrations/20261119220000_tenant_completion_mail.sql", import.meta.url), "utf8");
  await database.query(migration.split("CREATE TABLE")[0]!);
  await checkAgreement(h.tenant({ email }), presence, envelopeId);
  await advanceTenantAgreement(h.tenant({ email }), envelopeId);
  const legacy = await ownerView();
  assert.equal(legacy.record?.published, true);
  assert.equal(legacy.record?.completionMail?.historical, true);
  assert.equal(legacy.record?.completionMail?.historicalReceipts, 3);
  assert.equal(posted.length, 3);
  assert.deepEqual(await rows(), []);
});

test("native closure holds a verified guest decline with retained signatures until the exact owner attests, and reconciles lost Dual responses",async t=>{
  const h=harness(), sender=await signUp(h,"native-decline");await fund(h,sender);
  const c=h.tenant(), owner=await senderPresence(c,sender.token);
  const {envelopeId:id,parties}=await draftV2(h,owner,2);
  await recordAgreement(c,owner,id);
  const deadline=Math.floor(c.now()/1000)+86400;
  await sendAgreement(c,owner,id,{confirm:true,expiresInDays:1,closureDeadline:deadline});
  const {closureView,guestClosure}=await import("./termination.ts");
  const {runAgreementAction}=await import("./actions.ts");
  const {declineSigningForToken}=await import("../signing.ts");
  const p=(await closureView(database,id))!;
  assert.equal(p.state,"armed");assert.equal(p.deadline,deadline);assert.ok(p.policy);assert.equal(p.privateFingerprint,true);
  // The optional closure policy is deliberately not a second public record
  // of the agreement.  Its grant starts with a single opaque commitment;
  // all of the decision and agreement scope remains in the private journal.
  const armedPolicy=h.standIn.smartObjects.get(p.policy)!;
  assert.deepEqual(Object.keys(armedPolicy.custom),["fingerprint"]);
  assert.match(String(armedPolicy.custom.fingerprint),/^[a-f0-9]{64}$/);
  const armedFingerprint=armedPolicy.custom.fingerprint;
  const privateTemplate=h.standIn.requests.find(request=>{
    const body=request.body as {name?:unknown};
    return request.method==="POST"&&request.path.includes("templates")&&typeof body?.name==="string"&&body.name.startsWith("receipt-");
  })?.body as {object?:{metadata?:unknown};public_access?:unknown}|undefined;
  assert.deepEqual(privateTemplate?.object?.metadata,{name:"Receipt"});
  assert.deepEqual(privateTemplate?.public_access,{custom:["fingerprint"]});
  await sign(id,parties[0]!);await advanceTenantAgreement(c,id);
  const agreement=(await readTenantAgreement(database,id))!, original=h.standIn.smartObjects.get(agreement.objectId!)!;
  const prior=original.history.map(change=>change.action_id);
  const token=invitedToken(parties[1]!), reason="Private price dispute for a fictional order";
  const options={database,tenant:c,storageService,emailService,verifiedMethods:["email_code" as const]};
  await assert.rejects(declineSigningForToken(token,{reason},{...options,verifiedMethods:[]}),/Confirm your identity/);
  await assert.rejects(declineSigningForToken(token,{reason},options),/Verify the email code/);
  await sendSignerEmailCode(token,{database,emailService});
  const code=/^\d{6}$/m.exec(outbox.findLast(m=>m.to===parties[1]!.email&&m.template==="signing_code")!.textBody)![0];
  await verifySignerCheck(token,{method:"email_code",code},{database});
  const authorizedPolicy=h.standIn.smartObjects.get(p.policy)!, originalOwner=authorizedPolicy.owner;
  authorizedPolicy.owner="0x"+"a".repeat(40);
  await assert.rejects(declineSigningForToken(token,{reason},options));
  assert.equal((await closureView(database,id))!.kind,null);
  assert.deepEqual(await statuses(id),["signed","notified"]);
  authorizedPolicy.owner=originalOwner;
  let armedCommit = false, lostCommit = false;
  const dropCommit=afterStatement(database,sql=>{
    if(sql.includes("update dual_tenant_closure_policies set intent=")) armedCommit=true;
    return sql.toUpperCase()==="COMMIT" && armedCommit && !lostCommit;
  },async()=>{lostCommit=true;throw new Error("lost local decline commit response");});
  const offline={...c,transport:{...c.transport,fetch:async()=>new Response(null,{status:503})}};
  assert.equal((await declineSigningForToken(token,{reason},{...options,tenant:offline,database:dropCommit})).state,"declined");
  assert.ok(lostCommit);
  const cert=(await database.query("select evidence_key,evidence_sha256 from envelopes where id=$1",[id])).rows[0];
  assert.equal(sha256((await storageService.getObject(cert.evidence_key)).body),cert.evidence_sha256);
  await assert.rejects(declineSigningForToken(token,{reason},options));
  const held=(await closureView(database,id,true))!;
  assert.equal(held.kind,"declined");assert.equal(held.position,2);assert.equal(held.lastStage,"signed_1");assert.equal(held.reason,reason);
  assert.equal(held.state,"held");assert.ok(held.review);assert.deepEqual(await statuses(id),["signed","declined"]);
  const notices=()=>outbox.filter(m=>m.to===sender.email && m.template==="decline_notification").length;
  assert.equal(notices(),0);
  const attest=(ctx:TenantContext,presence=owner,review=held.review)=>runAgreementAction(ctx,presence,id,{action:"attest_closure",confirm:true,review},{ipAddress:null,userAgent:null});
  await assert.rejects(attest(c,owner,"wrong"),/reviewed closure/);
  const outsider=await signUp(h,"other-owner"); await assert.rejects(attest(c,await senderPresence(c,outsider.token)));
  // The registered policy still must stand. A foreign update blocks the write.
  const policyObj=h.standIn.smartObjects.get(p.policy)!;
  const state=policyObj.custom.fingerprint;policyObj.custom.fingerprint="0".repeat(64);await assert.rejects(attest(c));policyObj.custom.fingerprint=state;
  await advanceTenantAgreement(c,id);assert.equal(notices(),0);assert.equal(policyObj.history.length,1);
  assert.deepEqual(await guestClosure(c,token),{kind:"declined",state:"held"});
  let executed=false;
  const transport={...c.transport,fetch:async (request:RequestInfo|URL,init?:RequestInit)=>{
    const url=new URL(String(request));
    if(executed && url.pathname.includes("action-logs")) return new Response(null,{status:503});
    const answer=await h.standIn.fetch(request,init);
    if(url.pathname.endsWith("/ebus/execute")){executed=true;throw new Error("lost after native update");}return answer;
  }};
  await assert.rejects(attest({...c,settleDelaysMs:[],transport}));
  assert.ok(executed);assert.equal(notices(),0);assert.equal((await closureView(database,id))!.state,"checking");
  const dueForCron = async () => (await listOpenTenantAgreements(database, 1000, c.now())).includes(id);
  assert.ok(await dueForCron(), "the lost revoke response needs reconciliation");
  const { settleClosure } = await import("./termination.ts");
  assert.ok(await settleClosure(c, agreement));
  assert.ok(await dueForCron(), "the confirmed decline still needs its notice");
  await advanceTenantAgreement(c,id);await attest(c);await advanceTenantAgreement(c,id);
  const confirmed=(await closureView(database,id))!;
  assert.equal(confirmed.state,"confirmed");assert.ok(confirmed.receipt?.actionId);assert.equal(notices(),1);
  assert.equal(policyObj.history.length,2);assert.deepEqual(original.history.map(change=>change.action_id),prior);
  assert.deepEqual(await guestClosure(c,token),{kind:"declined",state:"confirmed"});
  assert.deepEqual(await guestClosure(c,invitedToken(parties[0]!)),{kind:"declined",state:"confirmed"});
  const readAsMember = (nativeContext?: TenantContext) =>
    tenantAgreementView(database, owner.workspace.id, id, c.now(), {
      role: "member", walletId: "read-only-member",
    }, nativeContext).then(view => view.record?.closure);
  assert.equal((await readAsMember(c))?.receipt?.actionId, confirmed.receipt?.actionId);
  assert.equal((await readAsMember())?.state, "checking");
  const snapshot=policyObj.custom;
  // A close is an update of the same policy object, but remains one opaque
  // public field.  In particular the guest, reason, stage and the original
  // agreement object never become a public custom-data oracle.
  assert.deepEqual(Object.keys(snapshot),["fingerprint"]);
  assert.match(String(snapshot.fingerprint),/^[a-f0-9]{64}$/);
  assert.notEqual(snapshot.fingerprint,armedFingerprint);
  assert.ok(!JSON.stringify(snapshot).includes(reason)&&!JSON.stringify(snapshot).includes(parties[1]!.email));
  const closureWrites=executes(h);
  await attest(c);
  assert.equal(executes(h),closureWrites,"a confirmed closure is read back, never written again");
  assert.equal(policyObj.history.length,2,"replay leaves the sole grant and closure update intact");
  t.diagnostic("Decline "+JSON.stringify({original:agreement.objectId,prior,snapshot,receipt:confirmed.receipt}));
  h.standIn.transferObject(p.policy,"0x"+"a".repeat(40));
  assert.deepEqual(await guestClosure(c,token),{kind:"declined",state:"checking"});
  const changed = await readAsMember(c);
  assert.equal(changed?.state, "checking");
  assert.equal(changed?.receipt, null);
  await assert.rejects(attest(c)); assert.equal(notices(),1);

});

test("a pre-fingerprint pending closure policy reads back and closes with its original public scope",async()=>{
  const h=harness(), sender=await signUp(h,"legacy-closure");await fund(h,sender);
  const c=h.tenant(), owner=await senderPresence(c,sender.token);
  const {envelopeId:id,parties}=await draftV2(h,owner,1);await recordAgreement(c,owner,id);
  const deadline=Math.floor(c.now()/1000)+86400;
  // This row represents a policy minted before private-fingerprint mode was
  // introduced, while Send was still pending.  Migration defaults it to
  // legacy, so the resumed Send must neither rewrite it nor hide its old
  // public scope.
  await database.query(
    "insert into dual_tenant_closure_policies(envelope_id,id,expires_at,salt,native_mode) values($1,$2,$3,$4,'legacy')",
    [id,randomUUID(),deadline,"b".repeat(64)],
  );
  await sendAgreement(c,owner,id,{confirm:true,expiresInDays:1,closureDeadline:deadline});
  const {closureView}=await import("./termination.ts");
  const armed=(await closureView(database,id))!;
  assert.equal(armed.privateFingerprint,false);assert.equal(armed.state,"armed");assert.ok(armed.policy);
  const object=h.standIn.smartObjects.get(armed.policy!)!;
  assert.equal(object.custom.decision,"armed");assert.equal(object.custom.actor_scope,"workspace_owner");
  assert.equal(typeof object.custom.fingerprint,"undefined");
  const {declineSigningForToken}=await import("../signing.ts");
  const token=invitedToken(parties[0]!);
  await sendSignerEmailCode(token,{database,emailService});
  const code=/^\d{6}$/m.exec(outbox.findLast(m=>m.to===parties[0]!.email&&m.template==="signing_code")!.textBody)![0];
  await verifySignerCheck(token,{method:"email_code",code},{database});
  await declineSigningForToken(token,{reason:"Legacy fictional decline"},{database,tenant:c,storageService,emailService,verifiedMethods:["email_code"]});
  const held=(await closureView(database,id))!;
  assert.equal(held.privateFingerprint,false);assert.equal(held.kind,"declined");assert.equal(held.state,"awaiting_owner");
  await (await import("./actions.ts")).runAgreementAction(c,owner,id,{action:"attest_closure",confirm:true,review:held.review},{ipAddress:null,userAgent:null});
  const closed=(await closureView(database,id))!;
  assert.equal(closed.privateFingerprint,false);assert.equal(closed.state,"confirmed");
  assert.equal(object.history.length,2);assert.equal(object.custom.decision,"declined");
  assert.equal(object.custom.actor_scope,"verified_guest");assert.equal(typeof object.custom.fingerprint,"undefined");
});

test("the bounded worker skips retired legacy expiries and preserves pending withdrawals", async () => {
  const h = harness();
  const c = h.tenant();
  const { envelopeId: first, presence } = await sentV2(h, "worker-expiry", 1);
  const expired = [first];
  const send = async (days: number) => {
    const { envelopeId } = await draftV2(h, presence, 1);
    await recordAgreement(c, presence, envelopeId);
    await sendAgreement(c, presence, envelopeId, { confirm: true, expiresInDays: days });
    return envelopeId;
  };
  for (let i = 1; i < 5; i++) expired.push(await send(7));
  const live = await send(14);
  const deadline = Math.floor(c.now() / 1000) + 7 * 86400;
  const firstBatch = (now: number) => listOpenTenantAgreements(database, 5, now);
  const prioritizeFixtures = () => database.query(
    `UPDATE dual_tenant_agreements SET updated_at = order_in_batch.ordinal
     FROM unnest($1::text[]) WITH ORDINALITY AS order_in_batch(id, ordinal)
     WHERE envelope_id = order_in_batch.id`, [[...expired, live]],
  );

  await prioritizeFixtures();
  assert.deepEqual(await firstBatch(deadline * 1000), expired, "expired keys still need retirement");
  for (const id of expired) assert.ok(await destroyAuthority(database, id, c.now()));
  await prioritizeFixtures();
  assert.deepEqual(await firstBatch(deadline * 1000 - 1), expired, "the final millisecond is live");
  const due = await firstBatch(deadline * 1000);
  assert.equal(due[0], live);
  assert.ok(expired.every(id => !due.includes(id)));

  // A withdrawal can be awaiting readback after its agreement key has been cleared.
  await database.query(
    `INSERT INTO dual_tenant_withdrawals
       (envelope_id, workspace_id, native_template_name, state, intent, created_at, updated_at)
     VALUES ($1, $2, $3, 'intent', $4, $5, $5)`,
    [first, presence.workspace.id, `sd-withdrawal-${randomUUID().replaceAll("-", "")}`,
      { action: {}, nonce: 999999 }, c.now()],
  );
  assert.equal((await firstBatch(deadline * 1000))[0], first);
});

test("native expiry uses the exact committed deadline and requires a fresh explicit owner attestation; legacy expiry has zero closure writes",async t=>{
  const h=harness(), sender=await signUp(h,"native-expiry");await fund(h,sender);
  const c=h.tenant(), owner=await senderPresence(c,sender.token);
  const {closureView,guestClosure}=await import("./termination.ts");
  const {runAgreementAction}=await import("./actions.ts");
  const {envelopeId:id,parties}=await draftV2(h,owner,2);await recordAgreement(c,owner,id);
  const deadline=Math.floor(c.now()/1000)+86400;
  await sendAgreement(c,owner,id,{confirm:true,expiresInDays:1,closureDeadline:deadline});
  const opts={ipAddress:null,userAgent:null};
  const act=(review:unknown)=>runAgreementAction(c,owner,id,{action:"attest_closure",confirm:true,review},opts);
  await assert.rejects(act("early"));await assert.rejects(database.query("update envelopes set expires_at=expires_at+1 where id=$1",[id]),/conflicts with its native closure policy/);
  await sign(id,parties[0]!);await advanceTenantAgreement(c,id);
  const last=invitedToken(parties[1]!);
  // The guest has already completed the normal email-code and disclosure
  // gates. Once the signed-in turn's deadline passes, the ordinary signing
  // boundary itself (not a worker or a direct database guard) rejects their
  // attempted signature.
  await sendSignerEmailCode(last,{database,emailService});
  const finalCode=/^\d{6}$/m.exec(outbox.findLast(m=>m.to===parties[1]!.email&&m.template==="signing_code")!.textBody)![0];
  await verifySignerCheck(last,{method:"email_code",code:finalCode},{database});
  await recordSignerConsent(last,{disclosureVersion:ELECTRONIC_RECORDS_DISCLOSURE_VERSION},{database,verifiedMethods:["email_code"]});
  await destroyAuthority(database, id, c.now());
  h.advance(86400 * 1000);
  // Signing's live request boundary uses Date.now(), unlike the worker's
  // tenant clock. Pin it just beyond the committed deadline to exercise the
  // actual guest submission path before any expiry worker captures it.
  t.mock.timers.enable({apis:["Date"],now:deadline*1000+1});
  try {
    await assert.rejects(submitSigningForToken(last,{clientTimezoneOffsetMinutes:0,fields:parties[1]!.fields.map(fieldId=>({fieldId,inputMethod:"typed" as const,type:"signature" as const,value:parties[1]!.name}))},{database,emailService,storageService,verifiedMethods:["email_code"]}),/expired/);
  } finally {
    t.mock.timers.reset();
  }
  const dueForCron = async () => (await listOpenTenantAgreements(database, 1000, c.now())).includes(id);
  assert.ok(await dueForCron(), "the grant still needs expiry capture without a sealed key");
  await advanceTenantAgreement(c, id);
  assert.equal(await dueForCron(), false, "captured expiry now waits for its owner");
  const held=(await closureView(database,id))!;
  assert.equal(held.kind,"expired");assert.equal(held.state,"awaiting_owner");assert.equal(held.lastStage,"signed_1");assert.ok(held.review);assert.equal(held.privateFingerprint,true);
  assert.deepEqual(await guestClosure(c,last),{kind:"expired",state:"awaiting_owner"});
  await assert.rejects(database.query("update signers set status='signed' where envelope_id=$1 and sign_order=2",[id]),/Signing has ended/);
  await act(held.review);await act(held.review);
  const closed=(await closureView(database,id))!;
  assert.equal(closed.state,"confirmed");assert.equal(closed.receipt?.objectId,held.policy);
  const object=h.standIn.smartObjects.get(held.policy!)!;
  assert.equal(object.history.length,2);
  assert.deepEqual(Object.keys(object.custom),["fingerprint"]);
  assert.match(String(object.custom.fingerprint),/^[a-f0-9]{64}$/);
  assert.deepEqual(await statuses(id),["signed","notified"]);
  const older=await sentV2(h,"old-expiry",1);
  h.advance(8*86400*1000);await advanceTenantAgreement(c,older.envelopeId);
  assert.equal(await closureView(database,older.envelopeId),null);
  assert.equal((await readTenantAgreement(database,older.envelopeId))!.authoritySealed,null);
  t.diagnostic("Expiry "+JSON.stringify({deadline,policy:held.policy,receipt:closed.receipt}));
});

test("closure consent survives a lost policy mint, cannot be silently omitted or changed, and cannot close a completed or withdrawn agreement",async()=>{
  const h=harness(), sender=await signUp(h,"closure-policy");await fund(h,sender);
  const c=h.tenant(), owner=await senderPresence(c,sender.token);
  const {closureView}=await import("./termination.ts"),{runAgreementAction}=await import("./actions.ts");
  const {envelopeId:id,parties}=await draftV2(h,owner,1);await recordAgreement(c,owner,id);
  const deadline=Math.floor(c.now()/1000)+86400, sendOpts={confirm:true,expiresInDays:1,closureDeadline:deadline};
  let executed=false;
  const lossy={...c,settleDelaysMs:[],transport:{...c.transport,fetch:async(request:RequestInfo|URL,init?:RequestInit)=>{
    const path=new URL(String(request)).pathname;
    if(executed&&path.includes("action-logs"))return new Response(null,{status:503});
    const res=await h.standIn.fetch(request,init);
    if(path.endsWith("/ebus/execute")){executed=true;throw new Error("lost policy mint");}return res;
  }}};
  await assert.rejects(sendAgreement(lossy,owner,id,sendOpts));
  assert.ok(executed);assert.equal(invitationsTo(parties[0]!),0);
  await assert.rejects(sendAgreement(c,owner,id,{confirm:true,expiresInDays:1}),/original native closure/);
  await assert.rejects(sendAgreement(c,owner,id,{...sendOpts,closureDeadline:deadline+20}),/exact deadline/);
  assert.equal(invitationsTo(parties[0]!),0);
  await sendAgreement(c,owner,id,sendOpts);assert.equal(invitationsTo(parties[0]!),1);
  const armed=(await closureView(database,id))!, obj=h.standIn.smartObjects.get(armed.policy!)!;
  assert.equal(obj.history.length,1);
  await sign(id,parties[0]!);await advanceTenantAgreement(c,id);
  h.advance(86400*2000);await checkAgreement(c,owner,id);
  await assert.rejects(runAgreementAction(c,owner,id,{action:"attest_closure",confirm:true,review:"later"},{ipAddress:null,userAgent:null}));
  assert.equal(obj.history.length,1);assert.equal((await closureView(database,id))!.kind,null);
  const h2=harness(), s2=await signUp(h2,"withdraw-closure");await fund(h2,s2);
  const c2=h2.tenant(), p2=await senderPresence(c2,s2.token), other=await draftV2(h2,p2,1);await recordAgreement(c2,p2,other.envelopeId);
  await sendAgreement(c2,p2,other.envelopeId,{...sendOpts,closureDeadline:Math.floor(c2.now()/1000)+86400});
  await runAgreementAction(c2,p2,other.envelopeId,{action:"withdraw",confirm:true},{ipAddress:null,userAgent:null});
  h2.advance(86400*2000);await advanceTenantAgreement(c2,other.envelopeId);
  assert.equal((await closureView(database,other.envelopeId))!.kind,null);
  await assert.rejects(runAgreementAction(c2,p2,other.envelopeId,{action:"attest_closure",confirm:true,review:"late"},{ipAddress:null,userAgent:null}));
});

test("eID Easy certificate agreement binds the policy, each guest CMS and the pinned completion seal", async t => {
  const { startTestPki } = await import("../services/pki-test-support.ts");
  const { startProviderStandIns, STAND_IN_CLIENT, followSigner } = await import("../services/signing-provider-test-support.ts");
  const { startProviderSigning } = await import("../provider-signing.ts");
  const { checkCertificateAgreement, checkSeal } = await import(new URL("../../../public/verify/dual/lib/seal-check.js", import.meta.url).href);
  const { checkAgainstDual } = await import(new URL("../../../public/verify/tenant/record-check.js", import.meta.url).href);
  const { sealed, certificate } = await sealedTestDocument();
  assert.equal((await checkSeal({
    bytes: sealed,
    pinSha256: createHash("sha256").update(certificate.raw).digest("hex"),
  })).verdict, "SEAL_VALID_PINNED");
  const pki = await startTestPki();
  t.after(() => pki.close());
  const credential = (name: string) => {
    const signer = pki.issueSigner({ commonName: name });
    return { chain: [signer.certificate, pki.caCertificate], privateKeyPem: signer.privateKeyPem };
  };
  const provider = await startProviderStandIns(credential("Wrong Guest"));
  t.after(() => provider.close());
  setEnv({ EIDEASY_API_URL: provider.eidEasyUrl, EIDEASY_CLIENT_ID: STAND_IN_CLIENT.id, EIDEASY_SECRET: STAND_IN_CLIENT.secret });

  const h = harness(true);
  const callbacks = await providerCallbacks(t, h.tenant());
  const { GET: providerReturn } = await import("../../app/api/signing/provider/return/route.ts");
  const sender = await signUp(h, "certificate");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const policy = "eideasy-certificate-v1";
  const { envelopeId, parties } = await draftV2(h, presence, 2, "ordered", policy);
  await assert.rejects(draftV2(h, presence, 2, "parallel", policy), /ordered guests/);
  assert.equal((await recordAgreement(h.tenant(), presence, envelopeId)).issued, "confirmed");
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.equal(JSON.parse(agreement.manifest.toString()).signer_assurance, policy);
  await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7 });
  for (const [index, party] of parties.entries()) {
    await assert.rejects(sign(envelopeId, party), /certificate in your own name/);
    const token = invitedToken(party);
    const request = { clientTimezoneOffsetMinutes: 0, fields: party.fields.map(fieldId => ({ fieldId, type: "signature", inputMethod: "typed", value: party.name })) };
    const finish = async () => {
      const step = await startProviderSigning(token, request, { database, storageService, verifiedMethods: ["email_code"] });
      const query = await followSigner(step.redirectUrl);
      return providerReturn(providerRequest(new URL("/api/signing/provider/return?" + query, "http://localhost:3100"), token));
    };
    if (index === 0) {
      const refused = await finish();
      assert.equal(refused.status, 303);
      assert.match(refused.headers.get("location")!, /signatureProblem=name/);
      assert.equal(callbacks.length, 0);
      assert.deepEqual(await statuses(envelopeId), ["notified", "pending"]);
      assert.deepEqual(h.standIn.smartObjects.get(agreement.objectId!)!.custom, await nativeCustomAt(envelopeId, "issued"));
    }
    provider.setSigner(credential(party.name));
    if (index === 0) {
      provider.state.holdDownload = true;
      assert.equal((await finish()).status, 503);
      assert.equal(callbacks.length, 0);
      assert.deepEqual(h.standIn.smartObjects.get(agreement.objectId!)!.custom, await nativeCustomAt(envelopeId, "issued"));
      const retry = await startProviderSigning(token, request, { database, storageService, verifiedMethods: ["email_code"] });
      const same = new URL(retry.redirectUrl);
      assert.equal(same.pathname, "/api/signing/provider/return");
      provider.state.holdDownload = false;
      const resumed = await providerReturn(providerRequest(same, token));
      assert.equal(resumed.status, 303);
      assert.match(resumed.headers.get("location")!, /\/done/);
    } else {
      const signed = await finish();
      assert.equal(signed.status, 303);
      assert.match(signed.headers.get("location")!, /\/done/);
    }
    assert.ok(callbacks.length);
    if (index === 0) {
      for (const callback of callbacks.splice(0)) await callback();
    } else {
      // The final response was lost before its callbacks ran. Give this agreement
      // the oldest queue timestamp so the real one-row scheduled batch picks it up.
      callbacks.length = 0;
      await database.query("UPDATE dual_tenant_agreements SET updated_at=0 WHERE envelope_id=$1", [envelopeId]);
      assert.deepEqual(await runTenantWorker(h.tenant(), 1), [{ envelope_id: envelopeId }]);
    }
  }
  const registration = (await readTenantAgreement(database, envelopeId))!.registration!;
  assert.doesNotMatch(registration, /@|Ada|Ben|certificate_sha256.*Alder/);
  const record = JSON.parse(registration).record;
  assert.deepEqual(record.stages.map((entry: { stage: string }) => entry.stage), ["issued", "signed_1", "signed_2", "completed"]);
  for (const stage of record.stages) assert.equal(stage.snapshot.signer_assurance, policy);
  const stored = await getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", { database });
  const bytes = (await storageService.getObject(stored.key)).body;
  const pinSha256 = record.seal.certificate_sha256;
  const verdict = await checkCertificateAgreement({ bytes, pinSha256 }, 2);
  assert.equal(verdict.verdict, "SEAL_VALID_PINNED", JSON.stringify(verdict));
  assert.equal((await checkCertificateAgreement({ bytes, pinSha256 }, 1)).verdict, "REJECTED");
  const changed = Buffer.from(bytes);
  changed[6] ^= 1;
  assert.equal((await checkCertificateAgreement({ bytes: changed, pinSha256 }, 2)).verdict, "REJECTED");
  assert.equal((await checkSeal({ bytes, pinSha256 })).verdict, "UNRECOGNISED");
  const dual = await checkAgainstDual({ record, fileSha256: sha256(bytes), getJson: async (url: string) => {
    const response = await h.standIn.fetch(url);
    return { status: response.status, json: await response.json() };
  }});
  assert.equal(dual.outcome, "pass", JSON.stringify(dual));
  const { createContractSuccessor } = await import("../dual-contracts/successors.ts");
  const next = await createContractSuccessor(h.tenant(), presence, envelopeId, {
    confirm: true, kind: "amendment", effective: "2026-12-01", ends: "",
    terms: "Fictional amended hours", requestId: randomUUID(), finalSha256: sha256(bytes),
    guests: parties.map(({ email, name }) => ({ email, name })),
  });
  assert.equal((await recordAgreement(h.tenant(), presence, next.envelopeId)).issued, "confirmed");
  const successor = (await readTenantAgreement(database, next.envelopeId))!;
  const successorIssued = latestWrite(
    await readTenantWrites(database, next.envelopeId),
    "issued",
  )!.snapshot as TenantV2Snapshot;
  assert.deepEqual(h.standIn.smartObjects.get(successor.objectId!)?.custom, nativeSnapshotFor(successor, successorIssued));
  assert.equal(successorIssued.signer_assurance, policy);
  assert.match(String(successorIssued.predecessor), new RegExp(agreement.businessRef));
  t.diagnostic(`Postgres with local provider and Dual stand-ins: agreement ${agreement.businessRef}, object ${agreement.objectId}, 2 guest certificates and final installation seal; actions ${record.stages.map((s: {action_id: string}) => s.action_id).join(", ")}.`);
});

test("Smart-ID Demo automatically settles the verified guest and reconciles a lost completion receipt without an owner", async (t) => {
  const { smartIdFixture } =
    await import("../services/smart-id-demo-test-support.ts");
  const { SMART_DEMO_POLICY } = await import("../services/smart-id-demo.ts");
  const { startProviderSigning } =
    await import("../provider-signing.ts");
  const { checkTenantFileSeal } = await import("../../../public/verify/tenant/record-check.js");
  const h = harness(true),
    sender = await signUp(h, "sk-demo");
  await fund(h, sender);
  const c = h.tenant(),
    p = await senderPresence(c, sender.token);
  const guest = {
    name: "OK TEST",
    email: "sk-demo+" + randomUUID() + "@example.test",
  };
  const input = {
    filename: "agreement.pdf",
    guests: [guest],
    pdf: await samplePdf(),
    recordVersion: 2 as const,
    routing: "ordered" as const,
    signerAssurance: SMART_DEMO_POLICY,
    title: "Synthetic SK test",
  };
  setEnv({ SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: "ws_" + "0".repeat(24) });
  await assert.rejects(createTenantDraft(c, p, input));
  setEnv({ SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: p.workspace.id });
  await assert.rejects(
    createTenantDraft(c, p, {
      ...input,
      guests: [{ ...guest, name: "Other Guest" }],
    }),
  );
  await assert.rejects(
    createTenantDraft(c, p, {
      ...input,
      guests: [{ ...guest, signingWalletAddress: "0x" + "1".repeat(40) }],
    }),
    /wallet consent requires a new ordered agreement without a separate certificate policy/,
  );
  const { envelopeId } = await createTenantDraft(c, p, input);
  assert.equal((await recordAgreement(c, p, envelopeId)).issued, "confirmed");
  await sendAgreement(c, p, envelopeId, { confirm: true, expiresInDays: 7 });
  const agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.equal(
    JSON.parse(agreement.manifest.toString()).signer_assurance,
    SMART_DEMO_POLICY,
  );
  const fields = (
    await database.query<{ id: string }>(
      "select id from fields where envelope_id=$1",
      [envelopeId],
    )
  ).rows;
  const party = { ...guest, fields: fields.map((f) => f.id) };
  await assert.rejects(sign(envelopeId, party), /certificate in your own name/);
  const token = invitedToken(party),
    request = {
      clientTimezoneOffsetMinutes: 0,
      fields: fields.map((f) => ({
        fieldId: f.id,
        type: "signature",
        inputMethod: "typed",
        value: guest.name,
      })),
    };
  const begin = () =>
    startProviderSigning(token, request, {
      database,
      storageService,
      verifiedMethods: ["email_code"],
    });
  const started = await begin(),
    url = new URL(started.redirectUrl),
    id = url.searchParams.get("state")!;
  assert.equal(url.pathname, "/sign/smart-id-demo");
  assert.deepEqual(await begin(), started);
  const fixture = smartIdFixture();
  const executeCount = () => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const beforeSigning = executeCount();
  let lostCompletionReply = false;
  let waitingForReadback = false;
  let readbackRecovered = false;
  const callbacks = await providerCallbacks(t, h.tenant({
    settleDelaysMs: [],
    transport: { ...c.transport, fetch: async (input, init) => {
      if (waitingForReadback && String(input).includes("/public/")) return new Response(null, { status: 503 });
      const reply = await h.standIn.fetch(input, init);
      const completed = latestWrite(await readTenantWrites(database, envelopeId), "completed");
      if (!lostCompletionReply && init?.method === "POST" && String(input).endsWith("/ebus/execute")
        && completed
        && h.standIn.smartObjects.get(agreement.objectId!)!.custom.fingerprint === (nativeSnapshotFor(agreement, completed.snapshot!) as unknown as { fingerprint: string }).fingerprint) {
        lostCompletionReply = waitingForReadback = true;
        throw Error("Dual accepted completion but the response was lost");
      }
      return reply;
    } },
    sleep: async (ms) => {
      if (ms !== 2_000 || !waitingForReadback) return;
      const writes = await readTenantWrites(database, envelopeId);
      assert.equal(latestWrite(writes, "completed")?.dispatch, "uncertain");
      assert.equal(latestWrite(writes, "completed")?.settled, null);
      assert.equal((await readTenantAgreement(database, envelopeId))!.completionReleasedAt, null);
      assert.equal(executeCount(), beforeSigning + 2);
      waitingForReadback = false;
      readbackRecovered = true;
    },
  }));
  useProviderFixture(t, id, fixture.provider);
  t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected network request in Smart-ID test"); });
  const { POST: poll } = await import("../../app/api/signing/provider/smart-id-demo/route.ts");
  const { GET: providerReturn } = await import("../../app/api/signing/provider/return/route.ts");
  const pollUrl = new URL("/api/signing/provider/smart-id-demo?" + url.searchParams, url);
  const advance = (verified = true) => poll(providerRequest(pollUrl, token, "POST", verified));
  assert.equal((await providerReturn(providerRequest(new URL("/api/signing/provider/return?" + url.searchParams, url), token))).status, 410);
  assert.equal((await advance(false)).status, 409);
  assert.equal(fixture.posts.length, 0);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  fixture.state.beforeChoice = async () => {
    entered.resolve();
    await release.promise;
  };
  const first = advance();
  await entered.promise;
  try {
    assert.equal((await advance()).status, 409);
  } finally {
    release.resolve();
  }
  assert.equal((await first).status, 202);
  fixture.state.delay = 1;
  assert.equal((await advance()).status, 202);
  const result = await advance();
  assert.equal(result.status, 202);
  assert.deepEqual(await result.json(), { pending: true, code: "0047" });
  assert.equal(fixture.posts.length, 2);
  assert.deepEqual(
    h.standIn.smartObjects.get(agreement.objectId!)!.custom,
    await nativeCustomAt(envelopeId, "issued"),
  );
  assert.equal(callbacks.length, 0, "pending and concurrent polls schedule no settlement");
  const done = await advance();
  assert.equal(done.status, 200);
  const receipt = await done.json();
  assert.deepEqual(Object.keys(receipt).sort(), ["completed", "path"]);
  assert.equal(receipt.completed, true);
  assert.match(receipt.path, /\/done/);
  assert.equal(executeCount(), beforeSigning, "Dual settlement runs after the response");
  const scheduled = callbacks.length;
  assert.ok(scheduled);
  assert.equal((await advance()).status, 409);
  assert.equal(callbacks.length, scheduled, "callback replay schedules no further work");
  assert.equal(fixture.posts.length, 2);
  for (const callback of callbacks) await callback();
  assert.ok(lostCompletionReply && readbackRecovered);
  assert.equal(executeCount(), beforeSigning + 2, "one signed action and one completion action");
  const writes = await readTenantWrites(database, envelopeId);
  for (const stage of ["signed_1", "completed"]) {
    const attempts = writes.filter(write => write.step === stage);
    assert.deepEqual(attempts.map(write => write.settled), ["confirmed"], stage);
  }
  for (const recipient of [sender.email, guest.email]) {
    assert.equal(outbox.filter(message => message.to === recipient && message.template === "completion_notification").length, 1);
  }
  const json = (await readTenantAgreement(database, envelopeId))!.registration!;
  assert.doesNotMatch(json, /40504040001|OK TEST|@|aia\.demo/);
  const privateAudit = await database.query(
    "SELECT metadata->'providerSignature'->'demoSessions' AS sessions FROM audit_events WHERE envelope_id=$1 AND event='signed'",
    [envelopeId],
  );
  assert.deepEqual(
    privateAudit.rows.map((r) => r.sessions),
    [fixture.sessions],
  );
  for (const id of Object.values(fixture.sessions))
    assert.ok(!json.includes(id));
  const rec = JSON.parse(json).record;
  assert.deepEqual(
    rec.stages.map((r: { stage: string }) => r.stage),
    ["issued", "signed_1", "completed"],
  );
  assert.ok(
    rec.stages.every(
      (r: { snapshot: { signer_assurance: string } }) =>
        r.snapshot.signer_assurance === SMART_DEMO_POLICY,
    ),
  );
  const file = await getWorkspaceEnvelopeDownload(
    p.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const verdict = await checkTenantFileSeal(
    rec, (await storageService.getObject(file.key)).body, "archived workspace record",
  );
  assert.equal(verdict?.verdict, "SEAL_VALID_PINNED");
  const { checkAgainstDual } = await import(
    new URL("../../../public/verify/tenant/record-check.js", import.meta.url)
      .href
  );
  const bytes = (await storageService.getObject(file.key)).body;
  const dual = await checkAgainstDual({
    record: rec,
    fileSha256: sha256(bytes),
    getJson: async (url: string) => {
      const r = await h.standIn.fetch(url);
      return { status: r.status, json: await r.json() };
    },
  });
  assert.equal(dual.outcome, "pass");

  const { mountVerifierPage } = await import("./verifier-page-test-support.ts");
  const publicReads: string[] = [];
  let published = rec;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === "/api/dual-tenant/verify/registry") return Response.json({ agreements: [rec] });
    if (url === `/api/dual-tenant/verify/${rec.business_ref}`) return Response.json(published);
    publicReads.push(url);
    return h.standIn.fetch(url);
  });
  const { byId, selectFile } = await mountVerifierPage(t, rec.business_ref);
  const selectPdf = (data: Uint8Array, name: string) =>
    selectFile({ target: { files: [new File([Uint8Array.from(data)], name)], value: name } });
  const altered = Buffer.from(bytes);
  altered[6] ^= 1;
  await selectPdf(altered, "changed.pdf");
  assert.equal(byId("verdict").textContent, "PDF differs from the sealed copy");
  assert.match(byId("verdict-summary").textContent, /fingerprint differs from the sealed copy/);
  assert.match(byId("dual-about").textContent, /made no request to Dual\./);
  assert.equal(publicReads.length, 0);

  // A valid provider signature and installation seal cannot authorize a different final digest.
  published = structuredClone(rec);
  published.final_sha256 = sha256(Buffer.from("another completed file"));
  const last = published.stages.at(-1);
  last.snapshot.final_sha256 = published.final_sha256;
  last.data_hash = tenantDataHash(last.snapshot);
  await selectPdf(bytes, "demo.pdf");
  assert.equal(byId("verdict").textContent, "Not verified");
  assert.match(byId("verdict-summary").textContent, /(SHA-256 of this file|action's digest)/);
  assert.match(byId("dual-about").textContent, /made no request to Dual\./);
  assert.equal(publicReads.length, 0);

  published = rec;
  await selectPdf(bytes, "demo.pdf");
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.match(byId("dual-about").textContent, /read from api-sandbox.dual.network by this browser/);
  assert.ok(publicReads.some(url => new URL(url).pathname === `/public/objects/${rec.object_id}/state-changes`));
  setEnv({ SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID: undefined });
});

const kickoffMeta = { ipAddress: null, userAgent: null };
const start = async (
  context: TenantContext, presence: SenderPresence, envelopeId: string, deferKickoff?: () => void,
) =>
  runAgreementAction(context, presence, envelopeId, {
    action: "record", kickoff: { confirm: true, expiresInDays: 7 },
    draftReviewSha256: (await readMainnetAgreementReview(context, presence, envelopeId)).digest,
  }, kickoffMeta, deferKickoff);

test("automatic kickoff starts the first eligible group under one exact owner decision", async () => {
  const h = harness();
  const sender = await signUp(h, "start-mixed");
  await fund(h, sender);
  const context = h.tenant();
  const presence = await senderPresence(context, sender.token);
  const source = await draftV2(h, presence, 3);
  const template = await saveTenantTemplate(context, presence, source.envelopeId, {
    name: "Automatic first group", routing: "mixed", groups: [1, 1, 2],
    roleNames: ["Reviewer A", "Reviewer B", "Approver"],
  });
  const { envelopeId } = await createTenantDraftFromTemplate(context, presence, template.id, {
    title: "Fictional agreement", guests: source.parties,
  });
  await assert.rejects(runAgreementAction(context, presence, envelopeId, {
    action: "record", kickoff: { confirm: false, expiresInDays: 7 },
  }, kickoffMeta), /confirm electronic signing/i);
  assert.equal(await readTenantAgreement(database, envelopeId), null);
  let deferred = 0;
  const result = await start(context, presence, envelopeId, () => { deferred += 1; });
  assert.deepEqual(result, {});
  assert.equal(deferred, 1);
  assert.equal(latestWrite(await readTenantWrites(database, envelopeId), "issued")?.settled, "confirmed");
  assert.deepEqual(source.parties.map(invitationsTo), [0, 0, 0], "the owner's response does not wait for the outbox");
  const pending = await tenantAgreementView(database, presence.workspace.id, envelopeId, context.now(), {
    role: "owner", walletId: presence.workspace.walletId,
  });
  assert.equal(pending.kickoff?.state, "pending");
  const sentResult = await checkAgreementKickoff(context, envelopeId);
  assert.equal(sentResult?.routing, "mixed:1,1,2");
  assert.deepEqual(source.parties.map(invitationsTo), [1, 1, 0]);
  assert.deepEqual(await statuses(envelopeId), ["notified", "notified", "pending"]);
  assert.deepEqual(await runKickoffWorker(context), []);
  const view = await tenantAgreementView(database, presence.workspace.id, envelopeId, context.now(), {
    role: "owner", walletId: presence.workspace.walletId,
  });
  assert.equal(view.kickoff?.state, "started");
  const sent = (await database.query("SELECT metadata FROM audit_events WHERE envelope_id=$1 AND event='sent'", [envelopeId])).rows[0].metadata;
  const record = await readTenantAgreement(database, envelopeId);
  assert.deepEqual(sent.kickoffConsent, { confirmedAt: context.now(), owner: record?.ownerAddress });
  assert.equal(sent.permittedUseVersion, PERMITTED_USE_VERSION);
});

test("a delayed automatic kickoff returns without another settlement poll and the scheduled worker recovers after the callback expires", async () => {
  const h = harness();
  const sender = await signUp(h, "start-delayed");
  await fund(h, sender);
  const context = h.tenant();
  const presence = await senderPresence(context, sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2);
  h.standIn.pendingReads = 80;
  const foreground = {
    ...context,
    settleDelaysMs: [1_000, 2_000],
    sleep: async () => { assert.fail("the owner response waited for another readback"); },
  };
  let deferred = 0;
  const callbackDeadline = context.now() + 1_000;
  assert.deepEqual(await start(foreground, presence, envelopeId, () => { deferred += 1; }), {});
  assert.equal(deferred, 1);
  const minted = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  assert.equal(minted, 1);
  assert.deepEqual(parties.map(invitationsTo), [0, 0]);
  assert.deepEqual(await statuses(envelopeId), ["pending", "pending"]);
  const view = await tenantAgreementView(database, presence.workspace.id, envelopeId, context.now(), {
    role: "owner", walletId: presence.workspace.walletId,
  });
  assert.equal(view.kickoff?.state, "pending");

  // Later readback proceeds with the already-confirmed agreement key. The
  // owner session has been removed, and no replacement is created.
  await database.query("DELETE FROM dual_workspace_sessions WHERE id=$1", [presence.session.row.id]);
  h.advance(1000);
  for (const log of h.standIn.actionLogs.values()) log.pendingReadsLeft = 0;
  await checkAgreementKickoff(withTenantWorkDeadline(context, callbackDeadline), envelopeId);
  assert.equal(latestWrite(await readTenantWrites(database, envelopeId), "issued")?.settled, null);
  assert.deepEqual(parties.map(invitationsTo), [0, 0]);
  assert.deepEqual(await readTenantInvitations(database, envelopeId), []);
  const failBeforeProvider = h.tenant({ email: () => { throw new Error("No mail helper yet"); } });
  await runKickoffWorker(failBeforeProvider);
  const first = (await readTenantInvitations(database, envelopeId))[0];
  assert.equal(first?.state, "failed");
  assert.deepEqual(parties.map(invitationsTo), [0, 0]);
  await Promise.all([runKickoffWorker(context), runKickoffWorker(context)]);
  assert.deepEqual(parties.map(invitationsTo), [1, 0]);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), minted);
  const delivered = (await readTenantInvitations(database, envelopeId))[0];
  assert.equal(delivered?.state, "sent");
  assert.equal(delivered?.tokenSha256, first?.tokenSha256);
  assert.deepEqual(await runKickoffWorker(context), []);
});

test("automatic kickoff waits for exact approval and leaves existing record-only agreements unchanged", async () => {
  const h = harness();
  const sender = await signUp(h, "start-approval");
  await fund(h, sender);
  const context = h.tenant();
  const presence = await senderPresence(context, sender.token);
  const source = await draftV2(h, presence, 2);
  const template = await saveTenantTemplate(context, presence, source.envelopeId, {
    name: "Automatic with approval", approvalRequired: true, roleNames: ["Supplier", "Buyer"],
  });
  const { envelopeId } = await createTenantDraftFromTemplate(context, presence, template.id, {
    title: "Fictional agreement", guests: source.parties,
  });
  const old = await draftV2(h, presence, 2);
  await recordAgreement(context, presence, old.envelopeId);
  const stranger = await signUp(h, "another-owner");
  const other = await senderPresence(context, stranger.token);
  await assert.rejects(start(context, other, envelopeId), isTenantError("not_found"));
  await assert.rejects(start(context, presence, old.envelopeId), /was recorded separately/i);
  assert.equal((await start(context, presence, envelopeId)).sent, undefined);
  await runKickoffWorker(context);
  assert.deepEqual(source.parties.map(invitationsTo), [0, 0]);
  assert.deepEqual(old.parties.map(invitationsTo), [0, 0]);
  await assert.rejects(sendAgreement(context, presence, envelopeId, { confirm: true }), /saved|approved/);

  h.standIn.pendingReads = 80;
  const approval = await runAgreementAction(context, presence, envelopeId, {
    action: "approve", confirm: true,
  }, kickoffMeta);
  assert.equal(approval.sent, undefined);
  assert.deepEqual(source.parties.map(invitationsTo), [0, 0]);
  for (const log of h.standIn.actionLogs.values()) log.pendingReadsLeft = 0;
  await runKickoffWorker(context);
  assert.deepEqual(source.parties.map(invitationsTo), [1, 0]);
  const mail = await sendAgreement(context, presence, old.envelopeId, { confirm: true, expiresInDays: 14 });
  assert.equal(mail.delivery, "sent");
  assert.deepEqual(old.parties.map(invitationsTo), [1, 0]);
});

test("automatic kickoff contains an invitation whose provider acknowledgement was lost", async () => {
  const h = harness();
  const sender = await signUp(h, "start-ambiguous");
  await fund(h, sender);
  const context = h.tenant();
  const presence = await senderPresence(context, sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2);
  const result = await start(h.tenant({ email: () => answerLost }), presence, envelopeId);
  assert.equal(result.sent?.delivery, "unknown");
  assert.deepEqual(parties.map(invitationsTo), [1, 0]);
  h.advance(INVITATION_LEASE_STALE_MS + 1000);
  assert.deepEqual(await runKickoffWorker(context), []);
  await runAgreementAction(context, presence, envelopeId, { action: "check" }, kickoffMeta);
  assert.deepEqual(parties.map(invitationsTo), [1, 0]);
});

test("automatic kickoff requires an exact first review and resumes matching saved terms", async () => {
  const h = harness();
  const sender = await signUp(h, "start-review");
  await fund(h, sender);
  const context = h.tenant();
  const presence = await senderPresence(context, sender.token);
  const { envelopeId, parties } = await draftV2(h, presence, 2);
  const kickoff = { confirm: true, expiresInDays: 7 };
  const run = (body: Record<string, unknown>) =>
    runAgreementAction(context, presence, envelopeId, body, kickoffMeta);

  await assert.rejects(run({ action: "record", kickoff }), /review this exact draft/i);
  const previous = await readMainnetAgreementReview(context, presence, envelopeId);
  await database.query("UPDATE envelopes SET title = $2 WHERE id = $1", [envelopeId, "Updated during review"]);
  await assert.rejects(run({
    action: "record", kickoff, draftReviewSha256: previous.digest,
  }), /differs from the reviewed draft/i);
  assert.equal(await readTenantAgreement(database, envelopeId), null);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), 0);
  assert.deepEqual(parties.map(invitationsTo), [0, 0]);

  h.standIn.pendingReads = 80;
  assert.equal((await start(context, presence, envelopeId)).sent, undefined);
  await assert.rejects(run({
    action: "record", kickoff: { ...kickoff, expiresInDays: 14 },
  }), /saved signing terms/i);
  for (const log of h.standIn.actionLogs) log.pendingReadsLeft = 0;
  const resumed = await run({ action: "resume_kickoff", confirm: true });
  assert.equal(resumed.sent?.delivery, "sent");
  assert.equal(resumed.sent?.expiresAt, Math.floor(context.now() / 1000) + 7 * 86400);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), 1);
  assert.deepEqual(parties.map(invitationsTo), [1, 0]);
});
