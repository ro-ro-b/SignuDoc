import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { checkAgainstDual } from "../../../public/verify/tenant/record-check.js";
import { checkSeal } from "../../../public/verify/dual/lib/seal-check.js";
import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import { getWorkspaceEnvelopeDownload } from "../downloads.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { chooseWorkspaceRetention } from "../dual-workspace/retention.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import { readWorkspaceJob } from "../job-handoff/booking.ts";
import type {
  FieldPlacement,
  SigningFieldSubmission,
} from "../schemas/field.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { issueSigningLink } from "../services/signing-links.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { checkAgreement } from "./actions.ts";
import {
  ensureAuthority,
  openLiveAuthority,
  senderPresence,
  type SenderPresence,
} from "./authority.ts";
import {
  authorizeMainnetAgreementWrites,
  tenantContextFrom,
  type TenantContext,
} from "./context.ts";
import {
  authorizeMainnetOperation,
  mainnetOperationDigest,
} from "./mainnet-authority.ts";
import { deriveTenantKey } from "./crypto.ts";
import { createTenantDraft, GUEST_FIELD_PLACEMENT } from "./draft.ts";
import { readTenantDraftEditor, replaceTenantDraftFields } from "./fields.ts";
import { TenantError } from "./protocol.ts";
import {
  buildTenantRegistration,
  installCertificateSha256,
  tenantRecordDocument,
  tenantRegistry,
} from "./publish.ts";
import { dispatchStage, recordAgreement } from "./record.ts";
import { newBusinessRef, TENANT_V2_POLICY } from "./protocol.ts";
import { newSalt, readFacts, tenantV2ManifestBytes } from "./agreement.ts";
import { PRIVATE_FINGERPRINT_NATIVE_MODE } from "./private-fingerprint.ts";
import { sendAgreement } from "./send.ts";
import {
  claimTenantWrite,
  insertTenantAgreement,
  latestWrite,
  readTenantAgreement,
  readTenantWrites,
} from "./store.ts";
import { tenantAgreementList, tenantAgreementView } from "./view.ts";
import { lockContractRegister } from "../dual-contracts/lock.ts";
import { applyWorkspaceRetention } from "./retention.ts";
import { advanceTenantAgreement, runTenantWorker } from "./worker.ts";

// Tenant sending end to end, against a real Postgres. Dual is SIMULATED by
// the in-memory stand-in (src/lib/dual-workspace/stand-in.ts) and so is
// email; no test reaches a network. A workspace sender signs up, funds their
// organization from the Sandbox faucet, records one ordinary PDF on their
// own organization, sends it to two guests who each confirm a one-time code
// and consent before signing, and the install seals it. Run with
// `npm run test:db`.

const SECRET = "tenant-dbtest-secret-0123456789abcdef";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const envBefore = new Map<string, string | undefined>();
const outbox: TransactionalEmailMessage[] = [];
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-dual-tenant-"));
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

function harness(network: "sandbox" | "mainnet" = "sandbox") {
  let clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock, network });
  // The same key the app derives from DUAL_WORKSPACE_SECRET, so the sealed
  // notice address opens in the signing code as it would in production.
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
    sleep: (ms) =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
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

async function samplePdf(
  text: string | string[] = "A fictional, non-binding agreement.",
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  for (const page of typeof text === "string" ? [text] : text) {
    pdf.addPage([612, 792]).drawText(page, { font, x: 72, y: 720 });
  }

  return pdf.save();
}

const guests = () => [
  { email: `first+${randomUUID().slice(0, 8)}@example.test`, name: "Fern First" },
  { email: `second+${randomUUID().slice(0, 8)}@example.test`, name: "Sol Second" },
];

