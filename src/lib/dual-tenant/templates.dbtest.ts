import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { degrees, PDFDocument, StandardFonts } from "pdf-lib";
import { checkAgainstDual } from "../../../public/verify/tenant/record-check.js";
import { checkSeal } from "../../../public/verify/dual/lib/seal-check.js";
import type pg from "pg";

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
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { DUAL_IDENTITY_ORIGIN, DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import type {
  FieldPlacement,
  SigningFieldSubmission,
} from "../schemas/field.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { buildTemplatePdfKey } from "../services/storage-keys.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import {
  getSigningPayloadForToken,
  saveSigningProgressForToken,
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import { checkAgreement, removeAgreement } from "./actions.ts";
import { senderPresence, type SenderPresence } from "./authority.ts";
import { replaceTenantSeamsForTests, tenantContextFrom, type TenantContext } from "./context.ts";
import { createTenantDraft } from "./draft.ts";
import { convertIntake, createIntake, intakeWorkspace, openIntake, revokeIntake, submitIntake } from "./intake.ts";
import { readTenantDraftEditor, replaceTenantDraftFields } from "./fields.ts";
import { TenantError, tenantV2Stages } from "./protocol.ts";
import { tenantRecordDocument } from "./publish.ts";
import { recordAgreement } from "./record.ts";
import { sendAgreement } from "./send.ts";
import {
  latestWrite,
  readSignerEvidence,
  readTenantAgreement,
  readTenantInvitations,
  readTenantWrites,
} from "./store.ts";
import { defaultTemplateRoleNames } from "./template-roles.ts";
import {
  createTenantDraftFromTemplate,
  deleteTenantTemplate,
  listTenantTemplates,
  saveTenantTemplate,
} from "./templates.ts";
import { tenantAgreementView } from "./view.ts";
import { advanceTenantAgreement } from "./worker.ts";

// Agreement templates of a Dual workspace, against a real Postgres: of two
// roles (record version 1, as every template saved before) and of 1 to 10
// (record version 2). Dual is SIMULATED by the in-memory stand-in
// (src/lib/dual-workspace/stand-in.ts), email by an outbox in memory, and
// every person and PDF is a fictional stand-in; no test reaches a network.
// Run with `npm run test:db`.

// The routes import "next/server" and the app's "@/…" paths; resolve both
// as Next does, so the routes themselves can be called below.
const SOURCE_ROOT = new URL("../../", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^next\/[a-z-]+$/.test(specifier)) {
      return nextResolve(`${specifier}.js`, context);
    }

    if (specifier.startsWith("@/")) {
      return nextResolve(
        new URL(`${specifier.slice(2)}.ts`, SOURCE_ROOT).href,
        context,
      );
    }

    return nextResolve(specifier, context);
  },
});

const SECRET = "tenant-templates-dbtest-secret-0123456789";
const SITE = "http://localhost:3100";
let database: pg.Pool;
let workDir: string;
let storageDir: string;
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-tenant-templates-"));
  storageDir = path.join(workDir, "storage");
  setEnv({
    APP_URL: SITE,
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
    STORAGE_LOCAL_DIR: storageDir,
    VERCEL: undefined,
  });
  storageService = createStorageService();
});

after(async () => {
  // The workspace tests delete every workspace; a workspace's envelopes
  // keep it from being deleted, so they go first.
  await database.query(`delete from dual_tenant_agreement_templates`);
  await database.query(`delete from envelopes where workspace_id is not null`);
  await database.end();

  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  await rm(workDir, { force: true, recursive: true });
});

function harness(bases?: { identity: string; sandbox: string }) {
  let clock = Date.now();
  const standIn = new DualStandIn({ bases, now: () => clock });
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

/** A fictional two-page PDF. */
async function samplePdf(text = "A fictional, non-binding supply agreement.") {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  for (const page of [1, 2]) {
    pdf.addPage([612, 792]).drawText(`${text} Page ${String(page)}.`, {
      font,
      x: 72,
      y: 720,
    });
  }

  return pdf.save();
}

const person = (name: string, label: string) => ({
  email: `${label}+${randomUUID().slice(0, 8)}@example.test`,
  name,
});

/** The guests of the agreements templates are kept from. */
const SOURCE_NAMES = [
  "Fern First",
  "Sol Second",
  "Tam Third",
  "Uma Fourth",
  "Val Fifth",
  "Wren Sixth",
  "Xan Seventh",
  "Yael Eighth",
  "Zed Ninth",
  "Quin Tenth",
];

/** The new guests a template is used for. */
const NEW_NAMES = [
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

/** `count` fictional people, in signing order. */
const peopleOf = (count: number, names: readonly string[] = NEW_NAMES) =>
  names
    .slice(0, count)
    .map((name) => person(name, name.split(" ")[0]!.toLowerCase()));

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** Completed private agreements are opened only from the holder receipt. */
function holderRecord(agreement: { registration: string | null }) {
  assert.ok(agreement.registration);
  const receipt = JSON.parse(agreement.registration) as {
    record?: { record_schema?: unknown };
  };
  assert.equal(receipt.record?.record_schema, "signudoc-private-agreement-receipt-v1");
  assert.ok(receipt.record && typeof receipt.record === "object");
  return receipt.record as Record<string, unknown>;
}

/** Dual exposes one opaque commitment, never an agreement snapshot. */
function assertPrivateFingerprint(custom: Record<string, unknown>) {
  assert.deepEqual(Object.keys(custom), ["fingerprint"]);
  assert.match(String(custom.fingerprint), /^[a-f0-9]{64}$/);
}

const isTenantError = (code: string) => (error: unknown) =>
  error instanceof TenantError && error.code === code;

/**
 * A draft of these guests: the two-guest form's (record version 1), or the
 * composer's naming them one by one (record version 2).
 */
async function draft(
  h: Harness,
  presence: SenderPresence,
  people: Array<{ email: string; name: string }>,
  recordVersion: 1 | 2 = 1,
) {
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "supply-agreement.pdf",
    guests: people,
    pdf: await samplePdf(),
    recordVersion,
    title: "Fictional supply agreement",
  });

  return envelopeId;
}

type StoredField = FieldPlacement & {
  checked: boolean | null;
  imageKey: string | null;
  inputMethod: string | null;
  submittedAt: number | null;
  value: string | null;
};

async function storedFields(envelopeId: string): Promise<StoredField[]> {
  const result = await database.query<StoredField>(
    `select id, signer_id as "signerId", type, page, x, y, width, height,
            required, label, options, group_id as "groupId", value,
            image_key as "imageKey", checked, input_method as "inputMethod",
            submitted_at as "submittedAt"
     from fields where envelope_id = $1 order by page, created_at, id`,
    [envelopeId],
  );

  return result.rows;
}

async function storedSigners(envelopeId: string) {
  const result = await database.query<{
    email: string;
    id: string;
    name: string;
    requireEmailCode: boolean;
    signingTokenHash: string | null;
    signOrder: number;
    status: string;
  }>(
    `select id, name, email, sign_order as "signOrder", status,
            require_email_code as "requireEmailCode",
            signing_token_hash as "signingTokenHash"
     from signers where envelope_id = $1 order by sign_order`,
    [envelopeId],
  );

  return result.rows;
}

/** signers.parallel_turn of an envelope's signers, in their order. */
async function parallelTurns(envelopeId: string) {
  const result = await database.query<{ parallelTurn: boolean }>(
    `select parallel_turn as "parallelTurn"
     from signers where envelope_id = $1 order by sign_order`,
    [envelopeId],
  );

  return result.rows.map((row) => row.parallelTurn);
}

async function envelopeRow(envelopeId: string) {
  const result = await database.query<{
    pageCount: number;
    recordVersion: number;
    routing: string;
    signedPdfKey: string | null;
    sourcePdfHash: string;
    sourcePdfKey: string;
    sourcePdfSizeBytes: number;
    status: string;
    title: string;
    updatedAt: number;
    userId: string | null;
    workspaceId: string | null;
  }>(
    `select user_id as "userId", workspace_id as "workspaceId", title, status,
            source_pdf_key as "sourcePdfKey",
            source_pdf_size_bytes as "sourcePdfSizeBytes",
            source_pdf_hash as "sourcePdfHash", page_count as "pageCount",
            tenant_record_version as "recordVersion", updated_at as "updatedAt",
            tenant_routing as "routing", signed_pdf_key as "signedPdfKey"
     from envelopes where id = $1`,
    [envelopeId],
  );

  return result.rows[0];
}

async function templateRow(templateId: string) {
  const result = await database.query<{
    everything: string;
    fields: FieldPlacement[];
    pageCount: number;
    recordVersion: number;
    roles: Array<{ id: string; name: string }>;
    routing: string;
    sourcePdfKey: string;
    sourcePdfSizeBytes: number;
    sourceSha256: string;
    workspaceId: string;
  }>(
    `select row_to_json(t)::text as everything, workspace_id as "workspaceId",
            roles, fields, page_count as "pageCount",
            tenant_record_version as "recordVersion", routing,
            source_pdf_key as "sourcePdfKey",
            source_pdf_size_bytes as "sourcePdfSizeBytes",
            source_sha256 as "sourceSha256"
     from dual_tenant_agreement_templates t where id = $1`,
    [templateId],
  );

  return result.rows[0];
}

/** The PDFs stored under one prefix, as paths below it. */
async function storedPdfs(prefix: string): Promise<string[]> {
  const entries = await readdir(path.join(storageDir, prefix), {
    recursive: true,
  }).catch(() => [] as string[]);

  return entries.filter((entry) => entry.endsWith(".pdf")).sort();
}

const workspaceEnvelopes = async (workspaceId: string) =>
  (
    await database.query<{ total: number }>(
      `select count(*)::int as total from envelopes where workspace_id = $1`,
      [workspaceId],
    )
  ).rows[0]!.total;

/**
 * A layout by place in the signing order: where each field is and what it
 * asks, without ids, labels or anything entered.
 */
function geometry(
  fields: readonly FieldPlacement[],
  slotOf: (signerId: string) => number,
) {
  return fields
    .map((field) =>
      JSON.stringify([
        slotOf(field.signerId),
        field.type,
        field.page,
        field.x,
        field.y,
        field.width,
        field.height,
        field.required,
        field.options ?? null,
        field.groupId ?? null,
      ]),
    )
    .sort();
}

const labels = (fields: readonly FieldPlacement[]) =>
  fields.map((field) => field.label ?? null).sort();

const slots = (ids: readonly string[]) => (id: string) => {
  const slot = ids.indexOf(id);

  assert.notEqual(slot, -1, `a field of no signer or role: ${id}`);
  return slot;
};

/** Each field as the frozen manifest lists it, per guest, in no particular order. */
function frozenGeometry(manifest: Buffer) {
  const parsed = JSON.parse(manifest.toString("utf8")) as {
    signers: Array<{ fields: Array<Record<string, unknown>> }>;
  };

  return parsed.signers.map((signer) =>
    signer.fields
      .map((field) =>
        JSON.stringify([field.type, field.page, field.x, field.y, field.group_id ?? null]),
      )
      .sort(),
  );
}

const asFrozen = (fields: readonly FieldPlacement[]) =>
  fields
    .map((field) =>
      JSON.stringify([
        field.type,
        field.page,
        field.x.toFixed(6),
        field.y.toFixed(6),
        field.groupId ?? null,
      ]),
    )
    .sort();

/**
 * The source draft's layout, as a sender places it in the editor: each
 * Signature field keeps the label the draft gave it, and the sender labels
 * the rest.
 */
async function placeFields(
  h: Harness,
  presence: SenderPresence,
  envelopeId: string,
  { textLabel = "Purchase order number" }: { textLabel?: string } = {},
) {
  const editor = await readTenantDraftEditor(
    database,
    presence.workspace.id,
    envelopeId,
  );

  if (!editor?.editable) {
    assert.fail("the draft opens in the editor");
  }

  const [firstId, secondId] = editor.record.signers.map((signer) => signer.id);
  const signature = (signerId: string): FieldPlacement => {
    const field = editor.record.fields.find(
      (candidate) =>
        candidate.signerId === signerId && candidate.type === "signature",
    )!;

    return {
      height: field.height,
      id: field.id,
      label: field.label,
      page: field.page,
      required: true,
      signerId,
      type: "signature",
      width: field.width,
      x: field.x,
      y: field.y,
    };
  };
  const layout: FieldPlacement[] = [
    // Both Signature fields keep their "<name> signs here"; one is moved
    // to the first page and resized.
    { ...signature(firstId!), height: 0.08, page: 1, width: 0.3, x: 0.1, y: 0.7 },
    { ...signature(secondId!), x: 0.56, y: 0.72 },
    { height: 0.05, label: "Delivery", options: ["Air", "Sea"], page: 1, required: false, signerId: firstId!, type: "dropdown", width: 0.3, x: 0.1, y: 0.2 },
    { groupId: "terms", height: 0.03, label: "Net 30", page: 2, required: true, signerId: firstId!, type: "radio", width: 0.04, x: 0.1, y: 0.3 },
    { groupId: "terms", height: 0.03, label: "Net 60", page: 2, required: true, signerId: firstId!, type: "radio", width: 0.04, x: 0.2, y: 0.3 },
    { height: 0.03, label: "Insured", page: 1, required: false, signerId: secondId!, type: "checkbox", width: 0.04, x: 0.56, y: 0.2 },
    { height: 0.05, label: textLabel, page: 2, required: true, signerId: secondId!, type: "text", width: 0.3, x: 0.56, y: 0.3 },
  ];

  await replaceTenantDraftFields(h.tenant(), presence, envelopeId, {
    fields: layout,
  });

  return { layout, signerIds: [firstId!, secondId!] };
}

/**
 * A three-guest draft's layout, each guest with fields of their own: the
 * first a dropdown, the second a required radio group, the third a
 * checkbox and a required text field, and each their Signature field,
 * moved, with the label the draft gave it.
 */
async function placeThreeRoles(
  h: Harness,
  presence: SenderPresence,
  envelopeId: string,
) {
  const editor = await readTenantDraftEditor(
    database,
    presence.workspace.id,
    envelopeId,
  );

  if (!editor?.editable) {
    assert.fail("the draft opens in the editor");
  }

  const signerIds = editor.record.signers.map((signer) => signer.id);
  const [firstId, secondId, thirdId] = signerIds;

  assert.equal(signerIds.length, 3);

  const signature = (signerId: string): FieldPlacement => {
    const field = editor.record.fields.find(
      (candidate) =>
        candidate.signerId === signerId && candidate.type === "signature",
    )!;

    return {
      height: field.height,
      id: field.id,
      label: field.label,
      page: field.page,
      required: true,
      signerId,
      type: "signature",
      width: field.width,
      x: field.x,
      y: field.y,
    };
  };
  const layout: FieldPlacement[] = [
    { ...signature(firstId!), height: 0.08, page: 1, width: 0.25, x: 0.1, y: 0.7 },
    { ...signature(secondId!), page: 2, x: 0.4, y: 0.7 },
    { ...signature(thirdId!), page: 2, width: 0.25, x: 0.7, y: 0.8 },
    { height: 0.05, label: "Delivery", options: ["Air", "Sea"], page: 1, required: false, signerId: firstId!, type: "dropdown", width: 0.3, x: 0.1, y: 0.2 },
    { groupId: "terms", height: 0.03, label: "Net 30", page: 2, required: true, signerId: secondId!, type: "radio", width: 0.04, x: 0.1, y: 0.3 },
    { groupId: "terms", height: 0.03, label: "Net 60", page: 2, required: true, signerId: secondId!, type: "radio", width: 0.04, x: 0.2, y: 0.3 },
    { height: 0.03, label: "Insured", page: 1, required: false, signerId: thirdId!, type: "checkbox", width: 0.04, x: 0.56, y: 0.2 },
    { height: 0.05, label: "Purchase order number", page: 2, required: true, signerId: thirdId!, type: "text", width: 0.3, x: 0.56, y: 0.4 },
  ];

  await replaceTenantDraftFields(h.tenant(), presence, envelopeId, {
    fields: layout,
  });

  return { layout, signerIds };
}

/** The storage, noting each object read from it. */
function watchedStorage(reads: string[]): StorageService {
  return new Proxy(storageService, {
    get(target, property) {
      if (property === "getObject") {
        return async (key: string) => {
          reads.push(key);
          return target.getObject(key);
        };
      }

      const value: unknown = Reflect.get(target, property);

      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** The link in the latest invitation a guest received. */
function invitedToken(email: string): string {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast(
      (message) => message.to === email && message.template === "signing_invitation",
    )?.textBody ?? "",
  )?.[1];

  assert.ok(invited, `${email} has an invitation`);

  return decodeURIComponent(invited);
}

/** A guest confirms the code sent to them and consents, with the link they were sent; returns that link. */
async function checkIn(guest: { email: string }): Promise<string> {
  const token = invitedToken(guest.email);

  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast(
      (message) => message.to === guest.email && message.template === "signing_code",
    )?.textBody ?? "",
  )?.[0];

  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database, verifiedMethods: ["email_code"] },
  );

  return token;
}

/** Submits a checked-in guest's fields with their link. */
function submitWith(token: string, fields: SigningFieldSubmission[]) {
  return submitSigningForToken(
    token,
    { clientTimezoneOffsetMinutes: 0, fields },
    { database, emailService, storageService, verifiedMethods: ["email_code"] },
  );
}

/** The text of a PDF, its whitespace collapsed. */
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

/** A guest's answer to one of their fields, as the three-role layout asks. */
function answerFor(field: StoredField, name: string): SigningFieldSubmission {
  switch (field.type) {
    case "signature":
      return { fieldId: field.id!, inputMethod: "typed", type: "signature", value: name };
    case "dropdown":
      return { fieldId: field.id!, type: "dropdown", value: "Sea" };
    case "radio":
      return { checked: field.label === "Net 30", fieldId: field.id!, type: "radio" };
    case "checkbox":
      return { checked: true, fieldId: field.id!, type: "checkbox" };
    default:
      return { fieldId: field.id!, type: "text", value: "PO-4471" };
  }
}

/** A guest signs with the link they were sent: code, consent, then their fields. */
async function signAs(
  guest: { email: string },
  fields: SigningFieldSubmission[],
) {
  const token = invitedToken(guest.email);
  const passed = { database, verifiedMethods: ["email_code" as const] };

  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast(
      (message) => message.to === guest.email && message.template === "signing_code",
    )?.textBody ?? "",
  )?.[0];

  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    passed,
  );

  return submitSigningForToken(
    token,
    { clientTimezoneOffsetMinutes: 0, fields },
    { ...passed, emailService, storageService },
  );
}