async function draft(
  h: Harness,
  presence: SenderPresence,
  people = guests(),
  text?: string,
) {
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    recordVersion: 1, // Exercise records created under the original two-guest convention.
    filename: "agreement.pdf",
    guests: people,
    pdf: await samplePdf(text),
    title: "Fictional supply agreement",
  });
  const fields = await database.query<{ email: string; id: string }>(
    `select s.email, f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );

  return {
    envelopeId,
    parties: people.map((person) => ({
      ...person,
      fields: fields.rows
        .filter((row) => row.email === person.email)
        .map((row) => row.id),
    })),
  };
}

async function sign(
  envelopeId: string,
  party: { email: string; fields: string[]; name: string },
  answers: SigningFieldSubmission[] = [],
) {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast(
      (m) => m.to === party.email && m.template === "signing_invitation",
    )?.textBody ?? "",
  )?.[1];
  let token = invited ? decodeURIComponent(invited) : null;

  if (!token) {
    const link = await issueSigningLink({ expiresInSeconds: 3600 });

    await database.query(
      `update signers set signing_token_hash = $1, signing_token_expires_at = $2 where envelope_id = $3 and email = $4 and status = 'notified'`,
      [link.tokenHash, link.exp, envelopeId, party.email],
    );
    token = link.token;
  }

  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast((m) => m.to === party.email && m.template === "signing_code")
      ?.textBody ?? "",
  )?.[0];

  await verifySignerCheck(token, { code, method: "email_code" }, { database });

  const passed = { database, verifiedMethods: ["email_code" as const] };

  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    passed,
  );

  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: [
        ...party.fields.map((fieldId) => ({
          fieldId,
          inputMethod: "typed",
          type: "signature",
          value: party.name,
        })),
        ...answers,
      ],
    },
    { ...passed, emailService, storageService },
  );
}

const statuses = async (envelopeId: string) =>
  (
    await database.query<{ status: string }>(
      `select status from signers where envelope_id = $1 order by sign_order`,
      [envelopeId],
    )
  ).rows.map((row) => row.status);

const isTenantError = (code: string) => (error: unknown) =>
  error instanceof TenantError && error.code === code;

test("Mainnet optional operation consent is exact, replayable only for that digest, and fails closed when revoked", async () => {
  const h = harness("mainnet");
  const owner = await signUp(h, "mainnet-operation-consent");
  const presence = await senderPresence(h.tenant(), owner.token);
  const scope = {
    workspaceId: presence.workspace.id,
    organizationId: owner.organizationId,
    ownerAddress: presence.workspace.walletAddress!,
    walletId: presence.workspace.walletId,
  };
  const operation = "contract-item:open";
  const intent = {
    action: "open",
    agreementId: "agreement-fixture",
    dueOn: "2030-01-01",
    kind: "obligation",
    requestId: randomUUID(),
    title: "Fictional obligation",
  };
  const digest = mainnetOperationDigest(scope, operation, intent);

  await assert.rejects(
    authorizeMainnetOperation(h.tenant(), scope, operation, intent),
    isTenantError("not_ready"),
  );
  await assert.rejects(
    authorizeMainnetOperation(h.tenant(), scope, operation, intent, {
      presence,
      digest: "0".repeat(64),
    }),
    isTenantError("conflict"),
  );

  const approved = await authorizeMainnetOperation(
    h.tenant(),
    scope,
    operation,
    intent,
    { presence, digest },
  );
  assert.deepEqual(approved.transport.mainnetOperationWrites, {
    digest,
    operation,
    organizationId: owner.organizationId,
  });

  const replay = await authorizeMainnetOperation(h.tenant(), scope, operation, intent);
  assert.deepEqual(replay.transport.mainnetOperationWrites, approved.transport.mainnetOperationWrites);
  await assert.rejects(
    authorizeMainnetOperation(h.tenant(), scope, operation, {
      ...intent,
      dueOn: "2030-01-02",
    }),
    isTenantError("not_ready"),
  );

  await database.query(
    "delete from signudoc_mainnet_operation_fee_reviews where workspace_id=$1 and organization_id=$2 and operation=$3 and review_sha256=$4",
    [scope.workspaceId, scope.organizationId, operation, digest],
  );
  await assert.rejects(
    authorizeMainnetOperation(h.tenant(), scope, operation, intent),
    isTenantError("not_ready"),
  );
});

test("Mainnet keeps only an exact production-platform authority and reconciles uncertain revocation", async () => {
  const h = harness("mainnet");
  const owner = await signUp(h, "mainnet-authority");
  const presence = await senderPresence(h.tenant(), owner.token);
  for (const scenario of [
    "confirmed",
    "wrong-platform",
    "missing-platform",
    "unconfirmed-revocation",
  ] as const) {
    const pdf = await samplePdf();
    const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
      filename: "agreement.pdf",
      guests: guests(),
      pdf,
      title: "Fictional Mainnet agreement",
      recordVersion: 2,
    });
    const businessRef = newBusinessRef();
    const manifest = tenantV2ManifestBytes(
      await readFacts(database, envelopeId),
      {
        businessRef,
        organizationId: owner.organizationId,
        routing: "ordered",
        salt: newSalt(),
      },
    );
    await insertTenantAgreement(database, {
      businessRef,
      contactSealed: null,
      envelopeId,
      manifest,
      manifestSha256: createHash("sha256").update(manifest).digest("hex"),
      nativeMode: PRIVATE_FINGERPRINT_NATIVE_MODE,
      now: h.tenant().now(),
      organizationId: owner.organizationId,
      ownerAddress: presence.workspace.walletAddress!,
      policy: TENANT_V2_POLICY,
      privateFingerprintSalt: Buffer.alloc(32, 1),
      sealKeyId: h.tenant().key.keyId,
      signerCount: 2,
      sourceSha256: createHash("sha256").update(pdf).digest("hex"),
      templateName: randomUUID(),
      walletId: presence.workspace.walletId,
      workspaceId: presence.workspace.id,
    });
    const agreement = (await readTenantAgreement(database, envelopeId))!;
    const transport = {
      ...h.tenant().transport,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (
          scenario === "unconfirmed-revocation" &&
          request.method === "DELETE"
        )
          return Response.json({}, { status: 503 });
        const result = await h.standIn.fetch(request);
        if (
          scenario === "confirmed" ||
          request.method !== "GET" ||
          url.pathname !== "/api-keys"
        )
          return result;
        const list = (await result.json()) as { keys: { platform?: string }[] };
        for (const key of list.keys) {
          if (scenario === "missing-platform") delete key.platform;
          else key.platform = "sandbox";
        }
        return Response.json(list);
      },
    };
    const context = authorizeMainnetAgreementWrites(h.tenant({ transport }), owner.organizationId);
    const ensure = () =>
      ensureAuthority(context, presence, agreement, {
        deadlineMs: context.now() + 86_400_000,
      });
    if (scenario === "confirmed") {
      const kept = await ensure();
      assert.ok(kept.authoritySealed);
      const receipt = (await readTenantWrites(database, envelopeId)).find(
        (write) => write.step === "authority",
      );
      assert.equal(receipt?.settled, "confirmed");
      assert.equal(receipt?.facts?.platform, "production");
    } else {
      await assert.rejects(
        ensure,
        scenario === "unconfirmed-revocation"
          ? /awaiting confirmation/
          : /did not pass verification/,
      );
      assert.equal(
        (await readTenantAgreement(database, envelopeId))?.authoritySealed,
        null,
      );
      if (scenario === "unconfirmed-revocation") {
        const writes = await readTenantWrites(database, envelopeId);
        assert.equal(
          writes.find((write) => write.step === "authority")?.settled,
          null,
        );
      }
    }
  }
  assert.equal(
    h.standIn.requests.filter((request) => request.plane === "sandbox").length,
    0,
  );
});

/** Drafts, records and sends one agreement from a signed-in, funded sender. */
async function sendDraft(h: Harness, presence: SenderPresence, text?: string) {
  const { envelopeId, parties } = await draft(h, presence, undefined, text);

  await recordAgreement(h.tenant(), presence, envelopeId);
  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  return { envelopeId, parties };
}

/** Records and sends one agreement, and counts the updates sent to its object. */
async function sentAgreement(h: Harness, label: string) {
  const sender = await signUp(h, label);

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await sendDraft(h, presence);
  const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;
  const updates = (by: "key" | "session") =>
    h.standIn.requests.filter(
      (request) =>
        request.plane === "sandbox" &&
        request.method === "POST" &&
        request.path === "/ebus/execute" &&
        (by === "key" ? request.apiKey !== null : request.authorization !== null) &&
        JSON.stringify(request.body).includes(objectId),
    ).length;

  return { envelopeId, parties, presence, sender, updates };
}

type PublishedRecord = Record<string, unknown> & {
  final_sha256: string;
  policy?: string;
  provenance: string;
  stages: Array<{ nonce: number; state_change_id: string | null }>;
};

/** Dual Sandbox's public routes, as the browser verifier reads them, answered by the stand-in. */
function asDual(h: Harness, paths: string[] = []) {
  return async (href: string) => {
    const url = new URL(href);

    paths.push(url.pathname);

    const response = await h.standIn.fetch(
      `${h.standIn.bases.sandbox}${url.pathname}${url.search}`,
    );

    return { json: (await response.json()) as unknown, status: response.status };
  };
}

/** The browser verifier, run here against the stand-in as Dual Sandbox. */
function verifyPublished(
  h: Harness,
  record: PublishedRecord,
  fileSha256: string,
  paths: string[] = [],
) {
  return checkAgainstDual({
    fileSha256,
    getJson: asDual(h, paths),
    record: { ...record, dual_origin: "https://api-sandbox.dual.network" },
  });
}

/**
 * Both guests of a sent agreement sign; it is moved on and released. Its
 * published record and the SHA-256 of its sealed PDF.
 */
async function complete(
  h: Harness,
  presence: SenderPresence,
  sent: Awaited<ReturnType<typeof sendDraft>>,
  secondAnswers: SigningFieldSubmission[] = [],
) {
  const { envelopeId, parties } = sent;

  await sign(envelopeId, parties[0]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified"]);
  await sign(envelopeId, parties[1]!, secondAnswers);

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  const agreement = (await readTenantAgreement(database, envelopeId))!;

  assert.ok(agreement.completionReleasedAt, "released");

  const signed = await getWorkspaceEnvelopeDownload(
    presence.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const finalSha256 = createHash("sha256")
    .update((await storageService.getObject(signed.key)).body)
    .digest("hex");
  const record = JSON.parse(
    (await tenantRecordDocument(database, agreement.businessRef))!,
  ) as PublishedRecord;

  return { agreement, finalSha256, record };
}

const STRANGER = `0x${"9".repeat(40)}`;
const STAGES = ["issued", "first_signed", "second_signed", "completed"] as const;

// As live Sandbox answered: every action run with the agreement's key is
// refused. Its message carries text that must never be kept or shown.
function refuseTheKey(h: Harness) {
  h.standIn.inject(
    { credential: "key", method: "POST", path: /^\/ebus\/execute$/, plane: "sandbox" },
    {
      body: { code: 3, message: "nonce rejected for sk_sandbox_never-keep-this" },
      status: 400,
    },
    { times: 100 },
  );
}

test("a funded workspace sends one PDF to two email-code guests, records every step on its own Dual object, and anyone can verify the sealed PDF", async () => {
  const h = harness();
  const sender = await signUp(h, "tenant");
  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draft(h, presence);

  // A workspace's envelope is no local account's: user_id is empty.
  const owner = await database.query<{ userId: string | null; workspaceId: string }>(
    `select user_id as "userId", workspace_id as "workspaceId" from envelopes where id = $1`,
    [envelopeId],
  );

  assert.equal(owner.rows[0]?.userId, null);
  assert.equal(owner.rows[0]?.workspaceId, presence.workspace.id);

  // Unfunded: nothing at all is written to Dual.
  await assert.rejects(
    recordAgreement(h.tenant(), presence, envelopeId),
    isTenantError("not_ready"),
  );
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 0);

  // Not recorded: nothing is sent.
  await assert.rejects(
    sendAgreement(h.tenant(), presence, envelopeId, { confirm: true }),
    isTenantError("not_ready"),
  );

  await fund(h, sender);

  // Record: the template, then the mint, whose answer is lost after Dual
  // made it. It is settled by its explicit action number, never re-sent.
  h.standIn.inject(
    { method: "POST", path: /^\/ebus\/execute$/, plane: "sandbox" },
    "network",
    { afterProcessing: true },
  );

  const recorded = await recordAgreement(h.tenant(), presence, envelopeId);

  assert.equal(recorded.issued, "confirmed");
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 1);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), 1);

  // Pressing it again does nothing twice.
  await recordAgreement(h.tenant(), presence, envelopeId);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 1);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), 1);

  let agreement = (await readTenantAgreement(database, envelopeId))!;
  const template = h.standIn.richTemplates.get(agreement.templateId!)!;

  // The template lives in the sender's own organization, made by the
  // sender's own account: one object, a private mint, and an update with no
  // access of its own, under Dual's owner rule (the agreement's policy).
  assert.equal(agreement.policy, "owner-update-v1");
  assert.equal(template.orgId, sender.organizationId);
  assert.equal(template.owner.toLowerCase(), agreement.ownerAddress);
  assert.equal(template.maxSupply, 1);
  assert.deepEqual(template.actions, [
    { access: { type: "private" }, name: "mint" },
    { name: "update" },
  ]);
  assert.match(agreement.templateSha256 ?? "", /^[0-9a-f]{64}$/);

  // The object is the sender's, and holds digests only.
  const object = h.standIn.smartObjects.get(agreement.objectId!)!;

  assert.equal(object.owner.toLowerCase(), agreement.ownerAddress);
  assert.equal(object.custom.organization_id, sender.organizationId);

  for (const value of Object.values(object.custom)) {
    assert.ok(
      typeof value === "string" && !value.includes("@") && !/Fern|Sol|Fictional/.test(value),
      "no name, address or title on Dual",
    );
  }

  // Send: the agreement's key is made with one permission, sealed here,
  // and read back from Dual before anything goes out.
  const sent = await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  assert.equal(sent.notifiedGuest, "Fern First");

  const keys = h.standIn.liveApiKeys();

  assert.equal(keys.length, 1);
  assert.deepEqual(keys[0]!.permissions, [
    {
      crud: { create: true, delete: false, read: false, update: false },
      resource: "ebus.actions",
    },
  ]);

  agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.authoritySealed);
  assert.equal(agreement.authorityKeyId, keys[0]!.id);
  assert.ok(
    !agreement.authoritySealed.toString("latin1").includes("sk_sandbox_"),
    "the key is never stored as text",
  );

  // The guests receive invitations from the organization, not an address.
  const invitation = outbox.findLast((m) => m.to === parties[0]!.email)!;

  assert.match(invitation.subject, /tenant Studio/);

  // The first guest signs; the second is held until Dual shows it.
  await sign(envelopeId, parties[0]!);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);

  // The worker needs no session: the agreement's own key records the
  // signature on the sender's object, it is read back, the second guest is
  // invited.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified"]);

  const firstUpdate = h.standIn.actionLogs.at(-1)!;

  assert.equal(firstUpdate.name, "update");
  assert.equal(firstUpdate.account.toLowerCase(), agreement.ownerAddress);

  // The second guest signs. The install seals the PDF at once, but nothing
  // is handed out until Dual confirms the completion; meanwhile Dual is
  // slow to settle.
  h.standIn.pendingReads = 50;
  await sign(envelopeId, parties[1]!);
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await assert.rejects(
    getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", {
      database,
    }),
    /released once its completion is confirmed on Dual/,
  );

  const settling = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );

  assert.equal(settling.record?.released.completion, false);

  // Dual settles; checking again sends nothing twice and finishes.
  for (const log of h.standIn.actionLogs) {
    log.pendingReadsLeft = 0;
  }

  h.standIn.pendingReads = 0;

  for (let round = 0; round < 3; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  const writes = await readTenantWrites(database, envelopeId);

  for (const stage of ["issued", "first_signed", "second_signed", "completed"]) {
    const attempts = writes.filter((write) => write.step === stage);

    assert.equal(attempts.length, 1, `${stage} was sent once`);
    assert.equal(attempts[0]!.settled, "confirmed");
  }

  agreement = (await readTenantAgreement(database, envelopeId))!;
  assert.ok(agreement.completionReleasedAt);
  assert.ok(agreement.completionEmailsSentAt);
  assert.equal(agreement.authoritySealed, null, "the key is cleared at the end");

  const signed = await getWorkspaceEnvelopeDownload(
    presence.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const sealedPdf = (await storageService.getObject(signed.key)).body;
  const finalSha256 = createHash("sha256").update(sealedPdf).digest("hex");

  // Everyone got their copy, the sender included (at the address sealed
  // with the agreement).
  for (const person of [...parties.map((party) => party.email), sender.email]) {
    assert.ok(
      outbox.some(
        (message) =>
          message.to === person && message.template === "completion_notification",
      ),
      `${person} was told`,
    );
  }

  // The public register: digests and identifiers, never a name, an
  // address or a title.
  const registry = await tenantRegistry(database);
  const recordText = await tenantRecordDocument(database, agreement.businessRef);

  assert.ok(recordText);
  assert.match(registry, new RegExp(agreement.businessRef));

  for (const text of [registry, recordText]) {
    assert.ok(!text.includes("@"), "no email address is public");
    assert.ok(!/Fern|Sol|Fictional|tenant Studio/.test(text), "no name or title is public");
  }

  const record = JSON.parse(recordText) as Record<string, unknown> & {
    final_sha256: string;
    seal: { certificate_sha256: string };
  };

  assert.equal(record.final_sha256, finalSha256);
  assert.equal(record.organization_id, sender.organizationId);
  assert.equal(record.policy, "owner-update-v1");
  assert.equal(
    record.seal.certificate_sha256,
    await installCertificateSha256(database),
  );

  // The browser verifier, run here: the existing installation seal holds
  // on the downloaded file...
  const seal = await checkSeal({
    bytes: new Uint8Array(sealedPdf),
    pinSha256: record.seal.certificate_sha256,
  });

  assert.equal(seal.verdict, "SEAL_VALID_PINNED", JSON.stringify(seal.checks));

  // ...and Dual (the stand-in, as Dual Sandbox) shows exactly the record.
  const asDual = async (href: string) => {
    const url = new URL(href);
    const response = await h.standIn.fetch(
      `${h.standIn.bases.sandbox}${url.pathname}${url.search}`,
    );

    return { json: (await response.json()) as unknown, status: response.status };
  };
  const dual = await checkAgainstDual({
    fileSha256: finalSha256,
    getJson: asDual,
    record: { ...record, dual_origin: "https://api-sandbox.dual.network" },
  });

  assert.equal(dual.outcome, "pass", JSON.stringify(dual.checks));
  assert.equal(dual.checks.find((item) => item.id === "history")?.status, "pass");

  // Any other file fails.
  const other = await checkAgainstDual({
    fileSha256: "0".repeat(64),
    getJson: asDual,
    record: { ...record, dual_origin: "https://api-sandbox.dual.network" },
  });

  assert.equal(other.outcome, "fail");

  // The cleared key is revoked at Dual the next time the sender is here.
  assert.equal(h.standIn.liveApiKeys().length, 1);
  await checkAgreement(h.tenant(), await senderPresence(h.tenant(), sender.token), envelopeId);
  assert.equal(h.standIn.liveApiKeys().length, 0);
  assert.ok((await readTenantAgreement(database, envelopeId))!.authorityRevokedAt);
});

test("workspaces are isolated, and the app fails closed on a stale key, a changed object and an unproved account", async () => {
  const h = harness();
  const alice = await signUp(h, "alice");
  const bob = await signUp(h, "bob");

  await fund(h, alice);
  await fund(h, bob);

  const alicePresence = await senderPresence(h.tenant(), alice.token);
  const bobPresence = await senderPresence(h.tenant(), bob.token);
  const { envelopeId, parties } = await draft(h, alicePresence);

  // Another workspace's agreement reads as not found, and cannot be acted on.
  await assert.rejects(
    tenantAgreementView(database, bobPresence.workspace.id, envelopeId, Date.now()),
    isTenantError("not_found"),
  );
  await assert.rejects(
    recordAgreement(h.tenant(), bobPresence, envelopeId),
    isTenantError("not_found"),
  );
  await assert.rejects(
    getWorkspaceEnvelopeDownload(bobPresence.workspace.id, envelopeId, "signed", {
      database,
    }),
    /not found/,
  );

  // A local account's query never sees a workspace's envelope.
  const local = await database.query(
    `select 1 from envelopes where id = $1 and user_id is not null`,
    [envelopeId],
  );

  assert.equal(local.rowCount, 0);

  // An account Dual does not sign for is never recorded for.
  h.standIn.custody = "self-custodial";
  await assert.rejects(
    recordAgreement(h.tenant(), alicePresence, envelopeId),
    isTenantError("identity_unproved"),
  );
  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 0);
  h.standIn.custody = "custodial";

  await recordAgreement(h.tenant(), alicePresence, envelopeId);

  // The key's creation answer is lost: that key is revoked (its secret can
  // never be had), and the next attempt makes a new one under a new name.
  h.standIn.inject(
    { method: "POST", path: /^\/api-keys$/, plane: "sandbox" },
    "network",
    { afterProcessing: true },
  );
  await assert.rejects(
    sendAgreement(h.tenant(), alicePresence, envelopeId, { confirm: true }),
    isTenantError("dual_uncertain"),
  );
  assert.equal(h.standIn.liveApiKeys().length, 0);
  await sendAgreement(h.tenant(), alicePresence, envelopeId, { confirm: true });
  assert.equal(h.standIn.liveApiKeys().length, 1);
  assert.match(h.standIn.liveApiKeys()[0]!.name, /-2$/);

  await sign(envelopeId, parties[0]!);

  // The workspace secret rotated: the sealed key no longer opens. The
  // worker writes nothing and holds the second guest.
  const executesBefore = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const rotated = h.tenant({
    key: deriveTenantKey(
      deriveWorkspaceKey("dedicated:a-rotated-secret-of-32-characters").key,
    ),
  });

  await assert.rejects(
    advanceTenantAgreement(rotated, envelopeId),
    isTenantError("authority_unavailable"),
  );
  assert.equal(
    h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    executesBefore,
  );
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);

  // Someone changed the object behind the app's back: the stage is not sent.
  const agreement = (await readTenantAgreement(database, envelopeId))!;

  h.standIn.tamperObject(agreement.objectId!, { stage: "completed" });
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(
    h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    executesBefore,
  );
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
  assert.match(
    (await readTenantAgreement(database, envelopeId))!.releaseProblem ?? "",
    /not sent/,
  );

  // Put back as it was, the record goes on with the sender present to renew
  // the key the rotation made unusable; it is written exactly once.
  h.standIn.tamperObject(agreement.objectId!, { stage: "issued" });
  await checkAgreement(
    rotated,
    await senderPresence(rotated, alice.token),
    envelopeId,
  );
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified"]);
  assert.equal(
    h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    executesBefore + 1,
  );

  // The old key was revoked when it was replaced; the new one is live.
  const live = h.standIn.liveApiKeys();

  assert.equal(live.length, 1);
  assert.match(live[0]!.name, /-3$/);
});

test("a stage Dual refuses the agreement's key for (HTTP 400) is held: nothing sends it again, the signed-in owner submits it once with their own session, and the key is revoked at the end", async () => {
  const h = harness();
  const { envelopeId, parties, presence, sender, updates } = await sentAgreement(
    h,
    "rescue",
  );

  refuseTheKey(h);

  // The first guest signs; the key's one update is refused.
  await sign(envelopeId, parties[0]!);
  await assert.rejects(
    advanceTenantAgreement(h.tenant(), envelopeId),
    isTenantError("dual_refused"),
  );
  assert.equal(updates("key"), 1);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);

  // Held: the worker, the cron and the page's polling only read from here.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await runTenantWorker(h.tenant(), 50);
  await checkAgreement(h.tenant(), presence, envelopeId);
  assert.equal(updates("key"), 1);
  assert.equal(updates("session"), 0);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);

  // The page asks the owner rather than showing it as on its way, and says
  // why in this app's own words; Dual's message is kept nowhere.
  const held = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );
  const heldStage = held.record!.stages.find((stage) => stage.stage === "first_signed")!;

  assert.equal(held.next.step, "action_needed");
  assert.equal(heldStage.state, "action_needed");
  assert.match(
    heldStage.problem ?? "",
    /agreement's key: HTTP 400, code 3 .*action number/,
  );
  assert.ok(!JSON.stringify(held).includes("never-keep-this"));
  assert.ok(
    !JSON.stringify(await readTenantWrites(database, envelopeId)).includes(
      "never-keep-this",
    ),
  );
  assert.equal(
    (await tenantAgreementList(database, presence.workspace.id, Date.now())).find(
      (item) => item.id === envelopeId,
    )?.held,
    "key",
  );

  // The owner presses Check now: proved afresh as the account the object
  // was minted by, exactly the refused stage goes once, with their session.
  const owner = await senderPresence(h.tenant(), sender.token);

  await checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true });
  assert.equal(updates("session"), 1);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified"]);

  const firstAttempts = (await readTenantWrites(database, envelopeId)).filter(
    (write) => write.step === "first_signed",
  );

  assert.deepEqual(
    firstAttempts.map(
      (write) => `${write.credential}:${write.dispatch}:${String(write.settled)}`,
    ),
    ["authority:rejected:not_applied", "session:accepted:confirmed"],
  );
  assert.deepEqual(firstAttempts[1]!.snapshot, firstAttempts[0]!.snapshot);

  // Pressing it again sends nothing more.
  await checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true });
  assert.equal(updates("session"), 1);

  // The second guest signs: their stage, then the completion, are each
  // refused with the key once and submitted by the owner once.
  await sign(envelopeId, parties[1]!);
  await assert.rejects(
    advanceTenantAgreement(h.tenant(), envelopeId),
    isTenantError("dual_refused"),
  );
  await assert.rejects(
    checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true }),
    isTenantError("dual_refused"),
  );
  await checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true });
  assert.equal(updates("key"), 3);
  assert.equal(updates("session"), 3);

  const writes = await readTenantWrites(database, envelopeId);

  for (const stage of ["first_signed", "second_signed", "completed"]) {
    const attempts = writes.filter((write) => write.step === stage);

    assert.equal(attempts.length, 2, `${stage}: the key once, the owner once`);
    assert.equal(attempts[1]!.credential, "session");
    assert.equal(attempts[1]!.settled, "confirmed");
  }

  // Released as usual, and the key is gone: cleared here at the end and,
  // the owner being signed in, revoked at Dual.
  const agreement = (await readTenantAgreement(database, envelopeId))!;

  assert.ok(agreement.completionReleasedAt);
  assert.ok(agreement.completionEmailsSentAt);
  assert.equal(agreement.authoritySealed, null);
  assert.ok(agreement.authorityRevokedAt);
  assert.equal(h.standIn.liveApiKeys().length, 0);

  // Anyone can still verify the sealed PDF against the record on Dual.
  const signed = await getWorkspaceEnvelopeDownload(
    presence.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const record = JSON.parse(
    (await tenantRecordDocument(database, agreement.businessRef))!,
  ) as Record<string, unknown>;
  const dual = await checkAgainstDual({
    fileSha256: createHash("sha256")
      .update((await storageService.getObject(signed.key)).body)
      .digest("hex"),
    getJson: async (href: string) => {
      const url = new URL(href);
      const response = await h.standIn.fetch(
        `${h.standIn.bases.sandbox}${url.pathname}${url.search}`,
      );

      return { json: (await response.json()) as unknown, status: response.status };
    },
    record: { ...record, dual_origin: "https://api-sandbox.dual.network" },
  });

  assert.equal(dual.outcome, "pass", JSON.stringify(dual.checks));
});

test("a stage Dual refuses the owner's own session for too is held for diagnosis: nothing sends it again", async () => {
  const h = harness();
  const { envelopeId, parties, presence, sender, updates } = await sentAgreement(
    h,
    "held",
  );

  refuseTheKey(h);
  await sign(envelopeId, parties[0]!);
  await assert.rejects(
    advanceTenantAgreement(h.tenant(), envelopeId),
    isTenantError("dual_refused"),
  );

  // The owner's own submission is refused for good too.
  h.standIn.inject(
    { credential: "session", method: "POST", path: /^\/ebus\/execute$/, plane: "sandbox" },
    { body: { code: 3, message: "custom field rejected" }, status: 400 },
    { times: 100 },
  );

  const owner = await senderPresence(h.tenant(), sender.token);

  await assert.rejects(
    checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true }),
    isTenantError("dual_refused"),
  );
  assert.equal(updates("key"), 1);
  assert.equal(updates("session"), 1);

  // Neither the owner pressing again, nor the worker, sends anything.
  await checkAgreement(h.tenant(), owner, envelopeId, { submitHeld: true });
  await advanceTenantAgreement(h.tenant(), envelopeId);
  assert.equal(updates("key"), 1);
  assert.equal(updates("session"), 1);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);

  const view = await tenantAgreementView(
    database,
    presence.workspace.id,
    envelopeId,
    Date.now(),
  );
  const stage = view.record!.stages.find((entry) => entry.stage === "first_signed")!;

  assert.equal(view.next.step, "problem");
  assert.equal(stage.state, "problem");
  assert.equal(stage.held, "owner");
  assert.match(stage.problem ?? "", /your own session: HTTP 400, code 3 .*data sent/);
  assert.match(view.next.detail, /needs investigating/);
  assert.ok(!JSON.stringify(view).includes("custom field rejected"));
});

test("one freshly funded workspace sends two agreements back to back under Dual's owner rule: each its own template, object and verified proof", async () => {
  const h = harness();
  const sender = await signUp(h, "repeat");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const results: Array<
    Awaited<ReturnType<typeof sendDraft>> & Awaited<ReturnType<typeof complete>>
  > = [];

  // Dual refuses an explicit private update, as live Sandbox did: the owner
  // rule is what lets these through.
  assert.equal(h.standIn.refuseExplicitPrivateUpdate, true);

  for (let round = 0; round < 2; round += 1) {
    // Two different documents: the same one, signed by the same names within
    // the same second, could seal to the very same bytes.
    const sent = await sendDraft(
      h,
      presence,
      `A fictional, non-binding agreement, number ${String(round + 1)} of two.`,
    );

    results.push({ ...sent, ...(await complete(h, presence, sent)) });
  }

  for (const result of results) {
    const { agreement, finalSha256, record } = result;

    assert.equal(agreement.policy, "owner-update-v1");
    assert.equal(record.policy, "owner-update-v1");
    assert.deepEqual(h.standIn.richTemplates.get(agreement.templateId!)!.actions, [
      { access: { type: "private" }, name: "mint" },
      { name: "update" },
    ]);

    // The object's whole history: its mint and three updates, by the
    // sender's account, each the state change the record names.
    const history = h.standIn.smartObjects.get(agreement.objectId!)!.history;

    assert.deepEqual(
      history.map((row) => row.action_name),
      ["mint", "update", "update", "update"],
    );
    assert.deepEqual(
      history.map((row) => row.id),
      record.stages.map((stage) => stage.state_change_id),
    );

    // Each stage was sent once, and the browser verifies the sealed PDF,
    // the history included.
    const writes = await readTenantWrites(database, result.envelopeId);

    for (const stage of STAGES) {
      assert.equal(writes.filter((write) => write.step === stage).length, 1, stage);
    }

    const dual = await verifyPublished(h, record, finalSha256);

    assert.equal(dual.outcome, "pass", JSON.stringify(dual.checks));
    assert.equal(dual.checks.find((item) => item.id === "history")?.status, "pass");
  }

  const [one, two] = [results[0]!, results[1]!];

  // Separate records: two templates, two objects, two references, two files.
  assert.notEqual(one.agreement.templateId, two.agreement.templateId);
  assert.notEqual(one.agreement.objectId, two.agreement.objectId);
  assert.notEqual(one.agreement.businessRef, two.agreement.businessRef);
  assert.notEqual(one.finalSha256, two.finalSha256);

  // The same account wrote both, one after the other.
  assert.ok(two.record.stages[0]!.nonce > one.record.stages[3]!.nonce);

  // One proof does not verify the other's file.
  assert.equal((await verifyPublished(h, one.record, two.finalSha256)).outcome, "fail");

  const registry = await tenantRegistry(database);

  for (const { agreement } of results) {
    assert.match(registry, new RegExp(agreement.businessRef));
  }

  // A permit granted on the first object afterwards is one more change: its
  // record no longer verifies. The second is untouched.
  h.standIn.issuePermit(one.agreement.objectId!, STRANGER);

  const permitted = await verifyPublished(h, one.record, one.finalSha256);

  assert.equal(permitted.outcome, "fail");
  assert.equal(permitted.checks.find((item) => item.id === "history")?.status, "fail");
  assert.equal((await verifyPublished(h, two.record, two.finalSha256)).outcome, "pass");
});

test("an owner-rule stage is never sent while the object shows a change this app did not make: a permit before the prepare, or racing it to the account's number", async () => {
  // A permit the owner account grants just as Dual prepares the first
  // guest's update: it takes the account's number first, and the check made
  // after the prepare sees it. Nothing is journalled or sent.
  {
    const h = harness();
    const { envelopeId, parties, updates } = await sentAgreement(h, "permit");
    const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;
    let raced = false;

    await sign(envelopeId, parties[0]!);
    h.standIn.beforeRequest = (request) => {
      if (!raced && request.path === "/ebus/prepare" && request.apiKey !== null) {
        raced = true;
        h.standIn.issuePermit(objectId, STRANGER);
      }
    };
    await advanceTenantAgreement(h.tenant(), envelopeId);
    h.standIn.beforeRequest = null;

    assert.ok(raced);
    assert.equal(updates("key"), 0);
    assert.equal(
      latestWrite(await readTenantWrites(database, envelopeId), "first_signed"),
      null,
    );
    assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
    assert.match(
      (await readTenantAgreement(database, envelopeId))!.releaseProblem ?? "",
      /^first_signed not sent: object: its state_hash/,
    );

    // Later runs read the same and send nothing.
    await advanceTenantAgreement(h.tenant(), envelopeId);
    await runTenantWorker(h.tenant(), 50);
    assert.equal(updates("key"), 0);
    assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
  }

  // A permit granted after that check, before the update reaches Dual: it
  // took the very number the update was prepared at, so Dual cannot run the
  // update. Nothing changed on the object but the permit, and nothing is
  // sent again while it is there.
  {
    const h = harness();
    const { envelopeId, parties, updates } = await sentAgreement(h, "racing");
    const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;
    let raced = false;

    await sign(envelopeId, parties[0]!);
    h.standIn.beforeRequest = (request) => {
      if (!raced && request.path === "/ebus/execute" && request.apiKey !== null) {
        raced = true;
        h.standIn.issuePermit(objectId, STRANGER);
      }
    };
    await assert.rejects(
      advanceTenantAgreement(h.tenant(), envelopeId),
      isTenantError("dual_unavailable"),
    );
    h.standIn.beforeRequest = null;

    const object = h.standIn.smartObjects.get(objectId)!;

    assert.equal(updates("key"), 1);
    assert.equal(object.custom.stage, "issued");
    assert.deepEqual(
      object.history.map((row) => row.action_name),
      ["mint", "permit"],
    );
    assert.deepEqual(
      (await readTenantWrites(database, envelopeId))
        .filter((write) => write.step === "first_signed")
        .map((write) => `${write.dispatch}:${String(write.settled)}`),
      ["rejected:not_applied"],
    );

    await advanceTenantAgreement(h.tenant(), envelopeId);
    assert.equal(updates("key"), 1);
    assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
    assert.match(
      (await readTenantAgreement(database, envelopeId))!.releaseProblem ?? "",
      /first_signed not sent/,
    );
  }
});

test("nothing is released on an owner-rule stage that a change followed: the second guest waits, also when a later run picks the confirmed stage up", async () => {
  const h = harness();
  const { envelopeId, parties, updates } = await sentAgreement(h, "transfer");
  const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;
  let moved = false;
  // The owner account transfers the object away the moment the app has
  // confirmed the first guest's update, before the second guest's turn.
  const watched = afterStatement(
    database,
    (text, values) =>
      text.includes("SET settled = 'confirmed'") && values[1] === "first_signed",
    async () => {
      if (!moved) {
        moved = true;
        h.standIn.transferObject(objectId, STRANGER);
      }
    },
  );

  await sign(envelopeId, parties[0]!);
  await advanceTenantAgreement(h.tenant({ database: watched }), envelopeId);

  assert.ok(moved);
  assert.equal(updates("key"), 1);
  assert.equal(
    latestWrite(await readTenantWrites(database, envelopeId), "first_signed")?.settled,
    "confirmed",
  );
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
  assert.ok(
    !outbox.some(
      (message) =>
        message.to === parties[1]!.email && message.template === "signing_invitation",
    ),
    "the second guest is not invited",
  );

  const agreement = (await readTenantAgreement(database, envelopeId))!;

  assert.equal(agreement.secondReleasedAt, null);
  assert.match(
    agreement.releaseProblem ?? "",
    /^first_signed not released: object: it is not owned by the sender's own account/,
  );

  // Picked up again later: still read afresh, still not released.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await runTenantWorker(h.tenant(), 50);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
  assert.equal(updates("key"), 1);
});

test("an owner-rule update whose answer is lost is settled by reading: sent once, and its journal entry is the one that stands", async () => {
  const h = harness();
  const { envelopeId, parties, updates } = await sentAgreement(h, "lost");
  const objectId = (await readTenantAgreement(database, envelopeId))!.objectId!;

  await sign(envelopeId, parties[0]!);
  h.standIn.inject(
    { credential: "key", method: "POST", path: /^\/ebus\/execute$/, plane: "sandbox" },
    "network",
    { afterProcessing: true },
  );
  await advanceTenantAgreement(h.tenant(), envelopeId);

  assert.equal(updates("key"), 1);
  assert.deepEqual(await statuses(envelopeId), ["signed", "notified"]);

  const attempts = (await readTenantWrites(database, envelopeId)).filter(
    (write) => write.step === "first_signed",
  );
  const history = h.standIn.smartObjects.get(objectId)!.history;

  assert.deepEqual(
    attempts.map((write) => `${String(write.attempt)}:${write.dispatch}:${String(write.settled)}`),
    ["1:uncertain:confirmed"],
  );
  assert.equal(attempts[0]!.resultId, history[1]!.action_id);
  assert.equal(attempts[0]!.facts?.state_change_id, history[1]!.id);
  assert.equal(attempts[0]!.facts?.object_nonce, 2);

  // Nothing more is sent for it, however often the agreement is moved on.
  await advanceTenantAgreement(h.tenant(), envelopeId);
  await runTenantWorker(h.tenant(), 50);
  assert.equal(updates("key"), 1);
});

test("a worker acting on what it read before a stage was confirmed never sends that stage again", async () => {
  const h = harness();
  const { envelopeId, parties, updates } = await sentAgreement(h, "stale");

  await sign(envelopeId, parties[0]!);

  // A second worker read the agreement now, and acts only after the first
  // has confirmed the stage.
  const stale = (await readTenantAgreement(database, envelopeId))!;

  await advanceTenantAgreement(h.tenant(), envelopeId);

  const confirmed = latestWrite(
    await readTenantWrites(database, envelopeId),
    "first_signed",
  )!;

  assert.equal(confirmed.settled, "confirmed");
  assert.equal(updates("key"), 1);

  const sent = await dispatchStage(h.tenant(), stale, {
    credential: {
      kind: "authority",
      organizationId: stale.organizationId,
      secret: openLiveAuthority(h.tenant(), stale).secret,
    },
    snapshot: confirmed.snapshot!,
    stage: "first_signed",
  });

  assert.equal(sent, "busy");
  assert.equal(updates("key"), 1);
  assert.equal(
    (await readTenantWrites(database, envelopeId)).filter(
      (write) => write.step === "first_signed",
    ).length,
    1,
  );

  // An attempt opened in the very instant the other was confirmed is never
  // claimed, and the confirmed one still stands for the stage.
  await database.query(
    `insert into dual_tenant_writes (envelope_id, step, attempt, credential, request_sha256, dispatch, created_at, updated_at)
     values ($1, 'first_signed', 9, 'authority', $2, 'none', 1, 1)`,
    [envelopeId, "0".repeat(64)],
  );
  assert.equal(
    await claimTenantWrite(
      database,
      { attempt: 9, envelopeId, step: "first_signed" },
      Date.now(),
    ),
    false,
  );
  assert.equal(
    latestWrite(await readTenantWrites(database, envelopeId), "first_signed")?.attempt,
    confirmed.attempt,
  );

  // The agreement goes on to the end as usual.
  await sign(envelopeId, parties[1]!);

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  assert.ok((await readTenantAgreement(database, envelopeId))!.completionReleasedAt);
  assert.equal(updates("key"), 3);
});

test("a legacy agreement keeps the release before's template, digest, checks and published record", async () => {
  const h = harness();

  // As the stand-in answered before live Sandbox showed otherwise.
  h.standIn.refuseExplicitPrivateUpdate = false;

  const sender = await signUp(h, "legacy");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId, parties } = await draft(h, presence);
  // Recorded as the release before recorded it: the row takes the column's
  // default (set inside the transaction that stores it).
  const asBefore = afterStatement(
    database,
    (text) => text.includes("INSERT INTO dual_tenant_agreements"),
    async (ranOn) => {
      await ranOn.query(
        `update dual_tenant_agreements set policy = default where envelope_id = $1`,
        [envelopeId],
      );
    },
  );

  await recordAgreement(h.tenant({ database: asBefore }), presence, envelopeId);

  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const template = h.standIn.richTemplates.get(agreement.templateId!)!;

  assert.equal(agreement.policy, "legacy");
  assert.deepEqual(template.actions, [
    { access: { type: "private" }, name: "mint" },
    { access: { type: "private" }, name: "update" },
  ]);
  // Its digest, exactly as the release before computed it.
  assert.equal(
    agreement.templateSha256,
    createHash("sha256")
      .update(
        canonicalJson({
          actions: [
            { access: "private", name: "mint" },
            { access: "private", name: "update" },
          ],
          custom: template.custom,
          id: template.id,
          max_supply: 1,
          name: template.name,
          owner: template.owner.toLowerCase(),
          public_custom: [...template.publicCustom].sort(),
        }),
      )
      .digest("hex"),
  );

  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  const { finalSha256, record } = await complete(h, presence, { envelopeId, parties });

  // Never an object history read, by the app or the verifier, and the
  // record is the release before's: no policy.
  const paths: string[] = [];
  const dual = await verifyPublished(h, record, finalSha256, paths);

  assert.equal(
    h.standIn.requests.filter((request) => request.path.endsWith("/state-changes")).length,
    0,
  );
  assert.ok(!Object.hasOwn(record, "policy"));
  assert.doesNotMatch(record.provenance, /owner rule/);
  assert.equal(dual.outcome, "pass", JSON.stringify(dual.checks));
  assert.equal(dual.checks.find((item) => item.id === "history"), undefined);
  assert.ok(!paths.some((path) => path.endsWith("/state-changes")));
});

test("an agreement under a policy this version does not know is never written, released or published", async () => {
  const h = harness();
  const { envelopeId, parties, updates } = await sentAgreement(h, "unknown");

  await sign(envelopeId, parties[0]!);
  await database.query(
    `update dual_tenant_agreements set policy = 'owner-update-v9' where envelope_id = $1`,
    [envelopeId],
  );

  await assert.rejects(
    advanceTenantAgreement(h.tenant(), envelopeId),
    isTenantError("mismatch"),
  );
  assert.equal(updates("key"), 0);
  assert.deepEqual(await statuses(envelopeId), ["signed", "pending"]);
  await assert.rejects(
    buildTenantRegistration(h.tenant(), envelopeId),
    isTenantError("mismatch"),
  );
});

// ---------------------------------------------------------------- fields

/** A layout as the editor sends it and reads it back, in a fixed order. */
const layoutOf = (fields: readonly FieldPlacement[]) =>
  fields
    .map((field) => ({
      groupId: field.groupId ?? null,
      height: field.height,
      id: field.id ?? null,
      label: field.label ?? null,
      options: field.options ?? null,
      page: field.page,
      required: field.required,
      signerId: field.signerId,
      type: field.type,
      width: field.width,
      x: field.x,
      y: field.y,
    }))
    .sort((left, right) => String(left.id).localeCompare(String(right.id)));

/** The draft's fields as they are stored now. */
async function storedLayout(envelopeId: string) {
  const fields = await database.query<FieldPlacement>(
    `select id, signer_id as "signerId", type, page, x, y, width, height,
            required, label, options, group_id as "groupId"
     from fields where envelope_id = $1`,
    [envelopeId],
  );

  return layoutOf(fields.rows);
}

/** The draft as its editor opens it, for the workspace that owns it. */
async function openEditor(presence: SenderPresence, envelopeId: string) {
  const editor = await readTenantDraftEditor(
    database,
    presence.workspace.id,
    envelopeId,
  );

  if (!editor?.editable) {
    assert.fail("the draft opens in the editor");
  }

  return editor.record;
}

/** A guest's Signature field, as the editor would send it back. */
function signatureOf(
  record: Awaited<ReturnType<typeof openEditor>>,
  signerId: string,
): FieldPlacement {
  const field = record.fields.find(
    (candidate) => candidate.signerId === signerId && candidate.type === "signature",
  )!;

  return {
    height: field.height,
    id: field.id,
    label: field.label,
    page: field.page,
    required: field.required,
    signerId,
    type: field.type,
    width: field.width,
    x: field.x,
    y: field.y,
  };
}

test("only an owner viewing an unrecorded draft sees each guest's signature field status", async () => {
  const h = harness();
  const sender = await signUp(h, "draft-field-status");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const { envelopeId } = await draft(h, presence);
  const editor = await openEditor(presence, envelopeId);
  const [first, second] = editor.signers.map(({ id }) =>
    signatureOf(editor, id),
  );
  assert.ok(first && second);

  const view = (role: "owner" | "member") =>
    tenantAgreementView(
      database,
      presence.workspace.id,
      envelopeId,
      h.tenant().now(),
      { role, walletId: presence.session.row.walletId },
    );
  const signatureStatuses = async () =>
    (await view("owner")).guests.map((guest) => guest.hasSignatureField);

  assert.deepEqual(await signatureStatuses(), [true, true]);

  await replaceTenantDraftFields(h.tenant(), presence, envelopeId, {
    fields: [first, { ...second, type: "initials" }],
  });
  assert.deepEqual(await signatureStatuses(), [true, false]);
  assert.ok((await view("member")).guests.every(
    (guest) => !Object.hasOwn(guest, "hasSignatureField"),
  ));

  await replaceTenantDraftFields(h.tenant(), presence, envelopeId, { fields: [] });
  assert.deepEqual(await signatureStatuses(), [false, false]);

  await replaceTenantDraftFields(h.tenant(), presence, envelopeId, {
    fields: [first, second],
  });
  await recordAgreement(h.tenant(), presence, envelopeId);
  const recorded = await view("owner");
  assert.ok(recorded.record);
  assert.equal(recorded.envelope.status, "draft");
  assert.ok(recorded.guests.every(
    (guest) => !Object.hasOwn(guest, "hasSignatureField"),
  ));
});

/** Each field as the frozen manifest lists it, in no particular order. */
const manifestEntries = (fields: ReadonlyArray<Record<string, unknown>>) =>
  fields
    .map((field) =>
      JSON.stringify([
        field.type,
        field.page,
        field.x,
        field.y,
        field.width,
        field.height,
        field.required,
        field.label ?? null,
        field.options ?? null,
        field.group_id ?? null,
      ]),
    )
    .sort();

const asManifest = (fields: readonly FieldPlacement[]) =>
  manifestEntries(
    fields.map((field) => ({
      group_id: field.groupId,
      height: field.height.toFixed(6),
      label: field.label,
      options: field.options,
      page: field.page,
      required: field.required,
      type: field.type,
      width: field.width.toFixed(6),
      x: field.x.toFixed(6),
      y: field.y.toFixed(6),
    })),
  );

function frozenFields(manifest: Buffer) {
  const parsed = JSON.parse(manifest.toString("utf8")) as {
    signers: Array<{ fields: Array<Record<string, unknown>> }>;
  };

  return parsed.signers.map((signer) => manifestEntries(signer.fields));
}

async function extractPdfText(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();

    parts.push(
      content.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    );
  }

  await document.destroy();

  return parts.join("\n").replace(/\s+/g, " ");
}

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

test("a workspace places its own fields on its unrecorded draft, and exactly that layout is recorded, signed, sealed and verified", async () => {
  const h = harness();
  const sender = await signUp(h, "layout");
  const stranger = await signUp(h, "intruder");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const strangerPresence = await senderPresence(h.tenant(), stranger.token);
  const { envelopeId, parties } = await draft(h, presence);
  const opened = await openEditor(presence, envelopeId);
  const [first, second] = opened.signers;
  const save = (who: SenderPresence, fields: readonly FieldPlacement[]) =>
    replaceTenantDraftFields(h.tenant(), who, envelopeId, { fields });

  // A quick draft keeps its own layout, one Signature field each where it
  // always went, and its document is read from the workspace's own route.
  assert.equal(opened.pdfUrl, `/api/workspace/agreements/${envelopeId}/document`);
  assert.deepEqual(
    opened.signers.map((signer) =>
      opened.fields
        .filter((field) => field.signerId === signer.id)
        .map(({ height, type, width, x, y }) => ({ height, type, width, x, y })),
    ),
    GUEST_FIELD_PLACEMENT.map((placement) => [{ ...placement, type: "signature" }]),
  );

  const textId = randomUUID();
  const layout: FieldPlacement[] = [
    // Both Signature fields, moved, and the first one resized.
    { ...signatureOf(opened, first!.id), height: 0.08, width: 0.3, x: 0.1, y: 0.7 },
    { ...signatureOf(opened, second!.id), x: 0.56, y: 0.72 },
    // For the first guest: a dropdown and a pair of radio buttons.
    { height: 0.05, id: randomUUID(), label: "Delivery", options: ["Air", "Sea"], page: 1, required: false, signerId: first!.id, type: "dropdown", width: 0.3, x: 0.1, y: 0.2 },
    { groupId: "terms", height: 0.03, id: randomUUID(), label: "Net 30", page: 1, required: false, signerId: first!.id, type: "radio", width: 0.04, x: 0.1, y: 0.3 },
    { groupId: "terms", height: 0.03, id: randomUUID(), label: "Net 60", page: 1, required: false, signerId: first!.id, type: "radio", width: 0.04, x: 0.2, y: 0.3 },
    // For the second: a checkbox, and a text field they must fill in.
    { height: 0.03, id: randomUUID(), label: "Insured", page: 1, required: false, signerId: second!.id, type: "checkbox", width: 0.04, x: 0.56, y: 0.2 },
    { height: 0.05, id: textId, label: "Purchase order", page: 1, required: true, signerId: second!.id, type: "text", width: 0.3, x: 0.56, y: 0.3 },
  ];
  const original = await storedLayout(envelopeId);

  // Another workspace can neither open the draft nor change it.
  assert.equal(
    await readTenantDraftEditor(database, strangerPresence.workspace.id, envelopeId),
    null,
  );
  await assert.rejects(save(strangerPresence, layout), isTenantError("not_found"));
  assert.deepEqual(await storedLayout(envelopeId), original);

  // Refused whole, leaving the fields as they were: a field for someone not
  // on the draft, on a page it does not have, past the page's edge, two
  // fields with one id, radio buttons of one group split between the
  // guests, and a field the database refuses (its id is another
  // envelope's).
  const other = await draft(h, presence);
  const text = layout[6]!;
  const invalid = isTenantError("invalid_request");
  const refusals: Array<[FieldPlacement[], (error: unknown) => boolean]> = [
    [[...layout, { ...text, id: randomUUID(), signerId: randomUUID() }], invalid],
    [[...layout, { ...text, id: randomUUID(), page: 2 }], invalid],
    [[...layout, { ...text, id: randomUUID(), x: 0.9 }], invalid],
    [[...layout, { ...text }], invalid],
    [[...layout, { ...layout[4]!, id: randomUUID(), signerId: second!.id }], invalid],
    [
      [...layout, { ...text, id: other.parties[0]!.fields[0]! }],
      (error) => !(error instanceof TenantError),
    ],
  ];

  for (const [fields, refused] of refusals) {
    await assert.rejects(save(presence, fields), refused);
    assert.deepEqual(await storedLayout(envelopeId), original);
  }

  // Saved, and opened again exactly as placed.
  const saved = await save(presence, layout);

  assert.equal(saved.redirectPath, `/workspace/agreements/${envelopeId}`);
  assert.deepEqual(layoutOf(saved.fields), layoutOf(layout));
  assert.deepEqual(layoutOf((await openEditor(presence, envelopeId)).fields), layoutOf(layout));

  // A draft may hold a dropdown short of choices, or a guest without a
  // Signature field, but it is not recorded so: nothing reaches Dual.
  for (const unready of [
    layout.map((field) => (field.type === "dropdown" ? { ...field, options: ["Air"] } : field)),
    layout.filter((field) => !(field.type === "signature" && field.signerId === second!.id)),
  ]) {
    await save(presence, unready);
    await assert.rejects(
      recordAgreement(h.tenant(), presence, envelopeId),
      isTenantError("not_ready"),
    );
  }

  assert.equal(h.standIn.count("sandbox", "POST", /^\/templates$/), 0);
  assert.equal(await readTenantAgreement(database, envelopeId), null);

  await save(presence, layout);
  await recordAgreement(h.tenant(), presence, envelopeId);

  // Recorded: frozen as placed. The editor no longer opens it and no save lands.
  const recorded = (await readTenantAgreement(database, envelopeId))!;

  assert.deepEqual(frozenFields(recorded.manifest), [
    asManifest(layout.filter((field) => field.signerId === first!.id)),
    asManifest(layout.filter((field) => field.signerId === second!.id)),
  ]);
  assert.deepEqual(
    await readTenantDraftEditor(database, presence.workspace.id, envelopeId),
    { editable: false },
  );
  await assert.rejects(save(presence, layout.slice(0, 2)), isTenantError("conflict"));

  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  await assert.rejects(save(presence, layout.slice(0, 2)), isTenantError("conflict"));
  assert.deepEqual(await storedLayout(envelopeId), layoutOf(layout));

  // The second guest fills in the text field as they sign.
  const { agreement, finalSha256, record } = await complete(
    h,
    presence,
    { envelopeId, parties },
    [{ fieldId: textId, type: "text", value: "PO-4471" }],
  );
  const evidence = JSON.parse(agreement.secondEvidence!.toString("utf8")) as {
    fields: Array<{ type: string; value: string | null }>;
  };
  const object = h.standIn.smartObjects.get(agreement.objectId!)!;
  const signed = await getWorkspaceEnvelopeDownload(
    presence.workspace.id,
    envelopeId,
    "signed",
    { database },
  );

  // Their answer is in their evidence, which Dual's object holds the
  // SHA-256 of, with the frozen manifest's and the sealed PDF's; and it is
  // on the sealed PDF itself, which anyone can verify.
  assert.ok(
    evidence.fields.some((field) => field.type === "text" && field.value === "PO-4471"),
  );
  assert.equal(object.custom.manifest_sha256, sha256(agreement.manifest));
  assert.equal(object.custom.second_sha256, sha256(agreement.secondEvidence!));
  assert.equal(object.custom.final_sha256, finalSha256);
  assert.match(
    await extractPdfText((await storageService.getObject(signed.key)).body),
    /PO-4471/,
  );

  const dual = await verifyPublished(h, record, finalSha256);

  assert.equal(dual.outcome, "pass", JSON.stringify(dual.checks));
});

test("a field save and Record on Dual take the draft in turn, whichever comes first: the record is the layout as saved, and no save lands after it", async () => {
  const h = harness();
  const sender = await signUp(h, "turns");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const isDraftHold = (text: string) =>
    text.includes("FROM envelopes") && text.includes("FOR NO KEY UPDATE");
  // Returns once another transaction waits for a row this one holds.
  const someoneWaits = async () => {
    for (let attempt = 0; ; attempt += 1) {
      const waiting = await database.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock' limit 1`,
      );

      if (waiting.rowCount) {
        return;
      }

      if (attempt === 500) {
        throw new Error("Nothing came to wait for the draft.");
      }

      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  // The draft's two Signature fields as they are, and a text field more.
  const withText = async (envelopeId: string) => {
    const opened = await openEditor(presence, envelopeId);
    const fields: FieldPlacement[] = [
      ...opened.fields.map((field) => signatureOf(opened, field.signerId)),
      { height: 0.05, id: randomUUID(), label: "Purchase order", page: 1, required: true, signerId: opened.signers[1]!.id, type: "text", width: 0.3, x: 0.56, y: 0.3 },
    ];

    return fields;
  };

  {
    // The save holds the draft first; Record on Dual starts and waits.
    const { envelopeId } = await draft(h, presence);
    const fields = await withText(envelopeId);
    const competitor: { run?: Promise<unknown> } = {};
    const saving = afterStatement(
      database,
      (text) => isDraftHold(text) && !competitor.run,
      async () => {
        competitor.run = recordAgreement(h.tenant(), presence, envelopeId);
        competitor.run.catch(() => undefined);
        // Never waited for here: it waits for this transaction.
        await someoneWaits();
      },
    );

    await replaceTenantDraftFields(h.tenant({ database: saving }), presence, envelopeId, {
      fields,
    });
    await competitor.run;

    const agreement = (await readTenantAgreement(database, envelopeId))!;

    assert.deepEqual(frozenFields(agreement.manifest).flat().sort(), asManifest(fields));
    assert.deepEqual(await storedLayout(envelopeId), layoutOf(fields));
  }

  {
    // Record on Dual holds the draft first; a save starts and waits.
    const { envelopeId } = await draft(h, presence);
    const original = await storedLayout(envelopeId);
    const fields = await withText(envelopeId);
    const competitor: { run?: Promise<unknown> } = {};
    const recording = afterStatement(
      database,
      (text) => isDraftHold(text) && !competitor.run,
      async () => {
        competitor.run = replaceTenantDraftFields(h.tenant(), presence, envelopeId, {
          fields,
        });
        competitor.run.catch(() => undefined);
        await someoneWaits();
      },
    );

    await recordAgreement(h.tenant({ database: recording }), presence, envelopeId);
    await assert.rejects(competitor.run!, isTenantError("conflict"));

    const agreement = (await readTenantAgreement(database, envelopeId))!;

    assert.deepEqual(await storedLayout(envelopeId), original);
    assert.ok(
      !frozenFields(agreement.manifest).flat().some((entry) => entry.includes('"text"')),
      "the waiting save's field is not on the record",
    );
  }
});