test("a workspace keeps an agreement as a template and starts it again for two new guests: the same PDF, roles and fields, nothing on Dual and no one invited until Record and Send", async () => {
  const h = harness();
  const sender = await signUp(h, "templates");
  const stranger = await signUp(h, "elsewhere");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const strangerPresence = await senderPresence(h.tenant(), stranger.token);
  const workspaceId = presence.workspace.id;
  const owner = workspaceOwnerRef(workspaceId);
  const fern = person("Fern First", "fern");
  const sol = person("Sol Second", "sol");
  const sourceId = await draft(h, presence, [fern, sol]);
  const { layout, signerIds } = await placeFields(h, presence, sourceId);
  const localTemplates = async () =>
    (await database.query<{ total: number }>(`select count(*)::int as total from templates`))
      .rows[0]!.total;
  const localBefore = await localTemplates();
  const source = (await envelopeRow(sourceId))!;
  const sourceBytes = (await storageService.getObject(source.sourcePdfKey)).body;
  const sourceFields = await storedFields(sourceId);
  const sourceSigners = await storedSigners(sourceId);
  const dualCalls = h.standIn.requests.length;
  const mail = outbox.length;

  // Saved with the sender's own labels for the two roles.
  const saved = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement",
    roleNames: ["Supplier", "Buyer"],
  });
  const template = (await templateRow(saved.id))!;
  const templateKey = buildTemplatePdfKey({ templateId: saved.id, userId: owner });

  assert.equal(saved.name, "Supply agreement");
  assert.equal(template.workspaceId, workspaceId);
  // Kept from a two-guest agreement: record version 1, as before.
  assert.equal(template.recordVersion, 1);
  assert.deepEqual(template.roles.map((role) => role.name), ["Supplier", "Buyer"]);
  assert.equal(template.sourceSha256, source.sourcePdfHash);
  assert.equal(template.sourceSha256, sha256(sourceBytes));
  assert.equal(template.sourcePdfSizeBytes, sourceBytes.length);
  assert.equal(template.pageCount, 2);
  assert.equal(template.sourcePdfKey, templateKey);
  assert.notEqual(templateKey, source.sourcePdfKey);
  assert.deepEqual((await storageService.getObject(templateKey)).body, sourceBytes);

  // Exactly the placements, each role's for a guest's, and nothing of the
  // agreement it came from: the sender's labels as written, and each
  // Signature field's own "<guest> signs here" as its role's.
  const roleIds = template.roles.map((role) => role.id);

  assert.deepEqual(
    geometry(template.fields, slots(roleIds)),
    geometry(layout, slots(signerIds)),
  );
  assert.deepEqual(labels(template.fields), [
    "Buyer signs here",
    "Delivery",
    "Insured",
    "Net 30",
    "Net 60",
    "Purchase order number",
    "Supplier signs here",
  ]);

  for (const kept of [
    fern.name,
    fern.email,
    sol.name,
    sol.email,
    sourceId,
    source.sourcePdfKey,
    ...signerIds,
  ]) {
    assert.ok(!template.everything.includes(kept), kept);
  }

  // The agreement it came from is untouched.
  assert.deepEqual(await envelopeRow(sourceId), source);
  assert.deepEqual(await storedFields(sourceId), sourceFields);
  assert.deepEqual(await storedSigners(sourceId), sourceSigners);
  assert.deepEqual((await storageService.getObject(source.sourcePdfKey)).body, sourceBytes);

  // Listed for its workspace only, naming its roles and nothing else. A
  // local account's templates are another table, and gained nothing.
  const listed = await listTenantTemplates(database, workspaceId);

  assert.deepEqual(listed, [
    {
      // Saved without asking for approval, as every template before.
      approvalRequired: false,
      createdAt: listed[0]!.createdAt,
      // The two radio buttons are one question.
      fieldCount: 6,
      id: saved.id,
      name: "Supply agreement",
      pageCount: 2,
      roleNames: ["Supplier", "Buyer"],
      routing: "ordered",
    },
  ]);
  assert.deepEqual(await listTenantTemplates(database, strangerPresence.workspace.id), []);
  assert.equal(await localTemplates(), localBefore);

  // Another workspace can neither keep this agreement nor use or delete
  // this template.
  await assert.rejects(
    saveTenantTemplate(h.tenant(), strangerPresence, sourceId, { name: "Taken" }),
    isTenantError("not_found"),
  );
  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), strangerPresence, saved.id, {
      guests: [person("Ivy Intruder", "ivy"), person("Jo Intruder", "jo")],
      title: "Taken",
    }),
    isTenantError("not_found"),
  );
  await assert.rejects(
    deleteTenantTemplate(h.tenant(), strangerPresence, saved.id),
    isTenantError("not_found"),
  );
  assert.equal(await workspaceEnvelopes(strangerPresence.workspace.id), 0);
  assert.deepEqual(await templateRow(saved.id), template);

  // The agreement it came from is deleted; the template keeps its own PDF.
  await removeAgreement(h.tenant(), presence, sourceId);
  assert.equal(await envelopeRow(sourceId), undefined);
  assert.deepEqual((await storageService.getObject(templateKey)).body, sourceBytes);

  // Used for two new guests.
  const ada = person("Ada Applegate", "ada");
  const ben = person("Ben Bramble", "ben");
  const used = await createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
    guests: [ada, ben],
    title: "Supply agreement with the new buyer",
  });
  const made = (await envelopeRow(used.envelopeId))!;
  const madeSigners = await storedSigners(used.envelopeId);
  const madeFields = await storedFields(used.envelopeId);

  assert.equal(used.redirectPath, `/workspace/agreements/${used.envelopeId}`);
  assert.equal(made.workspaceId, workspaceId);
  assert.equal(made.userId, null);
  assert.equal(made.status, "draft");
  assert.equal(made.recordVersion, 2);
  assert.equal(made.title, "Supply agreement with the new buyer");
  assert.equal(made.pageCount, 2);
  assert.equal(made.sourcePdfHash, template.sourceSha256);
  assert.notEqual(made.sourcePdfKey, templateKey);
  assert.deepEqual((await storageService.getObject(made.sourcePdfKey)).body, sourceBytes);

  // The new guests, in order, each confirming their address with a code;
  // no one has a link yet.
  assert.deepEqual(
    madeSigners.map(({ email, name, requireEmailCode, signingTokenHash, signOrder, status }) => ({
      email,
      name,
      requireEmailCode,
      signingTokenHash,
      signOrder,
      status,
    })),
    [
      { ...ada, requireEmailCode: true, signingTokenHash: null, signOrder: 1, status: "pending" },
      { ...ben, requireEmailCode: true, signingTokenHash: null, signOrder: 2, status: "pending" },
    ],
  );

  // The first role's fields are the first guest's, the second's the
  // second's: the same places, options, required flags and radio group.
  const madeIds = madeSigners.map((signer) => signer.id);

  assert.deepEqual(geometry(madeFields, slots(madeIds)), geometry(layout, slots(signerIds)));
  assert.deepEqual(labels(madeFields), labels(template.fields));
  assert.ok(
    madeFields.every(
      (field) =>
        field.value === null &&
        field.imageKey === null &&
        field.checked === null &&
        field.inputMethod === null &&
        field.submittedAt === null,
    ),
  );
  assert.ok(madeFields.every((field) => !sourceFields.some((old) => old.id === field.id)));

  // An ordinary draft, its editor open, with no record, key or audit of
  // the agreement the template came from.
  assert.equal(
    (await readTenantDraftEditor(database, workspaceId, used.envelopeId))?.editable,
    true,
  );
  assert.equal(await readTenantAgreement(database, used.envelopeId), null);
  assert.deepEqual(
    (
      await database.query<{ event: string }>(
        `select event from audit_events where envelope_id = $1 order by created_at, id`,
        [used.envelopeId],
      )
    ).rows.map((row) => row.event),
    ["created"],
  );

  // Saving and using the template asked nothing of Dual and mailed no one.
  assert.equal(h.standIn.requests.length, dualCalls);
  assert.equal(outbox.length, mail);

  // The template is as it was.
  assert.deepEqual(await templateRow(saved.id), template);

  // Invitations start, as for any draft, at Record on Dual and Send: the
  // layout is frozen as the template placed it, and only the first new
  // guest is invited.
  await recordAgreement(h.tenant(), presence, used.envelopeId);
  assert.ok(
    h.standIn.requests.slice(dualCalls).some((request) => request.method === "POST"),
  );

  const recorded = (await readTenantAgreement(database, used.envelopeId))!;

  assert.deepEqual(frozenGeometry(recorded.manifest), [
    asFrozen(template.fields.filter((field) => field.signerId === roleIds[0])),
    asFrozen(template.fields.filter((field) => field.signerId === roleIds[1])),
  ]);
  assert.equal(recorded.sourceSha256, template.sourceSha256);
  assert.equal(outbox.length, mail);

  await sendAgreement(h.tenant(), presence, used.envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  assert.deepEqual(
    outbox
      .slice(mail)
      .filter((message) => message.template === "signing_invitation")
      .map((message) => message.to),
    [ada.email],
  );

  // An agreement out for signature is not kept as a template.
  await assert.rejects(
    saveTenantTemplate(h.tenant(), presence, used.envelopeId, { name: "Too soon" }),
    isTenantError("conflict"),
  );

  // A signed agreement is (a stand-in: completed in the database, with
  // what its guests entered). Nothing they entered is kept, and its
  // template starts the same layout again.
  const cy = person("Cy Third", "cy");
  const di = person("Di Fourth", "di");
  const second = await createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
    guests: [cy, di],
    title: "Supply agreement, signed",
  });
  const at = Math.floor(Date.now() / 1000);

  await database.query(
    `update envelopes set status = 'completed', sent_at = $2, completed_at = $2,
            signed_pdf_key = $3
     where id = $1`,
    [second.envelopeId, at, `users/${owner}/envelopes/${second.envelopeId}/final.pdf`],
  );
  await database.query(
    `update signers set status = 'signed', signed_at = $2 where envelope_id = $1`,
    [second.envelopeId, at],
  );
  await database.query(
    `update fields set submitted_at = $2,
            value = case type when 'signature' then 'Cy Di Signed' when 'text' then 'PO-4471'
                              when 'dropdown' then 'Sea' else null end,
            input_method = case type when 'signature' then 'typed' else null end,
            checked = case when type in ('checkbox', 'radio') then true else null end
     where envelope_id = $1`,
    [second.envelopeId, at],
  );

  const fromSigned = await saveTenantTemplate(h.tenant(), presence, second.envelopeId, {
    name: "Supply agreement (from the signed one)",
  });
  const signedTemplate = (await templateRow(fromSigned.id))!;

  assert.deepEqual(
    signedTemplate.roles.map((role) => role.name),
    ["First signer", "Second signer"],
  );
  assert.equal(signedTemplate.recordVersion, 2);
  assert.equal(signedTemplate.sourceSha256, template.sourceSha256);
  assert.deepEqual(
    geometry(signedTemplate.fields, slots(signedTemplate.roles.map((role) => role.id))),
    geometry(template.fields, slots(roleIds)),
  );

  for (const kept of ["Cy Di Signed", "PO-4471", "final.pdf", cy.email, di.email, cy.name, di.name]) {
    assert.ok(!signedTemplate.everything.includes(kept), kept);
  }

  assert.ok(
    signedTemplate.fields.every((field) =>
      ["checked", "imageKey", "inputMethod", "submittedAt", "value"].every(
        (answer) => !(answer in field),
      ),
    ),
  );

  // Deleted by name, with its own PDF; the drafts made from it keep theirs.
  await deleteTenantTemplate(h.tenant(), presence, saved.id);
  assert.equal(await templateRow(saved.id), undefined);
  await assert.rejects(storageService.getObject(templateKey));
  assert.deepEqual((await storageService.getObject(made.sourcePdfKey)).body, sourceBytes);
  assert.deepEqual(
    (await listTenantTemplates(database, workspaceId)).map((item) => item.id),
    [fromSigned.id],
  );
  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), presence, saved.id, { guests: [ada, ben], title: "Gone" }),
    isTenantError("not_found"),
  );
});

test("a template refuses an unusable layout or a missing or altered PDF, keeps the sender's own labels as entered, and using one makes a whole draft or none", async () => {
  const h = harness();
  const sender = await signUp(h, "refusals");
  const presence = await senderPresence(h.tenant(), sender.token);
  const workspaceId = presence.workspace.id;
  const owner = workspaceOwnerRef(workspaceId);
  const templatesDir = `users/${owner}/templates`;
  const envelopesDir = `users/${owner}/envelopes`;
  const people = [person("Fern First", "fern"), person("Sol Second", "sol")];
  const keep = (envelopeId: string, input: Record<string, unknown> = {}) =>
    saveTenantTemplate(h.tenant(), presence, envelopeId, {
      name: "Supply agreement",
      ...input,
    });
  const nothingKept = async () => {
    assert.deepEqual(await listTenantTemplates(database, workspaceId), []);
    assert.deepEqual(await storedPdfs(templatesDir), []);
  };

  // A guest without a Signature field, or a dropdown short of choices.
  const unready = await draft(h, presence, people);
  const { layout } = await placeFields(h, presence, unready);

  for (const fields of [
    layout.filter((field) => !(field.type === "signature" && field.label?.includes("Sol"))),
    layout.map((field) => (field.type === "dropdown" ? { ...field, options: ["Air"] } : field)),
  ]) {
    await replaceTenantDraftFields(h.tenant(), presence, unready, { fields });
    await assert.rejects(keep(unready), (error: unknown) =>
      isTenantError("not_ready")(error) &&
      /cannot be kept as a template/.test((error as Error).message),
    );
    await nothingKept();
  }

  // Labels for both roles, different ones, if any are given. Past that the
  // template's name and its role and field labels are the sender's own,
  // kept as entered whoever they name; only each Signature field's own
  // "<guest> signs here" becomes its role's.
  const named = await draft(h, presence, people);

  await placeFields(h, presence, named, {
    textLabel: `Purchase order for ${people[1]!.name}`,
  });
  await assert.rejects(keep(named, { roleNames: ["Supplier"] }), isTenantError("invalid_request"));
  await assert.rejects(keep(named, { roleNames: ["Buyer", "buyer"] }), isTenantError("invalid_request"));
  await nothingKept();

  const chosen = await keep(named, {
    name: `Supply agreement for ${people[0]!.name}`,
    roleNames: [people[0]!.name, "Buyer"],
  });
  const chosenRow = (await templateRow(chosen.id))!;

  assert.equal(chosen.name, `Supply agreement for ${people[0]!.name}`);
  assert.deepEqual(chosenRow.roles.map((role) => role.name), [people[0]!.name, "Buyer"]);
  assert.deepEqual(labels(chosenRow.fields), [
    "Buyer signs here",
    "Delivery",
    `${people[0]!.name} signs here`,
    "Insured",
    "Net 30",
    "Net 60",
    `Purchase order for ${people[1]!.name}`,
  ]);
  await deleteTenantTemplate(h.tenant(), presence, chosen.id);
  await nothingKept();

  // The agreement's PDF altered in storage, then gone.
  const altered = await draft(h, presence, people);
  const alteredKey = (await envelopeRow(altered))!.sourcePdfKey;

  await storageService.putObject({
    body: await samplePdf("Not the document on record."),
    contentType: "application/pdf",
    key: alteredKey,
  });
  await assert.rejects(keep(altered), (error: unknown) =>
    isTenantError("mismatch")(error) && /not the original/.test((error as Error).message),
  );
  await storageService.deleteObject(alteredKey);
  await assert.rejects(keep(altered), (error: unknown) =>
    isTenantError("mismatch")(error) && /no longer stored/.test((error as Error).message),
  );
  await nothingKept();

  // A usable template, then its PDF altered, then gone: no draft is made.
  const good = await draft(h, presence, people);
  const saved = await keep(good);
  const templateKey = buildTemplatePdfKey({ templateId: saved.id, userId: owner });
  const original = (await storageService.getObject(templateKey)).body;
  const guests = [person("Ada Applegate", "ada"), person("Ben Bramble", "ben")];
  const fromTemplate = (overrides: Partial<TenantContext> = {}) =>
    createTenantDraftFromTemplate(h.tenant(overrides), presence, saved.id, {
      guests,
      title: "Supply agreement again",
    });
  const envelopesBefore = await workspaceEnvelopes(workspaceId);
  const pdfsBefore = await storedPdfs(envelopesDir);

  await storageService.putObject({
    body: await samplePdf("Not the template's document."),
    contentType: "application/pdf",
    key: templateKey,
  });
  await assert.rejects(fromTemplate(), isTenantError("mismatch"));
  await storageService.deleteObject(templateKey);
  await assert.rejects(fromTemplate(), isTenantError("mismatch"));
  await storageService.putObject({
    body: original,
    contentType: "application/pdf",
    key: templateKey,
  });

  // Guests who are one person, or only one guest, are refused as for a new
  // agreement.
  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
      guests: [guests[0], { ...guests[1], email: guests[0]!.email.toUpperCase() }],
      title: "Supply agreement again",
    }),
    isTenantError("invalid_request"),
  );
  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
      guests: [guests[0], null],
      title: "Supply agreement again",
    }),
    isTenantError("invalid_request"),
  );

  // A failure inside the draft's transaction, after its guests and while
  // its fields are saved, leaves nothing: no envelope, no guest, no PDF.
  const failing = afterStatement(
    database,
    (text) => text.includes("INSERT INTO fields"),
    async () => {
      throw new Error("Stand-in failure while saving the fields.");
    },
  );

  await assert.rejects(fromTemplate({ database: failing }), /Stand-in failure/);
  assert.equal(await workspaceEnvelopes(workspaceId), envelopesBefore);
  assert.deepEqual(await storedPdfs(envelopesDir), pdfsBefore);

  // A stored layout that no longer holds (a field of no role) is refused,
  // whole.
  await database.query(
    `update dual_tenant_agreement_templates
     set fields = jsonb_set(fields, '{0,signerId}', to_jsonb($2::text))
     where id = $1`,
    [saved.id, randomUUID()],
  );
  await assert.rejects(fromTemplate(), (error: unknown) =>
    isTenantError("conflict")(error) && /can no longer be used/.test((error as Error).message),
  );
  assert.equal(await workspaceEnvelopes(workspaceId), envelopesBefore);
  assert.deepEqual(await storedPdfs(envelopesDir), pdfsBefore);
});

test("the template routes refuse a request from another site, or without the workspace's session, before anything is read or kept", async () => {
  const h = harness();
  const sender = await signUp(h, "guarded");
  const presence = await senderPresence(h.tenant(), sender.token);
  const envelopeId = await draft(h, presence, [
    person("Fern First", "fern"),
    person("Sol Second", "sol"),
  ]);
  const saved = await saveTenantTemplate(h.tenant(), presence, envelopeId, {
    name: "Supply agreement",
  });
  const list = await import("../../app/api/workspace/agreement-templates/route.ts");
  const one = await import("../../app/api/workspace/agreement-templates/[id]/route.ts");
  const keep = await import("../../app/api/workspace/agreements/[id]/template/route.ts");
  const request = (
    pathname: string,
    { body, origin = SITE }: { body?: Record<string, unknown>; origin?: string } = {},
  ) =>
    new Request(`${SITE}${pathname}`, {
      ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
      headers: { "content-type": "application/json", origin },
    });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const answers = async (response: Response) => ({
    code: ((await response.json()) as { code?: string }).code,
    status: response.status,
  });
  const newDraft = {
    action: "use",
    guests: [person("Ada Applegate", "ada"), person("Ben Bramble", "ben")],
    title: "Supply agreement again",
  };
  const envelopes = await workspaceEnvelopes(presence.workspace.id);

  // From another site: refused before the session is even looked at.
  for (const response of [
    await keep.POST(
      request(`/api/workspace/agreements/${envelopeId}/template`, {
        body: { name: "Taken" },
        origin: "https://elsewhere.example",
      }),
      params(envelopeId),
    ),
    await one.POST(
      request(`/api/workspace/agreement-templates/${saved.id}`, {
        body: newDraft,
        origin: "https://elsewhere.example",
      }),
      params(saved.id),
    ),
    await one.POST(
      request(`/api/workspace/agreement-templates/${saved.id}`, {
        body: { action: "delete" },
        origin: "https://elsewhere.example",
      }),
      params(saved.id),
    ),
  ]) {
    assert.deepEqual(await answers(response), { code: "forbidden", status: 403 });
  }

  // From this site, without the workspace's session.
  for (const response of [
    await list.GET(request("/api/workspace/agreement-templates")),
    await keep.POST(
      request(`/api/workspace/agreements/${envelopeId}/template`, {
        body: { name: "Taken" },
      }),
      params(envelopeId),
    ),
    await one.POST(
      request(`/api/workspace/agreement-templates/${saved.id}`, { body: newDraft }),
      params(saved.id),
    ),
    await one.POST(
      request(`/api/workspace/agreement-templates/${saved.id}`, {
        body: { action: "delete" },
      }),
      params(saved.id),
    ),
  ]) {
    assert.deepEqual(await answers(response), {
      code: "session_required",
      status: 401,
    });
  }

  assert.deepEqual(
    (await listTenantTemplates(database, presence.workspace.id)).map((item) => item.id),
    [saved.id],
  );
  assert.equal(await workspaceEnvelopes(presence.workspace.id), envelopes);
});

test("a save whose transaction fails is settled by reading under its lock: a template kept is returned with its PDF, one not kept loses its copy, and while that cannot be read the copy stays", async () => {
  const h = harness();
  const sender = await signUp(h, "settled");
  const presence = await senderPresence(h.tenant(), sender.token);
  const owner = workspaceOwnerRef(presence.workspace.id);
  const templatesDir = `users/${owner}/templates`;
  const envelopeId = await draft(h, presence, [
    person("Fern First", "fern"),
    person("Sol Second", "sol"),
  ]);
  const sourceBytes = (
    await storageService.getObject((await envelopeRow(envelopeId))!.sourcePdfKey)
  ).body;
  const isInsert = (text: string) =>
    text.includes("INSERT INTO dual_tenant_agreement_templates");
  const isReadBack = (text: string) =>
    text.includes("SELECT id, name FROM dual_tenant_agreement_templates");
  const lost = new Error("Stand-in: the connection dropped.");
  const keep = (on: pg.Pool, name: string) =>
    saveTenantTemplate(h.tenant({ database: on }), presence, envelopeId, { name });
  const kept = async () =>
    (await listTenantTemplates(database, presence.workspace.id)).map((item) => item.id);

  // The COMMIT goes through and its answer is lost: found by its id, the
  // template is returned as saved, with its PDF.
  let inserted = false;
  let dropped = false;
  const commitLost = afterStatement(
    database,
    (text) => {
      inserted ||= isInsert(text);
      return inserted && !dropped && text === "COMMIT";
    },
    async () => {
      dropped = true;
      throw lost;
    },
  );
  const found = await keep(commitLost, "Committed, its answer lost");

  assert.ok(dropped, "the COMMIT's answer was lost");
  assert.equal(found.name, "Committed, its answer lost");
  assert.deepEqual(await kept(), [found.id]);
  assert.deepEqual(
    (
      await storageService.getObject(
        buildTemplatePdfKey({ templateId: found.id, userId: owner }),
      )
    ).body,
    sourceBytes,
  );

  // Refused before its COMMIT: no such template, so its copy is removed
  // and the save's own failure is reported.
  const pdfsBefore = await storedPdfs(templatesDir);

  await assert.rejects(
    keep(
      afterStatement(database, isInsert, async () => {
        throw lost;
      }),
      "Never kept",
    ),
    (error: unknown) => error === lost,
  );
  assert.deepEqual(await kept(), [found.id]);
  assert.deepEqual(await storedPdfs(templatesDir), pdfsBefore);

  // Refused, and reading back fails too: whether it was kept is not known,
  // so its copy stays, and the save's own failure is reported.
  const unreadable = new Error("Stand-in: the database went away.");

  await assert.rejects(
    keep(
      afterStatement(
        afterStatement(database, isInsert, async () => {
          throw lost;
        }),
        isReadBack,
        async () => {
          throw unreadable;
        },
      ),
      "Not known",
    ),
    (error: unknown) => error === lost,
  );
  assert.deepEqual(await kept(), [found.id]);
  assert.equal((await storedPdfs(templatesDir)).length, pdfsBefore.length + 1);
});

test("a template saved before record versions, one the release before kept from a two-guest version 2 agreement included, keeps its original layout and starts a private two-guest version 2 draft", async () => {
  const h = harness();
  const sender = await signUp(h, "earlier");
  const presence = await senderPresence(h.tenant(), sender.token);
  const workspaceId = presence.workspace.id;
  const owner = workspaceOwnerRef(workspaceId);

  // Two guests named one by one: a record version 2 agreement.
  const sourceId = await draft(h, presence, peopleOf(2, SOURCE_NAMES), 2);
  const { layout, signerIds } = await placeFields(h, presence, sourceId);
  const sourceBytes = (
    await storageService.getObject((await envelopeRow(sourceId))!.sourcePdfKey)
  ).body;

  // Kept now, it is a version 2 template of two roles.
  const current = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement",
    roleNames: ["Supplier", "Buyer"],
  });
  const currentRow = (await templateRow(current.id))!;

  assert.equal(currentRow.recordVersion, 2);

  // The release before kept the same agreement with the statement it had,
  // which names no version (and its own copy of the PDF): the default
  // makes it version 1, whatever it was kept from.
  const earlierId = randomUUID();
  const earlierKey = buildTemplatePdfKey({ templateId: earlierId, userId: owner });

  await storageService.putObject({
    body: sourceBytes,
    contentType: "application/pdf",
    key: earlierKey,
  });
  await database.query(
    `insert into dual_tenant_agreement_templates (
       id, workspace_id, name, source_pdf_key, source_pdf_filename,
       source_pdf_size_bytes, source_sha256, page_count, roles, fields,
       created_at, updated_at
     )
     select $2, workspace_id, 'Supply agreement (kept before)', $3,
            source_pdf_filename, source_pdf_size_bytes, source_sha256,
            page_count, roles, fields, created_at - 1, updated_at - 1
     from dual_tenant_agreement_templates where id = $1`,
    [current.id, earlierId, earlierKey],
  );

  const earlier = (await templateRow(earlierId))!;

  assert.equal(earlier.recordVersion, 1);
  assert.deepEqual(earlier.roles, currentRow.roles);
  assert.deepEqual(earlier.fields, currentRow.fields);
  assert.deepEqual(
    (await listTenantTemplates(database, workspaceId)).map((item) => [
      item.id,
      item.roleNames,
    ]),
    [
      [current.id, ["Supplier", "Buyer"]],
      [earlierId, ["Supplier", "Buyer"]],
    ],
  );

  // Either template starts a fresh private agreement with its original PDF and layout.
  const guests = peopleOf(2);

  for (const templateId of [earlierId, current.id]) {
    const used = await createTenantDraftFromTemplate(h.tenant(), presence, templateId, {
      guests,
      title: "Supply agreement again",
    });
    const made = (await envelopeRow(used.envelopeId))!;
    const madeSigners = await storedSigners(used.envelopeId);
    const madeFields = await storedFields(used.envelopeId);

    assert.equal(made.recordVersion, 2);
    assert.equal(made.sourcePdfHash, sha256(sourceBytes));
    assert.deepEqual((await storageService.getObject(made.sourcePdfKey)).body, sourceBytes);
    assert.deepEqual(
      madeSigners.map(({ email, name, signOrder }) => ({ email, name, signOrder })),
      guests.map((guest, index) => ({ ...guest, signOrder: index + 1 })),
    );
    assert.deepEqual(
      geometry(madeFields, slots(madeSigners.map((signer) => signer.id))),
      geometry(layout, slots(signerIds)),
    );
    assert.deepEqual(labels(madeFields), labels(earlier.fields));
  }

  // The version 1 template takes two guests, never three.
  const envelopes = await workspaceEnvelopes(workspaceId);

  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), presence, earlierId, {
      guests: peopleOf(3),
      title: "Supply agreement for three",
    }),
    (error: unknown) =>
      isTenantError("invalid_request")(error) &&
      /exactly two guests/.test((error as Error).message),
  );
  assert.equal(await workspaceEnvelopes(workspaceId), envelopes);
  assert.deepEqual(await templateRow(earlierId), earlier);
  assert.deepEqual(await templateRow(current.id), currentRow);
});

test("agreements of one, two, three and ten guests named one by one are kept as version 2 templates of as many roles, each starting a version 2 draft of as many new guests in order, with the same PDF and layout", async () => {
  const h = harness();
  const sender = await signUp(h, "counted");
  const presence = await senderPresence(h.tenant(), sender.token);
  const workspaceId = presence.workspace.id;
  const dualCalls = h.standIn.requests.length;
  const mail = outbox.length;
  const roleLabels = (count: number) =>
    Array.from({ length: count }, (_, index) => `Role ${String(index + 1)}`);

  for (const count of [1, 2, 3, 10]) {
    const sourceId = await draft(h, presence, peopleOf(count, SOURCE_NAMES), 2);
    const source = (await envelopeRow(sourceId))!;
    const sourceFields = await storedFields(sourceId);
    const sourceIds = (await storedSigners(sourceId)).map((signer) => signer.id);

    // One label per guest, no more and no fewer.
    for (const wrong of [count - 1, count + 1].filter((total) => total >= 1)) {
      await assert.rejects(
        saveTenantTemplate(h.tenant(), presence, sourceId, {
          name: "Miscounted",
          roleNames: roleLabels(wrong),
        }),
        isTenantError("invalid_request"),
      );
    }

    // Left unlabelled, each role is called by its place.
    const saved = await saveTenantTemplate(h.tenant(), presence, sourceId, {
      name: `Agreement of ${String(count)}`,
    });
    const template = (await templateRow(saved.id))!;
    const roleIds = template.roles.map((role) => role.id);
    const names = defaultTemplateRoleNames(count);

    assert.equal(template.recordVersion, 2);
    assert.deepEqual(template.roles.map((role) => role.name), names);
    assert.equal(new Set(roleIds).size, count);
    assert.equal(template.sourceSha256, source.sourcePdfHash);
    assert.deepEqual(
      geometry(template.fields, slots(roleIds)),
      geometry(sourceFields, slots(sourceIds)),
    );
    assert.deepEqual(
      labels(template.fields),
      names.map((name) => `${name} signs here`).sort(),
    );
    assert.deepEqual(
      (await listTenantTemplates(database, workspaceId)).find(
        (item) => item.id === saved.id,
      )?.roleNames,
      names,
    );

    // Used for as many new guests: a version 2 draft, in the roles' order.
    const guests = peopleOf(count);
    const used = await createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
      guests,
      title: `Agreement of ${String(count)}, again`,
    });
    const made = (await envelopeRow(used.envelopeId))!;
    const madeSigners = await storedSigners(used.envelopeId);

    assert.equal(made.recordVersion, 2);
    assert.equal(made.sourcePdfHash, source.sourcePdfHash);
    assert.deepEqual(
      madeSigners.map(
        ({ email, name, requireEmailCode, signingTokenHash, signOrder, status }) => ({
          email,
          name,
          requireEmailCode,
          signingTokenHash,
          signOrder,
          status,
        }),
      ),
      guests.map((guest, index) => ({
        ...guest,
        requireEmailCode: true,
        signingTokenHash: null,
        signOrder: index + 1,
        status: "pending",
      })),
    );
    assert.deepEqual(
      geometry(
        await storedFields(used.envelopeId),
        slots(madeSigners.map((signer) => signer.id)),
      ),
      geometry(sourceFields, slots(sourceIds)),
    );
  }

  // Saving and using asked nothing of Dual and mailed no one.
  assert.equal(h.standIn.requests.length, dualCalls);
  assert.equal(outbox.length, mail);
});

test("three roles keep their own fields, choices, radio group and required flags for three new guests in order: the draft is recorded under owner-update-v2, and the three sign in turn and are sealed against its own Dual record; another workspace sees none of it", async () => {
  const h = harness();
  const sender = await signUp(h, "witnessed");
  const stranger = await signUp(h, "elsewhere");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const strangerPresence = await senderPresence(h.tenant(), stranger.token);
  const workspaceId = presence.workspace.id;
  const sourcePeople = peopleOf(3, SOURCE_NAMES);
  const sourceId = await draft(h, presence, sourcePeople, 2);
  const { layout, signerIds } = await placeThreeRoles(h, presence, sourceId);
  const source = (await envelopeRow(sourceId))!;
  const sourceBytes = (await storageService.getObject(source.sourcePdfKey)).body;
  const sourceFields = await storedFields(sourceId);
  const sourceSigners = await storedSigners(sourceId);
  const dualCalls = h.standIn.requests.length;
  const mail = outbox.length;

  const saved = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement, witnessed",
    roleNames: ["Supplier", "Buyer", "Witness"],
  });
  const template = (await templateRow(saved.id))!;
  const roleIds = template.roles.map((role) => role.id);

  // Version 2, three roles in order, each with its own guest's fields and
  // nothing of the agreement it came from.
  assert.equal(template.recordVersion, 2);
  assert.deepEqual(template.roles.map((role) => role.name), ["Supplier", "Buyer", "Witness"]);
  assert.equal(template.sourceSha256, sha256(sourceBytes));
  assert.deepEqual((await storageService.getObject(template.sourcePdfKey)).body, sourceBytes);
  assert.deepEqual(geometry(template.fields, slots(roleIds)), geometry(layout, slots(signerIds)));
  assert.deepEqual(labels(template.fields), [
    "Buyer signs here",
    "Delivery",
    "Insured",
    "Net 30",
    "Net 60",
    "Purchase order number",
    "Supplier signs here",
    "Witness signs here",
  ]);

  for (const kept of [
    ...sourcePeople.flatMap((guest) => [guest.name, guest.email]),
    sourceId,
    source.sourcePdfKey,
    ...signerIds,
  ]) {
    assert.ok(!template.everything.includes(kept), kept);
  }

  assert.deepEqual(await envelopeRow(sourceId), source);
  assert.deepEqual(await storedFields(sourceId), sourceFields);
  assert.deepEqual(await storedSigners(sourceId), sourceSigners);

  // Another workspace can neither keep this agreement nor list, use or
  // delete this template.
  await assert.rejects(
    saveTenantTemplate(h.tenant(), strangerPresence, sourceId, { name: "Taken" }),
    isTenantError("not_found"),
  );
  assert.deepEqual(await listTenantTemplates(database, strangerPresence.workspace.id), []);
  await assert.rejects(
    createTenantDraftFromTemplate(h.tenant(), strangerPresence, saved.id, {
      guests: peopleOf(3),
      title: "Taken",
    }),
    isTenantError("not_found"),
  );
  await assert.rejects(
    deleteTenantTemplate(h.tenant(), strangerPresence, saved.id),
    isTenantError("not_found"),
  );
  assert.equal(await workspaceEnvelopes(strangerPresence.workspace.id), 0);
  assert.deepEqual(await templateRow(saved.id), template);

  // Used for three new guests: each takes the fields of the role in their
  // place, with nothing entered.
  const guests = peopleOf(3);
  const used = await createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
    guests,
    title: "Supply agreement, witnessed again",
  });
  const made = (await envelopeRow(used.envelopeId))!;
  const madeSigners = await storedSigners(used.envelopeId);
  const madeFields = await storedFields(used.envelopeId);
  const madeIds = madeSigners.map((signer) => signer.id);
  const whose = (label: string) =>
    madeIds.indexOf(madeFields.find((field) => field.label === label)!.signerId);

  assert.equal(made.recordVersion, 2);
  assert.equal(made.status, "draft");
  assert.equal(made.sourcePdfHash, template.sourceSha256);
  assert.notEqual(made.sourcePdfKey, template.sourcePdfKey);
  assert.deepEqual(
    madeSigners.map((signer) => [
      signer.signOrder,
      signer.name,
      signer.email,
      signer.requireEmailCode,
      signer.signingTokenHash,
      signer.status,
    ]),
    guests.map((guest, index) => [index + 1, guest.name, guest.email, true, null, "pending"]),
  );
  assert.deepEqual(geometry(madeFields, slots(madeIds)), geometry(layout, slots(signerIds)));
  assert.deepEqual(labels(madeFields), labels(template.fields));
  assert.deepEqual(
    ["Supplier signs here", "Delivery", "Buyer signs here", "Net 30", "Net 60", "Witness signs here", "Insured", "Purchase order number"].map(whose),
    [0, 0, 1, 1, 1, 2, 2, 2],
  );
  assert.ok(
    madeFields.every(
      (field) =>
        field.value === null &&
        field.imageKey === null &&
        field.checked === null &&
        field.inputMethod === null &&
        field.submittedAt === null,
    ),
  );
  assert.equal(
    (await readTenantDraftEditor(database, workspaceId, used.envelopeId))?.editable,
    true,
  );
  assert.equal(await readTenantAgreement(database, used.envelopeId), null);
  assert.deepEqual(
    (
      await database.query<{ event: string }>(
        `select event from audit_events where envelope_id = $1 order by created_at, id`,
        [used.envelopeId],
      )
    ).rows.map((row) => row.event),
    ["created"],
  );

  // Saving and using asked nothing of Dual and mailed no one.
  assert.equal(h.standIn.requests.length, dualCalls);
  assert.equal(outbox.length, mail);

  // Recorded as any version 2 draft: owner-update-v2, its three guests
  // frozen with the template's layout, role by role.
  await recordAgreement(h.tenant(), presence, used.envelopeId);

  let agreement = (await readTenantAgreement(database, used.envelopeId))!;

  assert.equal(agreement.policy, "owner-update-v2");
  assert.equal(agreement.signerCount, 3);
  assert.equal(agreement.recordVersion, 2);
  assert.equal(agreement.sourceSha256, template.sourceSha256);
  assert.deepEqual(
    frozenGeometry(agreement.manifest),
    roleIds.map((roleId) =>
      asFrozen(template.fields.filter((field) => field.signerId === roleId)),
    ),
  );
  assert.equal(outbox.length, mail);

  // Sent: only the first guest is invited. Each then signs their own
  // fields in turn, and the next is invited only once Dual has the
  // signature before theirs.
  await sendAgreement(h.tenant(), presence, used.envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });

  const invited = () =>
    outbox
      .slice(mail)
      .filter((message) => message.template === "signing_invitation")
      .map((message) => message.to);
  const answer = (
    field: StoredField,
    name: string,
  ): SigningFieldSubmission => {
    switch (field.type) {
      case "signature":
        return { fieldId: field.id!, inputMethod: "typed", type: "signature", value: name };
      case "dropdown":
        return { fieldId: field.id!, type: "dropdown", value: "Sea" };
      case "radio":
        return { checked: field.label === "Net 30", fieldId: field.id!, type: "radio" };
      case "checkbox":
        return { checked: true, fieldId: field.id!, type: "checkbox" };
      default:
        return { fieldId: field.id!, type: "text", value: "PO-4471" };
    }
  };

  assert.deepEqual(invited(), [guests[0]!.email]);

  for (const [index, guest] of guests.entries()) {
    await signAs(
      guest,
      madeFields
        .filter((field) => field.signerId === madeIds[index])
        .map((field) => answer(field, guest.name)),
    );

    for (let round = 0; round < 2; round += 1) {
      await advanceTenantAgreement(h.tenant(), used.envelopeId);
    }

    assert.deepEqual(
      invited(),
      guests.slice(0, Math.min(index + 2, guests.length)).map((next) => next.email),
    );
  }

  // Sealed, completed on Dual, and published: the record is this
  // agreement's own, of three guests, and holds the sealed PDF's SHA-256.
  agreement = (await readTenantAgreement(database, used.envelopeId))!;
  assert.ok(agreement.completionReleasedAt);

  const signed = await getWorkspaceEnvelopeDownload(
    workspaceId,
    used.envelopeId,
    "signed",
    { database },
  );
  const finalSha256 = sha256((await storageService.getObject(signed.key)).body);
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), null);
  const record = holderRecord(agreement) as {
    final_sha256: string;
    object_id: string;
    policy: string;
    signer_count: number;
    stages: Array<{ snapshot: Record<string, string>; stage: string }>;
  };

  assert.equal(record.policy, "owner-update-v2");
  assert.equal(record.signer_count, 3);
  assert.deepEqual(record.stages.map((entry) => entry.stage), tenantV2Stages(3));
  assert.equal(record.object_id, agreement.objectId);
  assert.equal(record.stages[0]!.snapshot.source_sha256, template.sourceSha256);
  assert.equal(record.final_sha256, finalSha256);
  assertPrivateFingerprint(h.standIn.smartObjects.get(agreement.objectId!)!.custom);

  // What the guests entered stays with the agreement; the template is as
  // it was.
  assert.deepEqual(await templateRow(saved.id), template);
});