test("native retention preserves a damaged or unconfirmed agreement and keeps exact public proof after expiry", async (t) => {
  const h = harness();
  const sent = await sentAgreement(h, "retention");
  const batchId = randomUUID();
  t.after(async () => {
    const workspaceId = sent.presence.workspace.id;
    await database.query("DELETE FROM dual_bulk_rows WHERE batch_id = $1", [batchId]);
    await database.query("DELETE FROM dual_bulk_batches WHERE id = $1", [batchId]);
    await database.query("DELETE FROM dual_workspace_storage_cleanup WHERE workspace_id = $1", [workspaceId]);
    await database.query("DELETE FROM dual_tenant_archived_records WHERE workspace_id = $1", [workspaceId]);
    await database.query("DELETE FROM dual_retention_native_writes WHERE workspace_id = $1", [workspaceId]);
    await database.query("DELETE FROM dual_retention_native WHERE workspace_id = $1", [workspaceId]);
  });
  const { agreement, finalSha256 } = await complete(h, sent.presence, sent);
  await checkAgreement(h.tenant(), await senderPresence(h.tenant(), sent.sender.token), sent.envelopeId);
  assert.ok((await readTenantAgreement(database, sent.envelopeId))!.authorityRevokedAt);
  const published = await tenantRecordDocument(database, agreement.businessRef);
  assert.ok(published);
  const originalRegistry = await tenantRegistry(database);
  await database.query(`
    INSERT INTO dual_bulk_batches (
      id, workspace_id, organization_id, owner_address, request_key, request_sha256,
      plan, plan_sha256, template_name, created_at, updated_at
    ) VALUES ($1, $2, $3, $4, $1, $1, '{}', $1, $1, $5, $5)`,
    [batchId, sent.presence.workspace.id, agreement.organizationId, agreement.ownerAddress, h.tenant().now()],
  );
  await database.query(`
    INSERT INTO dual_bulk_rows (
      batch_id, position, state, envelope_id, seal_key_id, issued_receipt, updated_at
    ) VALUES ($1, 1, 'dispatched', $2, 'fixture-only', $3, $4)`,
    [batchId, sent.envelopeId, JSON.stringify({ businessRef: agreement.businessRef }), h.tenant().now()],
  );
  const download = await getWorkspaceEnvelopeDownload(sent.presence.workspace.id, sent.envelopeId, "signed", { database });
  const originalFile = await storageService.getObject(download.key);
  assert.equal(createHash("sha256").update(originalFile.body).digest("hex"), finalSha256);
  const sweep = (fileStore: StorageService = storageService) => applyWorkspaceRetention({
    context: h.tenant(),
    database,
    storageService: fileStore,
  });

  const indefinite = await sweep();
  assert.equal(indefinite.agreementsDeleted, 0);
  const chosen = await chooseWorkspaceRetention(h.workspace, sent.sender.token, {
    confirm: true,
    periodDays: 90,
    version: 0,
  });
  assert.equal(chosen.retention.status, "confirmed");
  assert.ok(chosen.retention.reference);
  assert.equal((await sweep()).agreementsDeleted, 0, "period and notice have to elapse");

  h.advance(100 * 24 * 60 * 60 * 1000);
  const itemChange = await database.connect();
  try {
    await itemChange.query("BEGIN");
    assert.equal(await lockContractRegister(itemChange, sent.envelopeId), true);
    const deferred = await sweep();
    assert.equal(deferred.agreementsDeleted, 0);
    assert.deepEqual(deferred.deletionFailures, []);
    assert.ok(await readTenantAgreement(database, sent.envelopeId));
  } finally {
    await itemChange.query("ROLLBACK");
    itemChange.release();
  }

  // A provider call may be in flight when a long-overdue agreement becomes
  // eligible. The fresh lease defers deletion; a historical agreement with
  // only the old aggregate fence remains eligible under its original policy.
  const prior = await database.query(
    "SELECT id FROM dual_tenant_completion_mail WHERE envelope_id = $1 ORDER BY ordinal LIMIT 1",
    [sent.envelopeId],
  );
  assert.ok(prior.rows[0]);
  await database.query(
    "UPDATE dual_tenant_completion_mail SET state = 'leased', leased_at = $2, message_id = NULL, accepted_at = NULL WHERE id = $1",
    [prior.rows[0].id, h.tenant().now()],
  );
  assert.equal((await sweep()).agreementsDeleted, 0, "a current lease protects its dispatch");
  h.advance(6 * 60_000);

  const altered = Uint8Array.from(originalFile.body);
  altered[altered.length - 1] ^= 1;
  await storageService.putObject({ key: download.key, body: altered, contentType: "application/pdf" });
  const damaged = await sweep();
  assert.equal(damaged.agreementsDeleted, 0);
  assert.deepEqual(damaged.deletionFailures, [sent.envelopeId]);
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), published);
  await storageService.putObject({ key: download.key, body: originalFile.body, contentType: "application/pdf" });

  await database.query("DELETE FROM dual_tenant_completion_mail WHERE envelope_id = $1", [sent.envelopeId]);
  const failOnce: StorageService = {
    ...storageService,
    async deleteObject(key) {
      if (key === download.key) throw new Error("fixture storage failure");
      await storageService.deleteObject(key);
    },
  };
  const expired = await sweep(failOnce);
  assert.equal(expired.agreementsDeleted, 1, JSON.stringify(expired));
  assert.equal(expired.recordsArchived, 1);
  assert.equal(expired.fileRemovalFailures, 1);
  assert.equal(await readTenantAgreement(database, sent.envelopeId), null);
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), published);
  assert.equal(await tenantRegistry(database), originalRegistry);
  const receipt = await database.query<{ actionId: string }>(
    'SELECT retention_policy_action_id AS "actionId" FROM dual_tenant_archived_records WHERE business_ref = $1',
    [agreement.businessRef],
  );
  assert.equal(receipt.rows[0]?.actionId, chosen.retention.reference.actionId);
  const batchRow = await database.query<{ envelopeId: string | null; businessRef: string }>(
    `SELECT envelope_id AS "envelopeId", issued_receipt->>'businessRef' AS "businessRef"
       FROM dual_bulk_rows WHERE batch_id = $1`,
    [batchId],
  );
  assert.deepEqual(batchRow.rows[0], { envelopeId: null, businessRef: agreement.businessRef });
  assert.equal((await storageService.headObject(download.key)).exists, true);
  assert.equal((await sweep()).filesRemoved, 1);
  assert.equal((await storageService.headObject(download.key)).exists, false);
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), published);
});