test("a template saved as parallel invites its three roles' new guests together at Send: each signs only their own fields in any order, the last signature remaining, however concurrent, seals one PDF with every guest's fields, and Dual records the five stages once each in role order; a template saved as before stays ordered and hands over in turn", async () => {
  const h = harness();
  const sender = await signUp(h, "parallel");

  await fund(h, sender);

  const presence = await senderPresence(h.tenant(), sender.token);
  const workspaceId = presence.workspace.id;
  const templatesDir = `users/${workspaceOwnerRef(workspaceId)}/templates`;
  const sourceId = await draft(h, presence, peopleOf(3, SOURCE_NAMES), 2);
  const { layout, signerIds } = await placeThreeRoles(h, presence, sourceId);
  const source = (await envelopeRow(sourceId))!;
  const dualCalls = h.standIn.requests.length;
  const mail = outbox.length;
  const executes = () => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);

  // A routing this app does not know is refused before anything is read or
  // kept.
  for (const routing of ["sequential", "Parallel", null, 2, ""]) {
    await assert.rejects(
      saveTenantTemplate(h.tenant(), presence, sourceId, {
        name: "Supply agreement",
        routing,
      }),
      isTenantError("invalid_request"),
      String(routing),
    );
  }

  assert.deepEqual(await storedPdfs(templatesDir), []);
  assert.deepEqual(await listTenantTemplates(database, workspaceId), []);

  // Saved without a routing, as every template before: ordered. Saved as
  // parallel: version 2, the same PDF and the same fields, role by role.
  const inTurn = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement, in turn",
  });
  const saved = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement, any order",
    roleNames: ["Supplier", "Buyer", "Witness"],
    routing: "parallel",
  });
  const template = (await templateRow(saved.id))!;
  const roleIds = template.roles.map((role) => role.id);
  const listed = await listTenantTemplates(database, workspaceId);

  assert.equal((await templateRow(inTurn.id))!.routing, "ordered");
  assert.equal(template.routing, "parallel");
  assert.equal(template.recordVersion, 2);
  assert.deepEqual(geometry(template.fields, slots(roleIds)), geometry(layout, slots(signerIds)));
  assert.deepEqual(
    [inTurn.id, saved.id].map((id) => {
      const item = listed.find((candidate) => candidate.id === id)!;

      return [item.routing, item.roleNames];
    }),
    [
      ["ordered", defaultTemplateRoleNames(3)],
      ["parallel", ["Supplier", "Buyer", "Witness"]],
    ],
  );
  assert.deepEqual(await envelopeRow(sourceId), source);

  // Used for three new guests: a version 2 draft marked parallel, each
  // guest with exactly their role's fields, nothing entered.
  const guests = peopleOf(3);
  const used = await createTenantDraftFromTemplate(h.tenant(), presence, saved.id, {
    guests,
    title: "Supply agreement, any order",
  });
  const made = (await envelopeRow(used.envelopeId))!;
  const madeSigners = await storedSigners(used.envelopeId);
  const madeFields = await storedFields(used.envelopeId);
  const madeIds = madeSigners.map((signer) => signer.id);

  assert.equal(made.recordVersion, 2);
  assert.equal(made.routing, "parallel");
  assert.equal(made.sourcePdfHash, template.sourceSha256);
  assert.deepEqual(
    madeSigners.map((signer) => [signer.signOrder, signer.email, signer.status]),
    guests.map((guest, index) => [index + 1, guest.email, "pending"]),
  );
  assert.deepEqual(geometry(madeFields, slots(madeIds)), geometry(layout, slots(signerIds)));
  assert.deepEqual(labels(madeFields), labels(template.fields));
  assert.ok(madeFields.every((field) => field.submittedAt === null));

  // Saving and using asked nothing of Dual and mailed no one.
  assert.equal(h.standIn.requests.length, dualCalls);
  assert.equal(outbox.length, mail);

  // Recorded: owner-update-v2 as any version 2 draft, its manifest frozen
  // with the guests in their places and naming its routing.
  await recordAgreement(h.tenant(), presence, used.envelopeId);

  let agreement = (await readTenantAgreement(database, used.envelopeId))!;
  const manifest = JSON.parse(agreement.manifest.toString("utf8")) as {
    routing?: string;
    signers: Array<{ email: string; position: number }>;
  };

  assert.equal(agreement.policy, "owner-update-v2");
  assert.equal(agreement.signerCount, 3);
  assert.equal(agreement.draftRouting, "parallel");
  assert.equal(manifest.routing, "parallel");
  assert.deepEqual(
    manifest.signers.map((signer) => [signer.position, signer.email]),
    guests.map((guest, index) => [index + 1, guest.email]),
  );
  assert.deepEqual(
    frozenGeometry(agreement.manifest),
    roleIds.map((roleId) =>
      asFrozen(template.fields.filter((field) => field.signerId === roleId)),
    ),
  );
  assert.equal(outbox.length, mail);

  // Sent: every guest has their turn, given in the sending transaction on
  // the one issued action read back, and each invitation goes out once,
  // before anyone signs.
  const sent = await sendAgreement(h.tenant(), presence, used.envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  const issued = latestWrite(await readTenantWrites(database, used.envelopeId), "issued")!;
  const invited = () =>
    outbox
      .slice(mail)
      .filter((message) => message.template === "signing_invitation")
      .map((message) => message.to);
  const statuses = async () =>
    (await storedSigners(used.envelopeId)).map((signer) => signer.status);
  const sentEvents = await database.query(
    `select 1 from audit_events where envelope_id = $1 and event = 'sent'`,
    [used.envelopeId],
  );
  let invitations = await readTenantInvitations(database, used.envelopeId);

  assert.equal(sent.routing, "parallel");
  assert.deepEqual(
    sent.deliveries?.map((delivery) => [delivery.position, delivery.guest, delivery.outcome]),
    guests.map((guest, index) => [index + 1, guest.name, "sent"]),
  );
  assert.deepEqual(invited(), guests.map((guest) => guest.email));
  assert.deepEqual(await statuses(), ["notified", "notified", "notified"]);
  // Notified together, each marked as given their turn with the others: the
  // only signers the one-notified-signer index leaves out.
  assert.deepEqual(await parallelTurns(used.envelopeId), [true, true, true]);
  assert.equal(sentEvents.rowCount, 1);
  assert.deepEqual(
    invitations.map((invitation) => [
      invitation.position,
      invitation.signerId,
      invitation.routing,
      invitation.state,
      invitation.attempts,
      invitation.predecessorStep,
      invitation.predecessorActionId,
    ]),
    madeIds.map((id, index) => [index + 1, id, "parallel", "sent", 1, "issued", issued.resultId]),
  );
  assert.equal(new Set(invitations.map((invitation) => invitation.activatedAt)).size, 1);

  let view = await tenantAgreementView(database, workspaceId, used.envelopeId, Date.now());

  assert.equal(view.record?.routing, "parallel");
  assert.equal(view.next.step, "wait_signed_1");
  assert.match(view.next.detail, /0 of 3 guests have signed/);

  const tokens: string[] = [];

  for (const guest of guests) {
    tokens.push(await checkIn(guest));
  }

  const fieldsOf = (index: number) =>
    madeFields
      .filter((field) => field.signerId === madeIds[index])
      .map((field) => answerFor(field, guests[index]!.name));
  const executedAtSend = executes();

  // The last guest in role order signs first; the same link pressed twice
  // at once is taken once.
  const twice = await Promise.allSettled([
    submitWith(tokens[2]!, fieldsOf(2)),
    submitWith(tokens[2]!, fieldsOf(2)),
  ]);

  assert.deepEqual(
    twice.map((outcome) => outcome.status).sort(),
    ["fulfilled", "rejected"],
  );
  assert.deepEqual(await statuses(), ["notified", "notified", "signed"]);

  // Nothing is sealed, and Dual records nothing before the first guest in
  // role order has signed; no one is invited again.
  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), used.envelopeId);
  }

  assert.equal((await envelopeRow(used.envelopeId))!.status, "sent");
  assert.equal((await envelopeRow(used.envelopeId))!.signedPdfKey, null);
  assert.equal(executes(), executedAtSend);
  assert.deepEqual(invited(), guests.map((guest) => guest.email));

  view = await tenantAgreementView(database, workspaceId, used.envelopeId, Date.now());
  assert.match(view.next.detail, /1 of 3 guests have signed/);

  // The two remaining sign at the same moment: both are taken, and only the
  // one that is last under the envelope's lock seals, with everything.
  await Promise.all([
    submitWith(tokens[0]!, fieldsOf(0)),
    submitWith(tokens[1]!, fieldsOf(1)),
  ]);

  const events = await database.query<{ event: string }>(
    `select event from audit_events where envelope_id = $1 and event in ('signed', 'completed')`,
    [used.envelopeId],
  );
  const sealed = (await envelopeRow(used.envelopeId))!;

  assert.deepEqual(await statuses(), ["signed", "signed", "signed"]);
  assert.equal(sealed.status, "completed");
  assert.deepEqual(
    events.rows.map((row) => row.event).sort(),
    ["completed", "signed", "signed", "signed"],
  );
  assert.ok(
    (await storedFields(used.envelopeId)).every((field) => field.submittedAt !== null),
    "every guest's fields are stored",
  );

  // One sealed PDF, with the text field of the guest who signed first and
  // the choice of one who signed at the same moment as the last.
  const sealedText = await extractPdfText(
    (await storageService.getObject(sealed.signedPdfKey!)).body,
  );

  assert.match(sealedText, /PO-4471/);
  assert.match(sealedText, /\bSea\b/);

  // Dual: signed_1, signed_2, signed_3 and completed, each sent once, in
  // role order, at rising numbers, the object's whole history exactly the
  // five actions.
  for (let round = 0; round < 5; round += 1) {
    await advanceTenantAgreement(h.tenant(), used.envelopeId);
  }

  agreement = (await readTenantAgreement(database, used.envelopeId))!;
  assert.ok(agreement.completionReleasedAt);

  const writes = await readTenantWrites(database, used.envelopeId);
  const stages = tenantV2Stages(3);
  const nonces = stages.map((stage) => latestWrite(writes, stage)!.nonce!);

  for (const stage of stages) {
    const attempts = writes.filter((write) => write.step === stage);

    assert.equal(attempts.length, 1, `${stage} was sent once`);
    assert.equal(attempts[0]!.settled, "confirmed");
  }

  assert.deepEqual([...nonces].sort((left, right) => left - right), nonces);
  assert.equal(new Set(nonces).size, stages.length);
  assert.equal(executes(), executedAtSend + 4);
  assert.deepEqual(
    h.standIn.smartObjects
      .get(agreement.objectId!)!
      .history.map((change) => [change.action_name, change.action_id]),
    stages.map((stage, index) => [
      index === 0 ? "mint" : "update",
      latestWrite(writes, stage)!.resultId,
    ]),
  );

  // Each guest's evidence: their own turn from Send on the issued action,
  // linked to the evidence before theirs in role order; the third keeps
  // their true signature, the first one given.
  const evidence = await Promise.all(
    [1, 2, 3].map(async (position) =>
      (await readSignerEvidence(database, used.envelopeId, position))!,
    ),
  );
  const documents = evidence.map(
    (row) =>
      JSON.parse(row.evidence.toString("utf8")) as {
        manifest_sha256: string;
        position: number;
        predecessor_evidence_sha256: string;
        signature: { at: number; audit_sequence: number };
        signer: { email: string };
        turn: { predecessor_action_id: string; predecessor_step: string };
      },
  );

  documents.forEach((document, index) => {
    // Committed to the manifest that names the routing.
    assert.equal(document.manifest_sha256, agreement.manifestSha256);
    assert.equal(document.position, index + 1);
    assert.equal(document.signer.email, guests[index]!.email);
    assert.equal(document.turn.predecessor_step, "issued");
    assert.equal(document.turn.predecessor_action_id, issued.resultId);
    assert.equal(
      document.predecessor_evidence_sha256,
      index === 0 ? "" : evidence[index - 1]!.evidenceSha256,
    );
  });
  assert.ok(documents[2]!.signature.audit_sequence < documents[0]!.signature.audit_sequence);
  assert.ok(documents[2]!.signature.audit_sequence < documents[1]!.signature.audit_sequence);
  assert.ok(documents[2]!.signature.at <= documents[0]!.signature.at);

  // The public record is that of any version 2 agreement of three guests:
  // nothing about how they were invited, and the sealed PDF's digest.
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), null);
  const record = holderRecord(agreement) as {
    final_sha256: string;
    policy: string;
    signer_count: number;
    stages: Array<{ stage: string }>;
  };
  const signed = await getWorkspaceEnvelopeDownload(
    workspaceId,
    used.envelopeId,
    "signed",
    { database },
  );

  assert.equal(record.policy, "owner-update-v2");
  assert.equal(record.signer_count, 3);
  assert.deepEqual(record.stages.map((entry) => entry.stage), stages);
  assert.equal(record.final_sha256, sha256((await storageService.getObject(signed.key)).body));
  assert.equal(signed.key, sealed.signedPdfKey);
  assert.ok(!JSON.stringify(record).includes("parallel"));

  // The certificate sealed with it lists the three signatures, the audit
  // chain as it stood under the lock.
  const certificate = await getWorkspaceEnvelopeDownload(
    workspaceId,
    used.envelopeId,
    "evidence",
    { database },
  );
  const certificateText = await extractPdfText(
    (await storageService.getObject(certificate.key)).body,
  );

  assert.equal((certificateText.match(/\| signed \|/g) ?? []).length, 3);

  for (const guest of guests) {
    assert.ok(certificateText.includes(guest.email), guest.name);
  }

  // Looked at again, nothing is sent twice: no write, no invitation, no
  // completion email.
  const completionMail = () =>
    outbox.filter((message) => message.template === "completion_notification").length;
  const settled = [executes(), invited().length, completionMail()];

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), used.envelopeId);
  }

  await checkAgreement(h.tenant(), presence, used.envelopeId);
  invitations = await readTenantInvitations(database, used.envelopeId);
  assert.deepEqual([executes(), invited().length, completionMail()], settled);
  assert.deepEqual(
    invitations.map((invitation) => [invitation.state, invitation.attempts]),
    [["sent", 1], ["sent", 1], ["sent", 1]],
  );

  // The template saved as before stays ordered: its draft's manifest names
  // no routing, Send invites only the first guest, and the next is invited
  // once Dual has the signature before theirs.
  const inTurnGuests = peopleOf(3);
  const ordered = await createTenantDraftFromTemplate(h.tenant(), presence, inTurn.id, {
    guests: inTurnGuests,
    title: "Supply agreement, in turn",
  });

  assert.equal((await envelopeRow(ordered.envelopeId))!.routing, "ordered");
  await recordAgreement(h.tenant(), presence, ordered.envelopeId);
  assert.ok(
    !Object.hasOwn(
      JSON.parse(
        (await readTenantAgreement(database, ordered.envelopeId))!.manifest.toString("utf8"),
      ) as object,
      "routing",
    ),
  );

  const orderedSent = await sendAgreement(h.tenant(), presence, ordered.envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  const orderedStatuses = async () =>
    (await storedSigners(ordered.envelopeId)).map((signer) => signer.status);
  const orderedFields = await storedFields(ordered.envelopeId);
  const orderedIds = (await storedSigners(ordered.envelopeId)).map((signer) => signer.id);

  assert.equal(orderedSent.routing, undefined);
  assert.equal(orderedSent.delivery, "sent");
  assert.deepEqual(await orderedStatuses(), ["notified", "pending", "pending"]);
  assert.deepEqual(await parallelTurns(ordered.envelopeId), [false, false, false]);

  // An ordered agreement still has one guest whose turn it is, as the
  // database keeps it: a second is refused.
  await assert.rejects(
    database.query(
      `update signers set status = 'notified' where envelope_id = $1 and sign_order = 2`,
      [ordered.envelopeId],
    ),
    (error: unknown) =>
      (error as { code?: string }).code === "23505" &&
      (error as { constraint?: string }).constraint === "idx_signers_single_notified",
  );
  assert.deepEqual(await orderedStatuses(), ["notified", "pending", "pending"]);
  assert.deepEqual(
    (await readTenantInvitations(database, ordered.envelopeId)).map((invitation) => [
      invitation.position,
      invitation.routing,
      invitation.predecessorStep,
    ]),
    [[1, "ordered", "issued"]],
  );

  await signAs(
    inTurnGuests[0]!,
    orderedFields
      .filter((field) => field.signerId === orderedIds[0])
      .map((field) => answerFor(field, inTurnGuests[0]!.name)),
  );

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), ordered.envelopeId);
  }

  assert.deepEqual(await orderedStatuses(), ["signed", "notified", "pending"]);
  assert.deepEqual(
    (await readTenantInvitations(database, ordered.envelopeId)).map((invitation) => [
      invitation.position,
      invitation.predecessorStep,
    ]),
    [
      [1, "issued"],
      [2, "signed_1"],
    ],
  );
});

test("a template's roles and its guests match one to one: a wrong number of guests is refused before the template's PDF is read, and an unknown record version, roles that do not fit it, a role twice, a role without a label or a field of no role make no draft; the table refuses the contradictions it can see", async () => {
  const h = harness();
  const sender = await signUp(h, "mismatched");
  const presence = await senderPresence(h.tenant(), sender.token);
  const workspaceId = presence.workspace.id;
  const owner = workspaceOwnerRef(workspaceId);
  const templatesDir = `users/${owner}/templates`;
  const envelopesDir = `users/${owner}/envelopes`;
  const keep = (envelopeId: string, input: Record<string, unknown> = {}) =>
    saveTenantTemplate(h.tenant(), presence, envelopeId, {
      name: "Supply agreement",
      ...input,
    });
  const threeSource = await draft(h, presence, peopleOf(3, SOURCE_NAMES), 2);
  const twoSource = await draft(h, presence, peopleOf(2, SOURCE_NAMES));

  // Saving: one label per guest, each different, and only an agreement of
  // a record version this app knows, its guests in their places.
  for (const roleNames of [
    ["Supplier", "Buyer"],
    ["Supplier", "Buyer", "Witness", "Notary"],
    ["Supplier", "Buyer", "buyer"],
  ]) {
    await assert.rejects(keep(threeSource, { roleNames }), isTenantError("invalid_request"));
  }

  await assert.rejects(
    keep(twoSource, { roleNames: ["Supplier", "Buyer", "Witness"] }),
    isTenantError("invalid_request"),
  );

  await database.query(`update envelopes set tenant_record_version = 3 where id = $1`, [threeSource]);
  await assert.rejects(keep(threeSource), isTenantError("mismatch"));
  await database.query(`update envelopes set tenant_record_version = 2 where id = $1`, [threeSource]);

  await database.query(
    `update signers set sign_order = 7 where envelope_id = $1 and sign_order = 3`,
    [threeSource],
  );
  await assert.rejects(keep(threeSource), isTenantError("not_ready"));
  await database.query(
    `update signers set sign_order = 3 where envelope_id = $1 and sign_order = 7`,
    [threeSource],
  );

  assert.deepEqual(await listTenantTemplates(database, workspaceId), []);
  assert.deepEqual(await storedPdfs(templatesDir), []);

  const three = await keep(threeSource);
  const two = await keep(twoSource);
  const usable = (await templateRow(three.id))!;

  // Using: exactly one guest per role, each a different person with a
  // name and an address, checked before the template's PDF is read.
  const reads: string[] = [];
  const watched = h.tenant({ storage: () => watchedStorage(reads) });
  const instantiateTemplate = (context: TenantContext, templateId: string, guests: unknown) =>
    createTenantDraftFromTemplate(context, presence, templateId, {
      guests,
      title: "Supply agreement again",
    });
  const unusable = (error: unknown) =>
    isTenantError("conflict")(error) &&
    /can no longer be used/.test((error as Error).message);
  const envelopes = await workspaceEnvelopes(workspaceId);
  const pdfs = await storedPdfs(envelopesDir);
  const dualCalls = h.standIn.requests.length;
  const mail = outbox.length;
  const [ada, ben, cy, di] = peopleOf(4);
  const wrongGuests: Array<[string, unknown]> = [
    [three.id, [ada, ben]],
    [three.id, [ada, ben, cy, di]],
    [three.id, []],
    [three.id, "Ada, Ben and Cy"],
    [three.id, [ada, ben, { ...cy, email: ada!.email.toUpperCase() }]],
    [three.id, [ada, ben, { email: cy!.email }]],
    [two.id, [ada, ben, cy]],
    [two.id, [ada]],
  ];

  for (const [templateId, guests] of wrongGuests) {
    await assert.rejects(instantiateTemplate(watched, templateId, guests), isTenantError("invalid_request"));
  }

  assert.deepEqual(reads, []);

  // The table refuses a version it does not know, and roles that do not
  // fit the version.
  const ROLES_CHECK = "dual_tenant_agreement_templates_roles_check";
  const VERSION_CHECK = "dual_tenant_agreement_templates_record_version_check";
  const violates =
    (...constraints: string[]) =>
    (error: unknown) =>
      constraints.includes((error as { constraint?: string }).constraint ?? "");

  for (const [templateId, change, refusedBy] of [
    [three.id, "set tenant_record_version = 1", [ROLES_CHECK]],
    [three.id, "set tenant_record_version = 3", [VERSION_CHECK, ROLES_CHECK]],
    [three.id, "set roles = '[]'::jsonb", [ROLES_CHECK]],
    [three.id, "set roles = '{}'::jsonb", [ROLES_CHECK]],
    [three.id, "set roles = roles || roles || roles || roles", [ROLES_CHECK]],
    [two.id, "set roles = roles || roles", [ROLES_CHECK]],
  ] as const) {
    await assert.rejects(
      database.query(`update dual_tenant_agreement_templates ${change} where id = $1`, [templateId]),
      violates(...refusedBy),
    );
  }

  assert.deepEqual(await templateRow(three.id), usable);

  // What the table cannot see is refused when the template is used: a
  // role twice, a role without a label, a field of no role. A template
  // whose roles cannot be used lists none.
  const restore = () =>
    database.query(
      `update dual_tenant_agreement_templates set roles = $2::jsonb, fields = $3::jsonb where id = $1`,
      [three.id, JSON.stringify(usable.roles), JSON.stringify(usable.fields)],
    );
  const listedRoles = async () =>
    (await listTenantTemplates(database, workspaceId)).find((item) => item.id === three.id)
      ?.roleNames;

  for (const [spoil, listed] of [
    [
      () =>
        database.query(
          `update dual_tenant_agreement_templates set roles = jsonb_set(roles, '{1,id}', roles->0->'id') where id = $1`,
          [three.id],
        ),
      [],
    ],
    [
      () =>
        database.query(
          `update dual_tenant_agreement_templates set roles = jsonb_set(roles, '{2,name}', '" "'::jsonb) where id = $1`,
          [three.id],
        ),
      [],
    ],
    [
      () =>
        database.query(
          `update dual_tenant_agreement_templates set fields = jsonb_set(fields, '{0,signerId}', to_jsonb($2::text)) where id = $1`,
          [three.id, randomUUID()],
        ),
      defaultTemplateRoleNames(3),
    ],
  ] as const) {
    await spoil();
    assert.deepEqual(await listedRoles(), listed);
    await assert.rejects(instantiateTemplate(watched, three.id, [ada, ben, cy]), unusable);
    await restore();
  }

  assert.deepEqual(await templateRow(three.id), usable);

  // Were the table's checks ever not there, a version this app does not
  // know, or roles that do not fit theirs, would still list no roles and
  // make no draft (shown inside a transaction that is rolled back).
  const client = await database.connect();

  try {
    await client.query("begin");
    await client.query(
      `alter table dual_tenant_agreement_templates drop constraint ${VERSION_CHECK}, drop constraint ${ROLES_CHECK}`,
    );

    const inside = h.tenant({
      database: client as unknown as pg.Pool,
      storage: () => watchedStorage(reads),
    });

    for (const [templateId, change, guests] of [
      // A version this app does not know.
      [three.id, "set tenant_record_version = 3", [ada, ben, cy]],
      // Three distinct roles, and one, marked version 1.
      [three.id, "set tenant_record_version = 1", [ada, ben]],
      [two.id, "set roles = jsonb_build_array(roles->0)", [ada]],
    ] as const) {
      await client.query("savepoint spoiled");
      await client.query(
        `update dual_tenant_agreement_templates ${change} where id = $1`,
        [templateId],
      );
      assert.deepEqual(
        (await listTenantTemplates(client, workspaceId)).find(
          (item) => item.id === templateId,
        )?.roleNames,
        [],
      );
      await assert.rejects(instantiateTemplate(inside, templateId, guests), unusable);
      await client.query("rollback to savepoint spoiled");
    }
  } finally {
    await client.query("rollback").catch(() => undefined);
    client.release();
  }

  assert.deepEqual(await templateRow(three.id), usable);

  // createTenantDraft itself takes a layout only as one role per guest, in
  // signing order, each once, with no field of any other role.
  const pdf = await samplePdf();
  const [roleA, roleB] = [randomUUID(), randomUUID()];
  const signatureFor = (signerId: string, x: number): FieldPlacement => ({
    height: 0.07,
    label: "Signs here",
    page: 2,
    required: true,
    signerId,
    type: "signature",
    width: 0.3,
    x,
    y: 0.8,
  });

  for (const recordVersion of [1, 2] as const) {
    for (const layout of [
      { fields: [signatureFor(roleA, 0.1)], roleIds: [roleA] },
      {
        fields: [signatureFor(roleA, 0.1), signatureFor(roleA, 0.5)],
        roleIds: [roleA, roleA],
      },
      {
        fields: [
          signatureFor(roleA, 0.1),
          signatureFor(roleB, 0.5),
          signatureFor(randomUUID(), 0.5),
        ],
        roleIds: [roleA, roleB],
      },
    ]) {
      await assert.rejects(
        createTenantDraft(h.tenant(), presence, {
          filename: "supply-agreement.pdf",
          guests: [ada, ben],
          layout,
          pdf,
          recordVersion,
          title: "Supply agreement",
        }),
        isTenantError("invalid_request"),
      );
    }
  }

  // None of it made a draft or stored a PDF, read a template's PDF, asked
  // anything of Dual or mailed anyone.
  assert.deepEqual(reads, []);
  assert.equal(await workspaceEnvelopes(workspaceId), envelopes);
  assert.deepEqual(await storedPdfs(envelopesDir), pdfs);
  assert.equal(h.standIn.requests.length, dualCalls);
  assert.equal(outbox.length, mail);
});

test("a conditional template records and enforces both signing branches on Dual", async () => {
  const h = harness();
  const sender = await signUp(h, "conditional");
  await fund(h, sender);
  const presence = await senderPresence(h.tenant(), sender.token);
  const sourceId = await draft(h, presence, peopleOf(2, SOURCE_NAMES), 2);
  const template = await saveTenantTemplate(h.tenant(), presence, sourceId, {
    name: "Supply agreement by value",
    routing: "conditional",
    threshold: 5000,
  });
  const [listed] = await listTenantTemplates(database, presence.workspace.id);
  assert.equal(listed?.conditionalThreshold, 5000);
  assert.equal(listed?.routing, "conditional:5000");

  const countBefore = h.standIn.requests.length;
  const mailBefore = outbox.length;
  for (const routingValue of [undefined, -1, "5e3", "5000.0", 1_000_000_000]) {
    await assert.rejects(
      createTenantDraftFromTemplate(h.tenant(), presence, template.id, {
        guests: peopleOf(2), title: "Invalid value", routingValue,
      }),
      isTenantError("invalid_request"),
    );
  }
  assert.equal(h.standIn.requests.length, countBefore);
  assert.equal(outbox.length, mailBefore);

  const cases = [
    { value: 4999, plan: "1,1", together: true },
    { value: 5000, plan: "1,2", together: false },
  ];

  for (const { value, plan, together } of cases) {
    const guests = [1, 2].map((position) => ({
      email: `conditional-${value}-${position}@example.test`,
      name: `Fictional guest ${position}`,
    }));
    const before = outbox.length;
    const { envelopeId } = await createTenantDraftFromTemplate(h.tenant(), presence, template.id, {
      title: `Fictional threshold case ${value}`, guests, routingValue: value,
    });
    assert.equal((await envelopeRow(envelopeId))?.routing, `mixed:${plan}`);
    assert.equal(outbox.length, before);

    await recordAgreement(h.tenant(), presence, envelopeId);
    const opened = (await readTenantAgreement(database, envelopeId))!;
    const manifest = JSON.parse(opened.manifest.toString("utf8"));
    assert.deepEqual(manifest.routing_decision, { template_id: template.id, threshold: 5000, value });
    assert.equal(manifest.routing, `mixed:${plan}`);
    const native = h.standIn.smartObjects.get(opened.objectId!)!;
    assertPrivateFingerprint(native.custom);

    await sendAgreement(h.tenant(), presence, envelopeId, { confirm: true, expiresInDays: 7 });
    const invited = () => outbox.slice(before)
      .filter((message) => message.template === "signing_invitation")
      .map((message) => message.to);
    assert.deepEqual(invited(), guests.slice(0, together ? 2 : 1).map((guest) => guest.email));

    const fields = await storedFields(envelopeId);
    const signers = await storedSigners(envelopeId);
    for (const position of together ? [1, 0] : [0, 1]) {
      const guest = guests[position]!;
      await signAs(guest, fields
        .filter((field) => field.signerId === signers[position]!.id)
        .map((field) => answerFor(field, guest.name)));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await advanceTenantAgreement(h.tenant(), envelopeId);
      }
      assert.deepEqual(invited(), guests.map((candidate) => candidate.email));
    }

    const released = (await readTenantAgreement(database, envelopeId))!;
    assert.ok(released.completionReleasedAt);
    assert.equal(await tenantRecordDocument(database, released.businessRef), null);
    const completed = holderRecord(released) as {
      stages: Array<{ stage: string; snapshot: { routing_plan?: string } }>;
      final_sha256: string;
    };
    assert.deepEqual(completed.stages.map((step: { stage: string }) => step.stage), tenantV2Stages(2));
    assert.ok(completed.stages.every((step: { snapshot: { routing_plan?: string } }) => step.snapshot.routing_plan === plan));
    const pdf = await getWorkspaceEnvelopeDownload(presence.workspace.id, envelopeId, "signed", { database });
    assert.equal(completed.final_sha256, sha256((await storageService.getObject(pdf.key)).body));
  }
});

test("a held intake resumes its original grant after complete paginated lookup, and distinguishes a definite create refusal", async () => {
  const h = harness(),
    base = h.tenant();
  const owner = await signUp(h, "intake-lookup");
  await fund(h, owner);
  const presence = await senderPresence(base, owner.token);
  const template = await saveTenantTemplate(
    base,
    presence,
    await draft(h, presence, peopleOf(1), 2),
    { name: "Supplier" },
  );
  const input = {
    templateId: template.id,
    requestKey: randomUUID(),
    confirm: true,
    title: "Registration",
    expiresInDays: 1,
  };
  let mode: "incomplete" | "refused" | "ready" = "incomplete",
    creates = 0;
  const reads: number[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const req = new Request(url, init),
      u = new URL(req.url);
    if (u.pathname !== "/templates") return h.standIn.fetch(url, init);
    if (req.method === "POST") {
      creates++;
      if (mode === "refused")
        return Response.json(
          { code: 3, message: "private provider wording" },
          { status: 400 },
        );
      return h.standIn.fetch(url, init);
    }
    if (u.searchParams.has("name"))
      return Response.json({ code: 3 }, { status: 400 });
    const n = Number(u.searchParams.get("limit")),
      offset = Number(u.searchParams.get("next") ?? 0);
    reads.push(n);
    const rows = [
      ...Array.from({ length: 26 }, (_, i) => ({
        id: i.toString(16).padStart(24, "0"),
        name: "unrelated-" + i,
      })),
      ...[...h.standIn.richTemplates.values()]
        .filter((t) => t.orgId === owner.organizationId)
        .map(({ id, name }) => ({ id, name })),
    ].sort((a, b) => a.id.localeCompare(b.id));
    return Response.json({
      templates: rows.slice(offset, offset + n),
      ...(mode !== "incomplete" && offset + n < rows.length
        ? { next: String(offset + n) }
        : {}),
    });
  };
  const c = h.tenant({
    transport: { ...base.transport, fetch },
    workspace: {
      ...base.workspace,
      transport: { ...base.workspace.transport, fetch },
    },
  });
  await assert.rejects(
    createIntake(c, presence, input),
    /inventory changed between reads/,
  );
  const action = async () =>
    (
      await database.query(
        `select a.grant_id,a.template_claimed,a.template_id,a.nonce,a.action_id
    from dual_intake_actions a join dual_intake_forms f on f.id=a.grant_id where f.request_key=$1 and f.workspace_id=$2`,
        [input.requestKey, presence.workspace.id],
      )
    ).rows;
  const [saved] = await action();
  assert.ok(saved.grant_id);
  assert.deepEqual(
    [saved.template_claimed, saved.template_id, saved.nonce, saved.action_id],
    [false, null, null, null],
  );
  assert.equal(creates, 0);
  mode = "refused";
  await assert.rejects(
    createIntake(c, presence, input),
    (error) =>
      error instanceof TenantError &&
      /did not accept.*HTTP 400, code 3/.test(error.message) &&
      !error.message.includes("private provider wording"),
  );
  assert.deepEqual(await action(), [saved]);
  assert.equal(creates, 1);
  mode = "ready";
  const published = await createIntake(c, presence, input);
  assert.equal(published.id, saved.grant_id);
  assert.equal(
    h.standIn.smartObjects.get(published.objectId)?.custom.event,
    "grant",
  );
  assert.equal((await action())[0]!.action_id, published.actionId);
  const executions = h.standIn.requests.filter(
    (r) => r.path === "/ebus/execute",
  ).length;
  const { publishIntake } = await import("./intake.ts");
  assert.deepEqual(await publishIntake(c, presence, saved.grant_id), published);
  assert.equal(
    h.standIn.requests.filter((r) => r.path === "/ebus/execute").length,
    executions,
  );
  assert.equal(creates, 2);
  assert.ok(reads.includes(25) && reads.includes(24));
});