test("native retention keeps a signed competing quote on hold after its source is removed", async (t) => {
  const cases = [
    {
      label: "wrapped reference",
      pages: ["Service update", "Reference QS –\n4978\nRevised total A$1850"],
      recorded: true,
    },
    {
      label: "another first-page reference",
      pages: ["Quote QT-2193", "Reference QS –\n4978\nRevised total A$1850"],
      recorded: false,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (subtest) => {
      const h = harness();
      const owner = await signUp(h, "retained-quote");
      await fund(h, owner);
      const presence = await senderPresence(h.tenant(), owner.token);
      const { id: workspaceId } = presence.workspace;
      subtest.after(async () => {
        for (const table of [
          "dual_workspace_storage_cleanup",
          "dual_tenant_archived_records",
          "dual_retention_native_writes",
          "dual_retention_native",
        ]) {
          await database.query(`DELETE FROM ${table} WHERE workspace_id=$1`, [
            workspaceId,
          ]);
        }
      });

      const issue = async (title: string, pages: string[]) => {
        const recipients = guests();
        const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
          recordVersion: 1,
          filename: "signed-source.pdf",
          guests: recipients,
          pdf: await samplePdf(pages),
          title,
        });
        const fields = await database.query<{ email: string; id: string }>(
          `SELECT s.email, f.id FROM fields f JOIN signers s ON s.id=f.signer_id WHERE f.envelope_id=$1`,
          [envelopeId],
        );
        const parties = recipients.map((person) => ({
          ...person,
          fields: fields.rows
            .filter((row) => row.email === person.email)
            .map(({ id }) => id),
        }));
        await recordAgreement(h.tenant(), presence, envelopeId);
        await sendAgreement(h.tenant(), presence, envelopeId, {
          confirm: true,
          expiresInDays: 7,
        });
        await complete(h, presence, { envelopeId, parties });
        await checkAgreement(h.tenant(), presence, envelopeId);
        return envelopeId;
      };

      const quoteId = await issue("Quote QS-4978", [
        "Quote QS-4978\nScope: Design two work areas.\nTotal A$1250",
      ]);
      const read = async () =>
        (await readWorkspaceJob(h.tenant(), workspaceId, quoteId, true))
          .evidence;
      assert.equal((await read()).status, "current_approved");
      const reissueId = await issue("Service update", scenario.pages);
      const live = await read();
      assert.equal(live.status, "unavailable");
      assert.equal(live.reviewEnvelopeId, reissueId);
      const { rows: sourceRows } = await database.query<{ key: string }>(
        "SELECT source_pdf_key AS key FROM envelopes WHERE id=$1",
        [reissueId],
      );

      const chosen = await chooseWorkspaceRetention(h.workspace, owner.token, {
        confirm: true,
        periodDays: 90,
        version: 0,
      });
      assert.equal(chosen.retention.status, "confirmed");
      const daySeconds = 24 * 60 * 60;
      // Age the conflicting signed agreement only. The selected original
      // remains stored throughout the actual native retention run.
      await database.query(
        "UPDATE envelopes SET completed_at=completed_at-$2 WHERE id=$1",
        [reissueId, 100 * daySeconds],
      );
      h.advance(31 * daySeconds * 1000);
      const result = await applyWorkspaceRetention({
        context: h.tenant(),
        database,
        storageService,
      });
      assert.equal(result.agreementsDeleted, 1, JSON.stringify(result));
      assert.equal(result.recordsArchived, 1);
      assert.equal(await readTenantAgreement(database, reissueId), null);
      const archived = await database.query(
        `SELECT job_quote_identity_recorded AS recorded,
           job_quote_reference_sha256 IS NOT NULL AND
             job_quote_reference_sha256=workspace_job_quote_reference_hash($2,'QS-4978') AS matched
         FROM dual_tenant_archived_records WHERE envelope_id=$1`,
        [reissueId, workspaceId],
      );
      assert.deepEqual(archived.rows, [
        { recorded: scenario.recorded, matched: scenario.recorded },
      ]);
      assert.equal(
        (await storageService.headObject(sourceRows[0].key)).exists,
        false,
      );
      const erasedWithoutArchive = await database.query(
        "SELECT 1 FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1",
        [workspaceId],
      );
      assert.equal(erasedWithoutArchive.rowCount, 0);
      const retainedHold = await read();
      assert.equal(retainedHold.status, "unavailable");
      assert.match(retainedHold.reason, /retained or competing quote/);
    });
  }
});