test("reusable intake pins the published template, accepts only owner-reviewed requests once, proves issuance and closes every entry point on revocation", async () => {
  const h = harness();
  const c = h.tenant();
  const sender = await signUp(h, "intake");
  const other = await signUp(h, "unrelated");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const outsider = await senderPresence(c, other.token);
  const original = await draft(h, p, peopleOf(1), 2);
  const template = await saveTenantTemplate(c, p, original, {
    name: "Supplier agreement",
    roleNames: ["Supplier"],
  });
  const publish = {
    confirm: true,
    requestKey: randomUUID(),
    title: "Apply to supply",
    templateId: template.id,
    expiresInDays: 1,
  };
  const published = await createIntake(c, p, publish);
  const token = published.path.split("/").at(-1)!;
  assert.match(token, /^[a-f0-9]{64}$/);
  const policy = h.standIn.smartObjects.get(published.objectId)!;
  assert.equal(policy.custom.event, "grant");
  assert.match(String(policy.custom.template_sha256), /^[a-f0-9]{64}$/);
  // Before package support, the template row did not have the nullable column.
  const priorDefinition = await database.query(
    `select to_jsonb(t)-'tenant_document_package' as definition,
            null as approver, null as route
       from dual_tenant_agreement_templates t where id=$1`,
    [template.id],
  );
  const { digest } = await import("./delegation-native.ts");
  assert.equal(policy.custom.template_sha256, digest(priorDefinition.rows[0]));
  assert.equal(policy.custom.expires_at, c.now() + 86400000);
  assert.deepEqual(await openIntake(c, token), {
    title: publish.title,
    expiresAt: c.now() + 86400000,
  });
  const executions = () =>
    h.standIn.requests.filter(
      (r) => r.method === "POST" && r.path === "/ebus/execute",
    ).length;
  const before = executions(),
    mail = outbox.length;
  assert.deepEqual(await createIntake(c, p, publish), published);
  const input = {
    name: "Test Supplier",
    email: "supplier-intake@example.test",
    application: "I supply flowers",
    requestKey: randomUUID(),
  };
  assert.deepEqual(await submitIntake(c, token, input), { received: true });
  assert.deepEqual(await submitIntake(c, token, input), { received: true });
  await assert.rejects(
    submitIntake(c, token, { ...input, email: "different@example.test" }),
    isTenantError("conflict"),
  );
  const applications = (await intakeWorkspace(c, p)).applications;
  assert.equal(applications.length, 1);
  assert.equal(applications[0]!.application, input.application);
  assert.deepEqual((await intakeWorkspace(c, outsider)).applications, []);
  const accept = { confirm: true, requestId: applications[0]!.id };
  await assert.rejects(
    convertIntake(c, outsider, published.id, accept),
    isTenantError("not_found"),
  );
  await assert.rejects(
    convertIntake(c, p, published.id, { ...accept, confirm: false }),
    isTenantError("invalid_request"),
  );
  assert.equal(executions(), before);
  assert.equal(outbox.length, mail);

  // Simulate a lost response after Dual has already accepted the owner's mint.
  h.standIn.inject({ method: "POST", path: /^\/ebus\/execute$/ }, "network", {
    afterProcessing: true,
  });
  // Lose Postgres' reply after it commits the source link and draft together.
  // Recovery must preserve the source PDF and this exact agreement.
  let inserted = false;
  let lostCommit = false;
  const disrupted = afterStatement(
    database,
    (statement) => {
      if (statement.includes("insert into dual_intake_drafts")) inserted = true;
      return inserted && !lostCommit && statement === "COMMIT";
    },
    async () => {
      lostCommit = true;
      throw Error("The fixture lost the committed draft response");
    },
  );
  const made = await convertIntake(
    h.tenant({ database: disrupted }),
    p,
    published.id,
    accept,
  );
  assert.ok(lostCommit);
  const accepts = executions();
  assert.equal(accepts, before + 1);
  assert.deepEqual(await convertIntake(c, p, published.id, accept), made);
  assert.equal(executions(), accepts);
  assert.equal(outbox.length, mail);
  assert.equal((await storedSigners(made.envelopeId))[0]!.email, input.email);
  assert.equal(
    (await envelopeRow(made.envelopeId))!.sourcePdfHash,
    (await envelopeRow(original))!.sourcePdfHash,
  );
  const acceptance = h.standIn.smartObjects.get(made.origin.acceptance_object)!;
  assert.equal(acceptance.custom.grant_object_id, published.objectId);
  assert.equal(acceptance.custom.grant_action_id, published.actionId);
  assert.equal(
    acceptance.custom.template_sha256,
    policy.custom.template_sha256,
  );
  assert.equal(
    acceptance.custom.application_sha256,
    made.origin.application_sha256,
  );
  for (const secret of [token, input.name, input.email, input.application]) {
    assert.ok(
      !JSON.stringify([acceptance.custom, policy.custom]).includes(secret),
    );
  }
  await recordAgreement(c, p, made.envelopeId);
  const issued = (await readTenantAgreement(database, made.envelopeId))!;
  assert.deepEqual(
    JSON.parse(issued.manifest.toString("utf8")).intake,
    made.origin,
  );
  assertPrivateFingerprint(h.standIn.smartObjects.get(issued.objectId!)!.custom);
  await sendAgreement(c, p, made.envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  assert.deepEqual(
    outbox
      .slice(mail)
      .filter((m) => m.template === "signing_invitation")
      .map((m) => m.to),
    [input.email],
  );

  const revoked = await revokeIntake(c, p, published.id);
  assert.equal(revoked.objectId, published.objectId);
  assert.notEqual(revoked.actionId, published.actionId);
  assert.equal(
    h.standIn.smartObjects.get(published.objectId)!.custom.event,
    "revoke",
  );
  const after = executions();
  assert.deepEqual(await revokeIntake(c, p, published.id), revoked);
  await assert.rejects(openIntake(c, token), isTenantError("not_ready"));
  await assert.rejects(
    submitIntake(c, token, { ...input, requestKey: randomUUID() }),
    isTenantError("not_ready"),
  );
  await assert.rejects(
    convertIntake(c, p, published.id, accept),
    isTenantError("not_ready"),
  );
  assert.equal(executions(), after);
});

test("intake fails closed on a changed template, missing public proof, expiry, or an altered reviewed draft", async () => {
  const h = harness(),
    c = h.tenant();
  const sender = await signUp(h, "intake-closed");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const template = await saveTenantTemplate(
    c,
    p,
    await draft(h, p, peopleOf(1), 2),
    { name: "Approved supplier", approvalRequired: true },
  );
  const form = await createIntake(c, p, {
    confirm: true,
    title: "Request review",
    requestKey: randomUUID(),
    expiresInDays: 1,
    templateId: template.id,
  });
  const token = form.path.split("/").at(-1)!;
  const input = {
    name: "Reviewed applicant",
    email: "reviewed-applicant@example.test",
    application: "Requested terms",
    requestKey: randomUUID(),
  };
  await submitIntake(c, token, input);
  const accept = {
    requestId: (await intakeWorkspace(c, p)).applications[0]!.id,
    confirm: true,
  };
  const policy = h.standIn.smartObjects.get(form.objectId)!;
  const hash = policy.custom.template_sha256;
  policy.custom.template_sha256 = "0".repeat(64);
  await assert.rejects(openIntake(c, token));
  await assert.rejects(convertIntake(c, p, form.id, accept));
  policy.custom.template_sha256 = hash!;
  await database.query(
    "update dual_tenant_agreement_templates set name='Changed' where id=$1",
    [template.id],
  );
  await assert.rejects(
    submitIntake(c, token, input),
    isTenantError("not_ready"),
  );
  await database.query(
    "update dual_tenant_agreement_templates set name='Approved supplier' where id=$1",
    [template.id],
  );
  const pdfKey = (await templateRow(template.id))!.sourcePdfKey;
  const exactPdf = (await storageService.getObject(pdfKey)).body;
  await storageService.deleteObject(pdfKey);
  const before = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  await assert.rejects(convertIntake(c, p, form.id, accept), isTenantError("mismatch"));
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), before);
  await storageService.putObject({ key: pdfKey, body: exactPdf, contentType: "application/pdf" });
  // Once accepted, a disappearing template leaves the receipt available to
  // reconcile and no draft. Returning the exact template resumes the same request.
  let interrupted = false;
  const drift = afterStatement(database, (statement, values) =>
    !interrupted && values[0] === accept.requestId && statement.includes("set receipt=$3"),
    async (db) => {
      interrupted = true;
      await db.query("update dual_tenant_agreement_templates set name='Changed after acceptance' where id=$1", [template.id]);
    });
  await assert.rejects(convertIntake(h.tenant({database:drift}), p, form.id, accept), isTenantError("not_ready"));
  assert.ok(interrupted);
  const held = (await intakeWorkspace(c,p)).applications[0]!;
  assert.equal(held.conversionPending, true);
  assert.ok(held.acceptanceObject);
  assert.equal(held.envelopeId, null);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), before+1);
  await database.query("update dual_tenant_agreement_templates set name='Approved supplier' where id=$1", [template.id]);
  const made = await convertIntake(c, p, form.id, accept);
  assert.equal(made.origin.acceptance_object, held.acceptanceObject);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), before+1);
  const mail = outbox.length;
  await database.query("update envelopes set title='Other terms' where id=$1", [
    made.envelopeId,
  ]);
  await assert.rejects(
    recordAgreement(c, p, made.envelopeId),
    isTenantError("mismatch"),
  );
  await database.query("update envelopes set title=$2 where id=$1", [
    made.envelopeId,
    "Request review",
  ]);
  await recordAgreement(c, p, made.envelopeId);
  const issued = (await readTenantAgreement(database, made.envelopeId))!;
  assert.ok(JSON.parse(issued.manifest.toString("utf8")).approval);
  await assert.rejects(
    sendAgreement(c, p, made.envelopeId, { confirm: true, expiresInDays: 7 }),
    /approv/i,
  );
  assert.equal(mail, outbox.length);
  h.advance(86400000);
  await assert.rejects(openIntake(c, token), isTenantError("not_ready"));
  await assert.rejects(
    submitIntake(c, token, input),
    isTenantError("not_ready"),
  );
  await assert.rejects(
    convertIntake(c, p, form.id, accept),
    isTenantError("not_ready"),
  );
});

test("intake HTTP serves only the public fields and rate limits submissions; review requires a workspace owner", async (t) => {
  const h = harness({
    identity: DUAL_IDENTITY_ORIGIN,
    sandbox: DUAL_SANDBOX_ORIGIN,
  });
  const c = h.tenant();
  replaceTenantSeamsForTests({
    fetch: h.standIn.fetch,
    now: c.now,
    sleep: c.sleep,
    email: c.email,
    storage: c.storage,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const sender = await signUp(h, "intake-http");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const template = await saveTenantTemplate(
    c,
    p,
    await draft(h, p, peopleOf(1), 2),
    { name: "Supplier" },
  );
  const ownerRoute = await import("../../app/api/workspace/intake/route.ts");
  const publicRoute = await import("../../app/api/intake/[token]/route.ts");
  const clientAddress = "intake-route-fixture-" + randomUUID();
  const req = (path: string, body?: object, owner = false, origin = SITE) =>
    new Request(SITE + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        origin,
        "x-forwarded-for": clientAddress,
        ...(owner ? { cookie: "signudoc-dual=" + sender.token } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const ownerPath = "/api/workspace/intake";
  assert.equal((await ownerRoute.GET(req(ownerPath))).status, 401);
  const publication = await ownerRoute.POST(
    req(
      ownerPath,
      {
        confirm: true,
        title: "Supplier inquiry",
        expiresInDays: 1,
        templateId: template.id,
        requestKey: randomUUID(),
      },
      true,
    ),
  );
  assert.equal(publication.status, 200);
  const form = await publication.json();
  const token = form.path.split("/").at(-1),
    params = { params: Promise.resolve({ token }) },
    path = "/api/intake/" + token;
  const mail = outbox.length,
    writes = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const opened = await publicRoute.GET(req(path), params);
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("referrer-policy"), "no-referrer");
  assert.deepEqual(Object.keys(await opened.json()).sort(), [
    "expiresAt",
    "title",
  ]);
  const request = {
    name: "Route applicant",
    email: "route-applicant@example.test",
    application: "Requested agreement",
    requestKey: randomUUID(),
  };
  assert.equal(
    (
      await publicRoute.POST(
        req(path, request, false, "https://unrelated.example"),
        params,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await publicRoute.GET(req(path), {
        params: Promise.resolve({ token: "malformed" }),
      })
    ).status,
    404,
  );
  const accepted = await publicRoute.POST(req(path, request), params);
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { received: true });
  const view = await ownerRoute.GET(req(ownerPath, undefined, true));
  assert.equal(view.status, 200);
  assert.equal((await view.json()).applications.length, 1);
  let last = accepted;
  for (let i = 0; i < 12; i++)
    last = await publicRoute.POST(req(path, request), params);
  assert.equal(last.status, 429);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), writes);
  assert.equal(outbox.length, mail);
});

test("a verified guest can save encrypted answers and resume on the same Dual agreement", async () => {
  const h = harness();
  const sender = await signUp(h, "progress");
  await fund(h, sender);
  const tenant = h.tenant();
  const presence = await senderPresence(tenant, sender.token);
  const guest = { name: "Fictional Returning Guest", email: "returning-guest@example.test" };
  const envelopeId = await draft(h, presence, [guest], 2);
  await recordAgreement(tenant, presence, envelopeId);
  await sendAgreement(tenant, presence, envelopeId, { confirm: true, expiresInDays: 7 });
  const token = invitedToken(guest.email);
  const before = { database, tenant };
  const passed = { ...before, verifiedMethods: ["email_code" as const] };
  const field = (await storedFields(envelopeId))[0]!;
  const answers = [answerFor(field, guest.name)];
  const sealed = () => database.query(
    "select sealed_fields from dual_tenant_signing_progress where envelope_id=$1",
    [envelopeId],
  );

  const input = { revision: null, fields: answers };
  await assert.rejects(saveSigningProgressForToken(token, input, before), /verification/i);
  await sendSignerEmailCode(token, { database, emailService });
  const code = /^\d{6}$/m.exec(outbox.findLast((message) =>
    message.to === guest.email && message.template === "signing_code",
  )?.textBody ?? "")?.[0];
  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await assert.rejects(saveSigningProgressForToken(token, input, passed), /cannot be saved/);
  await recordSignerConsent(token, { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION }, passed);

  const agreement = (await readTenantAgreement(database, envelopeId))!;
  const native = h.standIn.smartObjects.get(agreement.objectId!)!;
  h.standIn.smartObjects.delete(agreement.objectId!);
  try {
    await assert.rejects(saveSigningProgressForToken(token, input, passed), /Dual record could not be confirmed/);
    assert.equal((await sealed()).rowCount, 0);
  } finally {
    h.standIn.smartObjects.set(agreement.objectId!, native);
  }

  const saved = await saveSigningProgressForToken(token, input, passed);
  const privateDraft = (await sealed()).rows[0]!.sealed_fields as Buffer;
  assert.ok(!privateDraft.includes(guest.name));
  assert.equal((await storedFields(envelopeId))[0]!.submittedAt, null);
  assertPrivateFingerprint(h.standIn.smartObjects.get(agreement.objectId!)!.custom);
  await assert.rejects(saveSigningProgressForToken(token, input, passed), /newer version/);
  const resumed = await getSigningPayloadForToken(token, passed);
  assert.deepEqual(resumed.savedProgress, { ...saved, fields: answers });
  await submitSigningForToken(token, {
    clientTimezoneOffsetMinutes: 0, fields: resumed.savedProgress!.fields,
  }, { ...passed, emailService, storageService });
  assert.equal((await sealed()).rowCount, 0);
});

test("branded document package preserves ordered originals and geometry in a reusable template, an approval draft and the verified sealed agreement", async (t) => {
  const h = harness({
      identity: DUAL_IDENTITY_ORIGIN,
      sandbox: DUAL_SANDBOX_ORIGIN,
    }),
    c = h.tenant();
  replaceTenantSeamsForTests({
    fetch: h.standIn.fetch,
    now: c.now,
    sleep: c.sleep,
    email: c.email,
    storage: c.storage,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const sender = await signUp(h, "driftwood");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const route = await import("../../app/api/workspace/agreements/route.ts");
  const first = await PDFDocument.create();
  const landscape = first.addPage([715, 482]);
  landscape.setCropBox(11, 12, 680, 450);
  landscape.setRotation(degrees(90));
  landscape.drawText("Delivery specification", { x: 25, y: 180, size: 14 });
  const spec = await first.save(),
    agreement = await samplePdf("Supplier terms with untouched pages.");
  const originals = [
    new File([new Uint8Array(spec)], "Delivery schedule.pdf", {
      type: "application/pdf",
    }),
    new File([new Uint8Array(agreement)], "Supply terms.pdf", {
      type: "application/pdf",
    }),
  ];
  const logo = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  );
  const upload = async (files: File[]) => {
    const form = new FormData();
    form.set("title", "Original agreement");
    form.set("coverTitle", "Supplier registration");
    form.set("coverColor", "#006955");
    form.set(
      "coverLogo",
      new File([new Uint8Array(logo)], "logo.png", { type: "image/png" }),
    );
    form.set("guestName", "Original guest");
    form.set("guestEmail", "original-guest@example.test");
    form.set("documentPackage", JSON.stringify({ forged: true }));
    for (const file of files) form.append("pdf", file);
    return route.POST(
      new Request(SITE + "/api/workspace/agreements", {
        method: "POST",
        body: form,
        headers: { origin: SITE, cookie: "signudoc-dual=" + sender.token },
      }),
    );
  };
  const singleResponse = await upload([originals[0]!]);
  assert.equal(singleResponse.status, 201);
  const singleId = (await singleResponse.json()).envelopeId;
  assert.equal((await envelopeRow(singleId))!.sourcePdfHash, sha256(spec));
  assert.equal(
    (await tenantAgreementView(database, p.workspace.id, singleId, c.now())).envelope
      .documentPackage,
    undefined,
  );
  const created = await upload(originals);
  assert.equal(created.status, 201, await created.clone().text());
  const sourceId = (await created.json()).envelopeId;
  const v = (await tenantAgreementView(database, p.workspace.id, sourceId, c.now()))
    .envelope;
  assert.equal(v.pageCount, 4);
  const pack = v.documentPackage!;
  assert.deepEqual(pack.brand, {
    workspace: p.workspace.organizationName,
    color: "#006955",
    logo_sha256: sha256(logo),
    title: "Supplier registration",
  });
  assert.deepEqual(
    pack.documents.map((doc) => [
      doc.filename,
      doc.original_sha256,
      doc.first_page,
      doc.last_page,
    ]),
    [
      ["Delivery schedule.pdf", sha256(spec), 2, 2],
      ["Supply terms.pdf", sha256(agreement), 3, 4],
    ],
  );
  const original = (await envelopeRow(sourceId))!;
  const bytes = (await storageService.getObject(original.sourcePdfKey)).body;
  assert.equal(pack.combined_sha256, sha256(bytes));
  const combined = await PDFDocument.load(bytes);
  const copied = combined.getPage(1);
  assert.deepEqual(copied.getMediaBox(), landscape.getMediaBox());
  assert.deepEqual(copied.getCropBox(), landscape.getCropBox());
  assert.deepEqual(copied.getRotation(), landscape.getRotation());
  const text = await extractPdfText(bytes);
  for (const value of [
    p.workspace.organizationName,
    "Supplier registration",
    "Delivery schedule.pdf",
    "Supply terms.pdf",
    "Delivery specification",
    "Supplier terms with untouched pages.",
  ])
    assert.ok(text.includes(value), value);
  const guests = [person("Second Supplier", "new-supplier")];
  const save = await saveTenantTemplate(c, p, sourceId, {
    name: "Supplier package",
    roleNames: ["Supplier"],
  });
  assert.deepEqual((await listTenantTemplates(database,p.workspace.id)).find(t=>t.id===save.id)?.documentNames, originals.map(f=>f.name));
  const approved = await saveTenantTemplate(c, p, sourceId, {
    name: "Supply package with approval",
    roleNames: ["Supplier"],
    approvalRequired: true,
  });
  const held = await createTenantDraftFromTemplate(c, p, approved.id, {
    guests,
    title: "Review required",
  });
  await recordAgreement(c, p, held.envelopeId);
  await assert.rejects(
    sendAgreement(c, p, held.envelopeId, { confirm: true, expiresInDays: 7 }),
    /approval/i,
  );
  const { envelopeId } = await createTenantDraftFromTemplate(c, p, save.id, {
    guests,
    title: "Second issuance",
  });
  const next = (await envelopeRow(envelopeId))!;
  assert.deepEqual((await storageService.getObject(next.sourcePdfKey)).body, bytes);
  assert.deepEqual(
    (await storedFields(envelopeId)).map((f) => [
      f.page,
      f.x,
      f.y,
      f.width,
      f.height,
    ]),
    (await storedFields(sourceId)).map((f) => [f.page, f.x, f.y, f.width, f.height]),
  );
  await recordAgreement(c, p, envelopeId);
  const issued = (await readTenantAgreement(database, envelopeId))!;
  const manifest = JSON.parse(issued.manifest.toString("utf8"));
  assert.deepEqual(manifest.source.document_package, pack);
  assertPrivateFingerprint(h.standIn.smartObjects.get(issued.objectId!)!.custom);
  assert.equal(manifest.signers[0].name, guests[0]!.name);
  await sendAgreement(c, p, envelopeId, { confirm: true, expiresInDays: 7 });
  await signAs(
    guests[0]!,
    (await storedFields(envelopeId)).map((f) => answerFor(f, guests[0]!.name)),
  );
  await advanceTenantAgreement(c, envelopeId);
  await advanceTenantAgreement(c, envelopeId);
  const released = (await readTenantAgreement(database, envelopeId))!;
  assert.equal(await tenantRecordDocument(database, released.businessRef), null);
  const record = holderRecord(released) as {
    seal: { certificate_sha256: string };
  };
  const recordText = JSON.stringify(record);
  for (const hidden of [
    pack.brand.title,
    ...pack.documents.map((d) => d.filename),
    ...pack.documents.map((d) => d.original_sha256),
  ])
    assert.ok(!recordText.includes(hidden), hidden);
  const download = await getWorkspaceEnvelopeDownload(
    p.workspace.id,
    envelopeId,
    "signed",
    { database },
  );
  const final = (await storageService.getObject(download.key)).body;
  const seal = await checkSeal({
    bytes: final,
    pinSha256: record.seal.certificate_sha256,
  });
  assert.equal(seal.verdict, "SEAL_VALID_PINNED");
  const checks = await checkAgainstDual({
    record,
    fileSha256: sha256(final),
    sealHolds: seal.verdict === "SEAL_VALID_PINNED",
    getJson: async (url: string) => {
      const response = await h.standIn.fetch(url);
      return { status: response.status, json: await response.json() };
    },
  });
  assert.equal(checks.outcome, "pass", JSON.stringify(checks.checks));
  assert.equal(checks.checks.find((item) => item.id === "history")?.status, "pass");
  assert.equal(
    (await upload([new File([new Uint8Array(final)], "Signed.pdf"), originals[1]!]))
      .status,
    400,
  );
  const editable = await PDFDocument.create();
  const editablePage = editable.addPage([400, 400]);
  editable.getForm().createTextField("Name").addToPage(editablePage);
  const fillable = new File([new Uint8Array(await editable.save())], "Fillable.pdf", {
    type: "application/pdf",
  });
  assert.equal((await upload([fillable, originals[1]!])).status, 400);
  await assert.rejects(
    database.query("update envelopes set tenant_document_package=null where id=$1", [
      envelopeId,
    ]),
    /immutable/,
  );
});

test("owner invitation HTTP controls respect both frozen conditional routes and isolate workspace access", async (t) => {
  const h = harness({
      identity: DUAL_IDENTITY_ORIGIN,
      sandbox: DUAL_SANDBOX_ORIGIN,
    }),
    c = h.tenant();
  replaceTenantSeamsForTests({
    fetch: h.standIn.fetch,
    now: c.now,
    sleep: c.sleep,
    email: c.email,
    storage: c.storage,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const sender = await signUp(h, "links-http"),
    outsider = await signUp(h, "links-outsider");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const template = await saveTenantTemplate(
    c,
    p,
    await draft(h, p, peopleOf(2, SOURCE_NAMES), 2),
    { name: "Conditional invitations", routing: "conditional", threshold: 10 },
  );
  const route =
    await import("../../app/api/workspace/agreements/[id]/invitations/route.ts");
  for (const amount of [9, 10]) {
    const guests = peopleOf(2, SOURCE_NAMES),
      { envelopeId } = await createTenantDraftFromTemplate(c, p, template.id, {
        guests,
        routingValue: amount,
        title: "Conditional invitation case",
      });
    await recordAgreement(c, p, envelopeId);
    await sendAgreement(c, p, envelopeId, { confirm: true, expiresInDays: 7 });
    const url =
        SITE + "/api/workspace/agreements/" + envelopeId + "/invitations",
      ctx = { params: Promise.resolve({ id: envelopeId }) };
    const req = (token: string, body?: object, origin = SITE) =>
      new Request(url, {
        method: body ? "POST" : "GET",
        headers: {
          cookie: "signudoc-dual=" + token,
          origin,
          "content-type": "application/json",
          "x-forwarded-for": "link-test-" + amount,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    const input = {
      action: "replace",
      position: 2,
      requestId: randomUUID(),
      confirm: true,
    };
    assert.ok(
      (await route.POST(req(outsider.token, input), ctx)).status >= 400,
    );
    assert.ok(
      (await route.POST(req(sender.token, input, "https://other.example"), ctx))
        .status >= 400,
    );
    const view = await route.GET(req(sender.token), ctx);
    assert.equal(view.status, 200);
    const model = await view.json();
    assert.deepEqual(
      model.targets.map((t: { position: number }) => t.position),
      amount < 10 ? [1, 2] : [1],
    );
    const agreement = (await readTenantAgreement(database,envelopeId))!;
    const source = h.standIn.smartObjects.get(agreement.objectId!)!;
    h.standIn.smartObjects.delete(agreement.objectId!);
    try {
      const unavailable = await (await route.GET(req(sender.token),ctx)).json();
      assert.equal(unavailable.turnUnavailable,true);
      assert.deepEqual(unavailable.targets,[]);
      assert.ok((await route.POST(req(sender.token,input),ctx)).status>=400);
    } finally {
      h.standIn.smartObjects.set(agreement.objectId!,source);
    }
    const result = await route.POST(req(sender.token, input), ctx);
    if (amount === 10) {
      assert.equal(result.status, 409);
      continue;
    }
    assert.equal(result.status, 200, await result.clone().text());
    const response = await route.GET(req(sender.token), ctx),
      details = await response.json();
    assert.ok(details.operations[0].actionId);
    assert.ok(details.operations[0].objectId);
    assert.ok(
      !JSON.stringify(details).includes(invitedToken(guests[1]!.email)),
    );
  }
});

test("scoped integration drafts and embedded signing match the verified webhook after replay", async (t) => {
  const h = harness({
      identity: DUAL_IDENTITY_ORIGIN,
      sandbox: DUAL_SANDBOX_ORIGIN,
    }),
    c = h.tenant();
  replaceTenantSeamsForTests({
    fetch: h.standIn.fetch,
    now: c.now,
    email: c.email,
    storage: c.storage,
    sleep: c.sleep,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const owner = await signUp(h, "embed"),
    other = await signUp(h, "foreign");
  await fund(h, owner);
  const p = await senderPresence(c, owner.token),
    tpl = await saveTenantTemplate(c, p, await draft(h, p, peopleOf(1), 2), {
      name: "Guest terms",
    });
  const { manageSubscription, subscriptionViews } =
    await import("../verified-events/subscriptions.ts");
  const { scan, replay, deliveryHistory } =
    await import("../verified-events/outbox.ts");
  const { openTestReceiver } =
    await import("../verified-events/test-receiver.ts");
  const subscription = randomUUID();
  t.after(async () => {
    await database.query(
      `with attempts as (
        delete from dual_completion_attempts where delivery_id in
          (select id from dual_completion_deliveries where subscription_id=$1)
      ), deliveries as (
        delete from dual_completion_deliveries where subscription_id=$1
      ), policies as (
        delete from dual_completion_policies where subscription_id=$1
      ) delete from dual_completion_subscriptions where id=$1`,
      [subscription],
    );
  });
  const destinations = [
    {
      id: "partner",
      label: "Partner records",
      url: "https://records.example/completion",
      ipv4: "93.184.215.14",
    },
  ];
  await manageSubscription(
    c,
    p,
    { action: "authorize", id: subscription, destination: "partner" },
    destinations,
  );
  const [webhook] = await subscriptionViews(c, p, destinations);
  assert.equal(webhook?.status, "active");
  assert.ok(webhook?.grant);

  const manage = await import("../../app/api/workspace/integrations/route.ts");
  const drafts = await import("../../app/api/integrations/v1/drafts/route.ts");
  const launches =
    await import("../../app/api/integrations/v1/launches/route.ts");
  const start = await import("../../app/embed/start/[ticket]/route.ts");
  const sign =
    await import("../../app/api/integrations/sign/[id]/[...operation]/route.ts");
  const { embeddedEntry, completedEntry } =
    await import("./integration-signer.ts");
  const { proxy } = await import("../../proxy.ts");
  const { NextRequest } = await import("next/server");
  const address = randomUUID(),
    origin = "https://signing.example.test",
    foreign = "https://other.example.test";
  const rq = (
    url: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Request(SITE + url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": address,
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const ownerRoute = "/api/workspace/integrations",
    ownerPost = (body: unknown, token = owner.token) =>
      manage.POST(
        rq(ownerRoute, body, {
          origin: SITE,
          cookie: "signudoc-dual=" + token,
        }),
      );
  const grantBody = {
    action: "grant",
    confirm: true,
    templateId: tpl.id,
    origin,
    minutes: 20,
    requestKey: randomUUID(),
  };
  assert.equal(
    (await ownerPost({ ...grantBody, origin: "https://*.example.test" }))
      .status,
    400,
  );
  assert.equal(
    (await ownerPost({ ...grantBody, origin: origin + "/path" })).status,
    400,
  );
  assert.equal((await ownerPost(grantBody, other.token)).status, 404);
  const granted = await ownerPost(grantBody);
  const g = await granted.json();
  assert.equal(granted.status, 200, JSON.stringify(g.error));
  const settings = await (
    await manage.GET(
      rq(ownerRoute, undefined, { cookie: "signudoc-dual=" + owner.token }),
    )
  ).json();
  assert.deepEqual(settings.templates, [{ id: tpl.id, name: "Guest terms" }]);
  const listed = settings.grants.find(
    (item: { id: string }) => item.id === g.id,
  );
  assert.equal(listed.object_id, g.receipt.objectId);
  assert.equal(listed.pending_key, null);
  assert.ok(!JSON.stringify(settings).includes(g.credential));

  assert.equal(
    (await (await ownerPost(grantBody)).json()).receipt.actionId,
    g.receipt.actionId,
  );
  const policy = h.standIn.smartObjects.get(g.receipt.objectId)!;
  assert.equal(policy.custom.scope, "draft_and_embed_one_guest");
  assert.equal(
    policy.custom.credential_sha256,
    sha256(Buffer.from(g.credential)),
  );
  assert.ok(!JSON.stringify(policy.custom).includes(origin));
  const headers = { authorization: "Bearer " + g.credential };
  const apiDraft = (body: unknown, extra = {}) =>
    drafts.POST(
      rq("/api/integrations/v1/drafts", body, { ...headers, ...extra }),
    );
  const draftBody = {
    title: "Scoped guest terms",
    requestKey: randomUUID(),
    name: "Fictional Guest",
    email: "embed-guest@example.test",
  };
  assert.equal((await apiDraft(draftBody, { origin: foreign })).status, 404);
  const recordedDigest = policy.custom.template_sha256;
  policy.custom.template_sha256 = "0".repeat(64);
  assert.equal((await apiDraft(draftBody)).status, 404);
  policy.custom.template_sha256 = recordedDigest!;
  const before = outbox.length;
  const created = await apiDraft(draftBody),
    d = await created.json();
  assert.equal(created.status, 200, JSON.stringify(d));
  assert.deepEqual(await (await apiDraft(draftBody)).json(), d);
  assert.equal(
    (await apiDraft({ ...draftBody, title: "Different terms" })).status,
    409,
  );
  assert.equal(outbox.length, before);
  const launch = (envelopeId = d.envelopeId) =>
    launches.POST(rq("/api/integrations/v1/launches", { envelopeId }, headers));
  const preflight = (envelopeId = d.envelopeId, credential = g.credential) =>
    launches.GET(
      rq("/api/integrations/v1/launches?envelopeId=" + envelopeId, undefined, {
        authorization: "Bearer " + credential,
      }),
    );
  assert.equal((await preflight()).status, 404);
  assert.equal((await launch()).status, 404);
  assert.equal((await launch(randomUUID())).status, 404);
  await recordAgreement(c, p, d.envelopeId);
  const agreement = (await readTenantAgreement(database, d.envelopeId))!;
  assert.deepEqual(JSON.parse(agreement.manifest.toString()).integration, {
    policy_object: g.receipt.objectId,
    policy_action: g.receipt.actionId,
    template_sha256: policy.custom.template_sha256,
  });
  await sendAgreement(c, p, d.envelopeId, { confirm: true, expiresInDays: 1 });
  const nativeToken = invitedToken(draftBody.email);
  const otherGrant = await (
    await ownerPost({
      ...grantBody,
      origin: foreign,
      requestKey: randomUUID(),
      minutes: 5,
    })
  ).json();
  assert.notEqual(otherGrant.credential, g.credential);
  const writes = () => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const beforePreflight = { writes: writes(), mail: outbox.length };
  assert.equal(
    (await preflight(d.envelopeId, otherGrant.credential)).status,
    404,
  );
  assert.equal((await preflight(randomUUID())).status, 404);
  const baseAgreement = h.standIn.smartObjects.get(agreement.objectId!)!;
  const fingerprint = baseAgreement.custom.fingerprint;
  baseAgreement.custom.fingerprint = "0".repeat(64);
  assert.equal((await preflight()).status, 404);
  baseAgreement.custom.fingerprint = fingerprint!;
  policy.custom.template_sha256 = "0".repeat(64);
  assert.equal((await preflight()).status, 404);
  policy.custom.template_sha256 = recordedDigest!;
  const preflightResult = await preflight();
  assert.equal(preflightResult.status, 200);
  const reference = (await preflightResult.json()).agreement;
  assert.deepEqual(reference, {
    organizationId: agreement.organizationId,
    objectId: agreement.objectId,
    templateId: agreement.templateId,
    manifestSha256: agreement.manifestSha256,
  });
  assert.deepEqual(await (await preflight()).json(), { agreement: reference });
  assert.equal(
    (
      await database.query(
        "select id from dual_integration_tickets where envelope_id=$1",
        [d.envelopeId],
      )
    ).rowCount,
    0,
  );
  assert.deepEqual({ writes: writes(), mail: outbox.length }, beforePreflight);
  assert.equal(
    (
      await launches.POST(
        rq(
          "/api/integrations/v1/launches",
          { envelopeId: d.envelopeId },
          { authorization: "Bearer " + otherGrant.credential },
        ),
      )
    ).status,
    404,
  );
  const expiredTicket = await (await launch()).json();
  h.advance(120001);
  const issued = await launch(),
    ticket = await issued.json();
  assert.equal(issued.status, 200, JSON.stringify(ticket));
  assert.deepEqual(ticket.agreement, reference);
  assert.ok(!JSON.stringify(ticket).includes(nativeToken));
  const redeem = (path: string, from: string, dest = "iframe") =>
    start.POST(
      rq(
        path,
        {},
        { origin: from, "sec-fetch-dest": dest, "sec-fetch-mode": "navigate" },
      ),
      { params: Promise.resolve({ ticket: path.split("/").at(-1)! }) },
    );
  assert.equal((await redeem(expiredTicket.launchPath, origin)).status, 404);
  assert.equal((await redeem(ticket.launchPath, foreign)).status, 404);
  assert.equal(
    (await redeem(ticket.launchPath, origin, "document")).status,
    404,
  );
  const redeemed = await redeem(ticket.launchPath, origin);
  assert.equal(redeemed.status, 303);
  assert.equal((await redeem(ticket.launchPath, origin)).status, 404);
  const location = redeemed.headers.get("location")!,
    id = location.split("/").at(-1)!,
    set = redeemed.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly/i);
  assert.match(set, /Secure/i);
  assert.match(set, /Partitioned/i);
  assert.match(set, /SameSite=none/i);
  let cookie = set.split(";")[0]!;
  const key = cookie.split("=")[1]!;
  const framed = { cookie, "sec-fetch-dest": "iframe" };
  const frame = await proxy(new NextRequest(location, { headers: framed }));
  assert.ok(
    frame.headers
      .get("content-security-policy")
      ?.includes("frame-ancestors " + origin + ";"),
  );
  assert.equal(frame.headers.get("x-frame-options"), null);
  for (const req of [
    new NextRequest(location, { headers: { "sec-fetch-dest": "iframe" } }),
    new NextRequest(location, {
      headers: { cookie, "sec-fetch-dest": "document" },
    }),
    new NextRequest(SITE + "/sign/unrelated", { headers: { cookie } }),
  ]) {
    assert.equal((await proxy(req)).headers.get("x-frame-options"), "DENY");
  }
  const op = (
    operation: string,
    body?: unknown,
    browser = cookie,
    from = SITE,
  ) => {
    const fn = body === undefined ? sign.GET : sign.POST;
    return fn(
      rq("/api/integrations/sign/" + id + "/" + operation, body, {
        cookie: browser,
        origin: from,
      }),
      { params: Promise.resolve({ id, operation: operation.split("/") }) },
    );
  };
  const meta = { ipAddress: null, userAgent: null };
  assert.deepEqual(
    (await embeddedEntry(c, id, key, meta)).verification?.required,
    ["email_code"],
  );
  assert.equal((await op("document")).status, 404);
  assert.equal(
    (await op("verify/email-code", {}, cookie, foreign)).status,
    403,
  );
  assert.equal((await op("verify/email-code", {})).status, 200);
  const captureDir = path.join(workDir, "outbox"),
    { readFile } = await import("node:fs/promises");
  const captures = await Promise.all(
    (await readdir(captureDir))
      .filter((n) => n.endsWith(".json"))
      .map(async (n) =>
        JSON.parse(await readFile(path.join(captureDir, n), "utf8")),
      ),
  );
  const code = /^\d{6}$/m.exec(
    captures.findLast((m) => m.template === "signing_code").text,
  )![0];
  const checked = await op("verify", { method: "email_code", code });
  assert.equal(checked.status, 200);
  assert.equal((await op("document")).status, 404);
  const verifiedCookie = checked.headers.get("set-cookie")!.split(";")[0]!,
    sealed = verifiedCookie.split("=")[1]!;
  cookie += "; " + verifiedCookie;
  assert.equal((await op("document", undefined, "")).status, 404);
  const record = (await embeddedEntry(c, id, key, meta, sealed)).record!;
  assert.ok(record);
  assert.ok(!JSON.stringify(record).includes(nativeToken));
  assert.equal(
    record.documentUrl,
    "/api/integrations/sign/" + id + "/document",
  );
  const pdf = await op("document");
  assert.equal(pdf.status, 200);
  assert.equal(
    sha256(new Uint8Array(await pdf.arrayBuffer())),
    agreement.sourceSha256,
  );
  const input = {
    clientTimezoneOffsetMinutes: 0,
    fields: (await storedFields(d.envelopeId)).map((f) =>
      answerFor(f, draftBody.name),
    ),
  };
  assert.equal((await op("submit", input)).ok, false);
  assert.equal(
    (
      await op("consent", {
        disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION,
      })
    ).status,
    200,
  );
  // Provide the after() lifecycle normally supplied by the Next request.
  const { workAsyncStorage } =
    await import("next/dist/server/app-render/work-async-storage.external.js");
  const { workUnitAsyncStorage } =
    await import("next/dist/server/app-render/work-unit-async-storage.external.js");
  const callbacks: Array<() => Promise<void>> = [];
  const a = t.mock.method(workAsyncStorage, "getStore", () => ({
    afterContext: { after: (fn: () => Promise<void>) => callbacks.push(fn) },
  }));
  const b = t.mock.method(workUnitAsyncStorage, "getStore", () => ({
    type: "request",
  }));
  const signed = await op("submit", input);
  a.mock.restore();
  b.mock.restore();
  const result = await signed.json();
  assert.equal(signed.status, 200, JSON.stringify(result));
  assert.equal(result.redirectPath, "/embed/session/" + id + "?done=1");
  for (const fn of callbacks) await fn();
  await advanceTenantAgreement(c, d.envelopeId);
  await advanceTenantAgreement(c, d.envelopeId);
  assert.equal(
    (await completedEntry(c, id, key, sealed)).business_ref,
    agreement.businessRef,
  );
  assert.equal((await op("document")).status, 404);
  assert.equal(await tenantRecordDocument(database, agreement.businessRef), null);
  const native = holderRecord((await readTenantAgreement(database, d.envelopeId))!) as {
    seal: { certificate_sha256: string };
    stages: Array<{
      action_id: string;
      next_state_hash: string;
      state_change_id: string;
    }>;
  };
  const download = await getWorkspaceEnvelopeDownload(
    p.workspace.id,
    d.envelopeId,
    "signed",
    { database },
  );
  const final = (await storageService.getObject(download.key)).body;
  const seal = await checkSeal({
    bytes: final,
    pinSha256: native.seal.certificate_sha256,
  });
  assert.equal(seal.verdict, "SEAL_VALID_PINNED");
  const checks = await checkAgainstDual({
    record: native,
    fileSha256: sha256(final),
    sealHolds: true,
    getJson: async (url: string) => {
      const r = await h.standIn.fetch(url);
      return { status: r.status, json: await r.json() };
    },
  });
  assert.equal(checks.outcome, "pass", JSON.stringify(checks.checks));
  // The partner joins its own applicant to the signed webhook using the API reference.
  const effects = new Map<string, string>();
  const last = native.stages.at(-1)!;
  const receiver = await openTestReceiver(
    subscription,
    webhook.publicKey,
    (body, _id, key) => {
      const data = JSON.parse(body).data;
      assert.deepEqual(data, {
        organization_id: reference.organizationId,
        object_id: reference.objectId,
        template_id: reference.templateId,
        manifest_sha256: reference.manifestSha256,
        completion_action_id: last.action_id,
        state_change_id: last.state_change_id,
        state_hash: last.next_state_hash,
        sealed_pdf_sha256: sha256(final),
      });
      if (effects.has(key)) {
        assert.equal(effects.get(key), body);
        return 200;
      }
      effects.set(key, body);
      return 503;
    },
  );
  try {
    const beforeReplay = writes();
    assert.deepEqual(
      await scan(c, p.workspace.id, destinations, receiver.send),
      { collected: 1, checked: 1 },
    );
    const [delivery] = await deliveryHistory(c, p);
    assert.equal(delivery?.lastStatus, 503);
    assert.equal(delivery.envelopeId, d.envelopeId);
    assert.equal(delivery.state, "unknown");
    assert.equal(
      (await scan(c, p.workspace.id, destinations, receiver.send)).checked,
      0,
    );
    assert.equal(
      await replay(
        c,
        p,
        delivery.id,
        subscription,
        destinations,
        receiver.send,
      ),
      "delivered",
    );
    const [confirmed] = await deliveryHistory(c, p);
    assert.deepEqual(
      confirmed?.history.map((attempt) => attempt.status),
      [200, 503],
    );
    assert.equal(confirmed?.eventId, delivery.eventId);
    assert.equal(effects.size, 1);
    assert.equal(writes(), beforeReplay);
    assert.equal((await preflight()).status, 404);
  } finally {
    await receiver.close();
  }

  const next = await (
    await apiDraft({ ...draftBody, requestKey: randomUUID() })
  ).json();
  await recordAgreement(c, p, next.envelopeId);
  await sendAgreement(c, p, next.envelopeId, {
    confirm: true,
    expiresInDays: 1,
  });
  const pending = await (await launch(next.envelopeId)).json(),
    unused = await (await launch(next.envelopeId)).json();
  const opened = await redeem(pending.launchPath, origin);
  const openId = opened.headers.get("location")!.split("/").at(-1)!,
    openKey = opened.headers.get("set-cookie")!.split(";")[0]!.split("=")[1]!;
  assert.ok((await embeddedEntry(c, openId, openKey, meta)).verification);
  const revoked = await ownerPost({
    action: "revoke",
    id: g.id,
    confirm: true,
  });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).receipt.objectId, g.receipt.objectId);
  assert.equal((await apiDraft(draftBody)).status, 404);
  await assert.rejects(completedEntry(c, id, key, sealed));
  await assert.rejects(embeddedEntry(c, openId, openKey, meta));
  assert.equal((await redeem(unused.launchPath, origin)).status, 404);
  assert.equal((await launch(next.envelopeId)).status, 404);
  assert.equal((await preflight(next.envelopeId)).status, 404);
  h.advance(3 * 60000);
  assert.equal(
    (
      await apiDraft(
        { ...draftBody, requestKey: randomUUID() },
        { authorization: "Bearer " + otherGrant.credential },
      )
    ).status,
    404,
  );
  assert.equal(
    (await proxy(new NextRequest(location, { headers: framed }))).headers.get(
      "x-frame-options",
    ),
    "DENY",
  );
});

test("the request form and work-order clients settle submitted actions through the normal routes", async (t) => {
  const { followSubmittedReceipt } =
    await import("../../components/workspace/submitted-receipt.ts");
  const { workOrderTerms } = await import("../negotiations/terms.ts");
  const { inviteTeammate } = await import("../dual-workspace/team.ts");
  const { joinWithInvitation } = await import("../dual-workspace/members.ts");
  const h = harness({
      identity: DUAL_IDENTITY_ORIGIN,
      sandbox: DUAL_SANDBOX_ORIGIN,
    }),
    c = h.tenant();
  const sender = await signUp(h, "receipt-http");
  await fund(h, sender);
  const p = await senderPresence(c, sender.token);
  const template = await saveTenantTemplate(
    c,
    p,
    await draft(h, p, peopleOf(1), 2),
    { name: "Supplier" },
  );
  const memberEmail = "review+" + randomUUID() + "@example.test";
  await inviteTeammate(h.workspace, sender.token, {
    consent: true,
    email: memberEmail,
  });
  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(memberEmail, "invite"),
  });
  const memberToken = joined.session!.token;
  const { approverPresence } = await import("./approvers.ts");
  const memberWallet = (await approverPresence(c, memberToken)).session.row
    .walletId;
  replaceTenantSeamsForTests({
    fetch: h.standIn.fetch,
    now: c.now,
    sleep: c.sleep,
    email: c.email,
    storage: c.storage,
  });
  t.after(() => replaceTenantSeamsForTests({}));
  const forms = await import("../../app/api/workspace/intake/route.ts");
  const intake = await import("../../app/api/workspace/intake/[id]/route.ts");
  const publicForm = await import("../../app/api/intake/[token]/route.ts");
  const orders = await import("../../app/api/workspace/negotiations/route.ts");
  const order =
    await import("../../app/api/workspace/negotiations/[id]/route.ts");
  const formRead =
    await import("../../app/api/workspace/intake/[id]/receipt/route.ts");
  const orderRead =
    await import("../../app/api/workspace/negotiations/[id]/receipt/route.ts");
  const clientAddress = "submitted-receipt-" + randomUUID();
  const request = (
    url: string,
    method: string,
    token: string,
    body?: unknown,
  ) =>
    new Request(SITE + url, {
      method,
      headers: {
        origin: SITE,
        "content-type": "application/json",
        "x-forwarded-for": clientAddress,
        cookie: "signudoc-dual=" + token,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const nativeWrites = () =>
    h.standIn.requests.filter(
      (r) =>
        r.path === "/ebus/nonce" ||
        (r.method === "POST" &&
          ["/templates", "/ebus/prepare", "/ebus/execute"].includes(r.path)),
    ).length;
  const mail = outbox.length;
  h.standIn.pendingReads = 2;
  async function finish(started: Response, token: string) {
    assert.equal(
      started.status,
      202,
      JSON.stringify(await started.clone().json()),
    );
    const { check } = await started.clone().json();
    const records: string[] = [];
    const baseline = nativeWrites();
    let checking = 0;
    const client: typeof fetch = async (input, init) => {
      const url = String(input),
        method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const req = request(url, method, token, body);
      if (url.endsWith("/receipt")) {
        records.push(body.action);
        assert.equal(body.action, "read_receipt");
        assert.equal(
          url,
          "/api/workspace/" + check.area + "/" + check.id + "/receipt",
        );
        return check.area === "intake"
          ? formRead.POST(req, params(check.id))
          : method === "PATCH"
            ? orderRead.PATCH(req, params(check.id))
            : orderRead.POST(req, params(check.id));
      }
      if (method === "GET") return order.GET(req, params(check.id));
      assert.equal(body.action, "finish_draft");
      records.push(body.action);
      return intake.POST(req, params(check.id));
    };
    const last = await followSubmittedReceipt(
      started,
      new AbortController().signal,
      () => checking++,
      client,
      async () => {},
    );
    assert.equal(last.status, 200, JSON.stringify(await last.clone().json()));
    assert.equal(checking, 1);
    assert.deepEqual(
      records,
      check.kind === "exercise"
        ? ["read_receipt", "read_receipt", "finish_draft"]
        : ["read_receipt", "read_receipt"],
    );
    assert.equal(nativeWrites(), baseline);
    assert.equal(outbox.length, mail);
    return last.json();
  }
  const formPath = "/api/workspace/intake",
    orderPath = "/api/workspace/negotiations";
  const grant = await forms.POST(
    request(formPath, "POST", sender.token, {
      confirm: true,
      title: "Reviewed inquiry",
      expiresInDays: 1,
      templateId: template.id,
      requestKey: randomUUID(),
    }),
  );
  const grantCheck = (await grant.clone().json()).check;
  assert.ok(grantCheck);
  const checkPath = formPath + "/" + grantCheck.id + "/receipt";
  const bad = await formRead.POST(
    request(checkPath, "POST", sender.token, {
      action: "read_receipt",
      ...grantCheck,
      check: { ...grantCheck, until: grantCheck.until + 10000 },
    }),
    params(grantCheck.id),
  );
  assert.equal(bad.status, 409);
  await finish(grant, sender.token);
  const form = (
    await (await forms.GET(request(formPath, "GET", sender.token))).json()
  ).forms.find((x: { id: string }) => x.id === grantCheck.id);
  assert.ok(form.path);
  const token = form.path.split("/").at(-1)!;
  assert.equal(
    (
      await publicForm.POST(
        request(form.path, "POST", "", {
          name: "Requested Guest",
          email: "intake@example.test",
          application: "Please prepare my agreement.",
          requestKey: randomUUID(),
        }),
        { params: Promise.resolve({ token }) },
      )
    ).status,
    200,
  );
  const view = await (
    await forms.GET(request(formPath, "GET", sender.token))
  ).json();
  const application = view.applications.find(
    (a: { formId: string }) => a.formId === form.id,
  );
  const exercise = await intake.POST(
    request(formPath + "/" + form.id, "POST", sender.token, {
      action: "convert",
      confirm: true,
      requestId: application.id,
    }),
    params(form.id),
  );
  const checkExercise = (await exercise.clone().json()).check;
  const made = await finish(exercise, sender.token);
  assert.ok(made.envelopeId);
  const beforeReplay = nativeWrites();
  const replay = await intake.POST(request(formPath + "/" + form.id, "POST", sender.token, {
    action: "finish_draft", reference: application.id, check: checkExercise,
  }), params(form.id));
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).envelopeId, made.envelopeId);
  assert.equal(nativeWrites(), beforeReplay);
  assert.equal(outbox.length, mail);
  const own = randomUUID(),
    detail = orderPath + "/" + own;
  t.after(async () => {
    await database.query(
      "delete from dual_work_order_versions where order_id=$1",
      [own],
    );
    await database.query(
      "delete from dual_work_order_negotiations where id=$1",
      [own],
    );
  });
  const opening = await orders.POST(
    request(orderPath, "POST", sender.token, {
      id: own,
      action: "open",
      counterpart: memberWallet,
      title: "Equipment order",
      guest: { name: "Guest", email: "guest@example.test" },
      clauses: workOrderTerms,
    }),
  );
  const opened = await finish(opening, sender.token);
  assert.equal(opened.order.versions[0].verified, true);
  const proposal = await order.PATCH(
    request(detail, "PATCH", memberToken, {
      action: "propose",
      revision: 1,
      digest: opened.order.versions[0].digest,
      requestId: randomUUID(),
      clauses: workOrderTerms.map((clause, i) =>
        i === 0 ? { ...clause, text: "Deliver on Friday." } : clause,
      ),
    }),
    params(own),
  );
  const check = (await proposal.clone().json()).check,
    proof = { kind: check.kind, reference: check.reference, check };
  assert.equal(
    (
      await orderRead.POST(
        request(detail + "/receipt", "POST", sender.token, proof),
        params(own),
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await orderRead.PATCH(
        request(detail + "/receipt", "PATCH", memberToken, {
          ...proof,
          reference: "1",
        }),
        params(own),
      )
    ).status,
    409,
  );
  const log = h.standIn.actionLogs.at(-1)!;
  const saved = log.nonce;
  log.nonce++;
  assert.equal(
    (
      await orderRead.PATCH(
        request(detail + "/receipt", "PATCH", memberToken, proof),
        params(own),
      )
    ).status,
    409,
  );
  log.nonce = saved;
  log.pendingReadsLeft = 1;
  const proposed = await finish(proposal, memberToken);
  assert.equal(proposed.order.versions[1].verified, true);
  assert.equal(proposed.order.versions[1].revision, 2);
  h.advance(45_001);
  assert.equal(
    (
      await orderRead.PATCH(
        request(detail + "/receipt", "PATCH", memberToken, proof),
        params(own),
      )
    ).status,
    409,
  );
  // The owner has accepted v2. Dual acknowledged the mint, but has not yet
  // indexed its exact action. The UI must follow that receipt, never Accept again.
  let acceptanceAction = "";
  let hideAcceptance = true;
  replaceTenantSeamsForTests({
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (hideAcceptance && acceptanceAction && url.pathname === "/public/action-logs"
        && url.searchParams.get("id") === acceptanceAction) return new Response(null, { status: 404 });
      const response = await h.standIn.fetch(input, init);
      if (url.pathname === "/ebus/execute") acceptanceAction = h.standIn.actionLogs.at(-1)!.id;
      return response;
    },
    now: c.now, sleep: c.sleep, email: c.email, storage: c.storage,
  });
  const executions = () => h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  const beforeAccept = executions();
  const accept = await order.POST(request(detail, "POST", sender.token, {
    action: "accept", requestId: randomUUID(), revision: 2, digest: proposed.order.versions[1].digest,
  }), params(own));
  assert.equal(accept.status, 202, JSON.stringify(await accept.clone().json()));
  assert.equal(executions(), beforeAccept + 1);
  const submitted = (await accept.clone().json()).check;
  assert.equal(submitted.kind, "acceptance");
  assert.equal(submitted.reference, "3");
  const checkAcceptance = { action: "read_receipt", kind: "acceptance", reference: "3", check: submitted };
  const afterAccept = nativeWrites();
  const pending = await order.GET(request(detail, "GET", sender.token), params(own));
  const v3 = (await pending.json()).order.versions[2];
  assert.equal(v3.submitted, true);
  assert.equal(v3.receipt, null);
  assert.equal((await orderRead.PATCH(request(detail + "/receipt", "PATCH", memberToken, checkAcceptance), params(own))).status, 403);
  assert.equal((await orderRead.POST(request(detail + "/receipt", "POST", sender.token, {
    ...checkAcceptance, reference: "2",
  }), params(own))).status, 409);
  assert.equal((await orderRead.POST(request(detail + "/receipt", "POST", sender.token, checkAcceptance), params(own))).status, 202);
  hideAcceptance = false;
  h.standIn.actionLogs.at(-1)!.pendingReadsLeft = 1;
  const accepted = await finish(accept, sender.token);
  assert.equal(accepted.order.versions.length, 3);
  assert.equal(accepted.order.versions[2].receipt.actionId, acceptanceAction);
  assert.equal(accepted.order.versions[2].verified, true);
  assert.equal(accepted.order.versions[2].digest, proposed.order.versions[1].digest);
  assert.equal(accepted.order.versions[2].pdfHash, proposed.order.versions[1].pdfHash);
  assert.equal(accepted.order.draftId, null);
  assert.equal(nativeWrites(), afterAccept);
  assert.equal(outbox.length, mail);
  h.advance(45_001);
  const expiredCheck = await orderRead.POST(
    request(detail + "/receipt", "POST", sender.token, checkAcceptance), params(own),
  );
  assert.equal(expiredCheck.status, 409);
  assert.equal(nativeWrites(), afterAccept);
});
