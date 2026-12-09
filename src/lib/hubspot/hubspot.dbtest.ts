import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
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
  recordSignerConsent,
  sendSignerEmailCode,
  submitSigningForToken,
  verifySignerCheck,
} from "../signing.ts";
import {
  senderPresence,
  type SenderPresence,
} from "../dual-tenant/authority.ts";

import {
  tenantContextFrom,
  type TenantContext,
} from "../dual-tenant/context.ts";

import { createTenantDraft } from "../dual-tenant/draft.ts";

import { recordAgreement } from "../dual-tenant/record.ts";
import { sendAgreement } from "../dual-tenant/send.ts";
import { readTenantAgreement } from "../dual-tenant/store.ts";
import { advanceTenantAgreement } from "../dual-tenant/worker.ts";
import { saveTenantTemplate } from "../dual-tenant/templates.ts";
import { review, createLinkedDraft, writeback, overview } from "./deals.ts";
import { hubspot, REVIEW_FIELDS } from "./client.ts";
const SECRET = "crm-fixture-test-secret-0123456789abcdef";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const fixtureWorkspaces = new Set<string>();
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-hubspot-"));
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
  if (database) {
    const values = [[...fixtureWorkspaces]];

    try {
      await database.query(
        "DELETE FROM envelopes WHERE workspace_id = ANY($1::text[])",
        values,
      );
      await database.query(
        "DELETE FROM dual_workspaces WHERE id = ANY($1::text[])",
        values,
      );
    } finally {
      await database.end();
    }
  }

  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  if (workDir) await rm(workDir, { force: true, recursive: true });
});

function harness() {
  const clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
  const transport = {
    bases: standIn.bases,
    fetch: standIn.fetch,
    sleep: noWait,
  };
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
    sleep: noWait,
    transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: noWait },
  };
  const tenant = (): TenantContext =>
    tenantContextFrom(workspace.config, {
      database,
      email: () => emailService,
      now: () => clock,
      settleDelaysMs: [0, 0, 0],
      sleep: noWait,
      storage: () => storageService,
      transport,
      workspace,
    });

  return {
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

  const presence = await senderPresence(h.tenant(), token);

  await claimFaucet(h.workspace, token, {
    confirm: true,
    organizationId: created.view.organization.id,
    amount: FAUCET_GRANT_BASE_UNITS,
  });
  fixtureWorkspaces.add(presence.workspace.id);

  return { organizationId: created.view.organization.id, presence, token };
}

async function samplePdf(text: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  pdf.addPage([612, 792]).drawText(text, { font, x: 72, y: 720 });

  return pdf.save();
}

async function sign(party: { email: string; fields: string[]; name: string }) {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast(
      (m) => m.to === party.email && m.template === "signing_invitation",
    )?.textBody ?? "",
  )?.[1];
  assert.ok(invited, "guest received their original invitation");
  const token = decodeURIComponent(invited);
  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast(
      (m) => m.to === party.email && m.template === "signing_code",
    )?.textBody ?? "",
  )?.[0];
  const passed = { database, verifiedMethods: ["email_code" as const] };

  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    passed,
  );

  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 0,
      fields: party.fields.map((fieldId) => ({
        fieldId,
        inputMethod: "typed",
        type: "signature",
        value: party.name,
      })),
    },
    { ...passed, emailService, storageService },
  );
}

async function setup(label: string) {
  const h = harness(),
    { presence } = await signUp(h, label);
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "terms.pdf",
    title: "Ordinary work order",
    pdf: await samplePdf("Fictional services"),
    guests: [{ email: "previous@example.test", name: "Previous guest" }],
    recordVersion: 2,
  });
  const t = await saveTenantTemplate(h.tenant(), presence, envelopeId, {
    name: "Service agreement",
    roleNames: ["Customer"],
  });
  const state = {
    portal: "12345",
    associated: "42",
    name: "Test deal",
    first: "Fern",
    email: "fern@example.test",
    ref: "",
    receipt: "",
    writes: 0,
    requests: 0,
    accountReads: 0,
    drop: false,
    suppress: false,
  };
  const id = (100000 + Math.floor(Math.random() * 900000)).toString(),
    s = { deal: id, contact: "42", template: t.id };
  const crm = hubspot(
    {
      workspaceId: presence.workspace.id,
      portalId: "12345",
      token: "fixture-only",
    },
    async (url, init) => {
      state.requests++;
      const u = new URL(String(url));
      assert.equal(u.origin, "https://api.hubapi.com");
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer fixture-only",
      );
      assert.equal(init?.redirect, "error");
      if (u.pathname === "/account-info/2026-09/details") {
        state.accountReads++;
        return Response.json({ portalId: Number(state.portal) });
      }
      if (u.pathname === "/crm/objects/2026-09/contacts/42")
        return Response.json({
          id: "42",
          archived: false,
          properties: {
            firstname: state.first,
            lastname: "Synthetic",
            email: state.email,
          },
        });
      assert.equal(u.pathname, "/crm/objects/2026-09/deals/" + id);
      if (init?.method === "PATCH") {
        state.writes++;
        const body = JSON.parse(String(init.body));
        assert.deepEqual(
          Object.keys(body.properties).sort(),
          [...REVIEW_FIELDS].sort(),
        );
        assert.doesNotMatch(
          String(init.body),
          /fern@example|Synthetic|Test deal/,
        );
        if (!state.suppress) {
          state.ref = body.properties.signudoc_public_reference;
          state.receipt = body.properties.signudoc_completion_receipt;
        }
        if (state.drop) throw new TypeError("Fixture lost the update response");
      }
      return Response.json({
        id,
        archived: false,
        properties: {
          dealname: state.name,
          signudoc_public_reference: state.ref || null,
          signudoc_completion_receipt: state.receipt || null,
        },
        associations: { contacts: { results: [{ id: state.associated }] } },
      });
    },
  );
  return { h, presence, s, crm, state };
}
async function finish(
  h: Harness,
  p: SenderPresence,
  id: string,
  guest: { name: string; email: string },
) {
  await recordAgreement(h.tenant(), p, id);
  await sendAgreement(h.tenant(), p, id, { confirm: true, expiresInDays: 7 });
  const fields = await database.query<{ id: string }>(
    "select id from fields where envelope_id=$1",
    [id],
  );
  await sign({ ...guest, fields: fields.rows.map((x) => x.id) });
  for (let i = 0; i < 2; i++) await advanceTenantAgreement(h.tenant(), id);
  const a = await readTenantAgreement(database, id);
  assert.ok(a?.completionReleasedAt);
  return a;
}
test("an owner reviews a real template and contact, obtains one signed draft and reads one exact acknowledgement after a lost CRM response", async (t) => {
  const { h, presence: p, s, crm, state } = await setup("crm-journey"),
    c = h.tenant();
  const found = await overview(c, p, crm);
  assert.equal(found.templates[0]?.id, s.template);
  const r = await review(c, p, s, crm);
  const ids = await Promise.all([
    createLinkedDraft(c, p, s, r.digest, crm),
    createLinkedDraft(c, p, s, r.digest, crm),
  ]);
  assert.equal(ids[0], ids[1]);
  const id = ids[0]!;
  await assert.rejects(writeback(c, p, s.deal, crm), /verified completion/);
  const a = await finish(h, p, id, r.customer);
  state.drop = true;
  const ack = await writeback(c, p, s.deal, crm);
  assert.equal(ack.state, "verified");
  assert.equal(ack.reference, a.businessRef);
  assert.equal(state.ref, ack.reference);
  assert.equal(state.receipt, ack.receipt);
  const packet = JSON.parse(ack.receipt),
    last = JSON.parse(a.registration!).record.stages.at(-1);
  assert.equal(packet.object_id, a.objectId);
  assert.equal(packet.completion_action_id, last.action_id);
  assert.equal(packet.state_change_id, last.state_change_id);
  assert.equal(packet.state_hash, last.next_state_hash);
  assert.equal(packet.sealed_pdf_sha256, last.snapshot.final_sha256);
  assert.equal(state.writes, 1);
  assert.equal(await createLinkedDraft(c, p, s, r.digest, crm), id);
  assert.deepEqual(await writeback(c, p, s.deal, crm), ack);
  assert.equal(state.writes, 1);
  state.ref = "another reference";
  await assert.rejects(writeback(c, p, s.deal, crm), /not been confirmed/);
  assert.equal(state.writes, 1);
  assert.equal((await overview(c, p, crm)).deals[0]?.state, "confirming");
  t.diagnostic(
    JSON.stringify({
      portal: state.portal,
      deal: s.deal,
      contact: s.contact,
      envelope: id,
      reference: ack.reference,
      receipt: packet,
      patches: state.writes,
      distinctDrafts: new Set(ids).size,
    }),
  );
});
test("wrong portal, unassociated contact, changed review, scope and edited draft fail before a provider write", async () => {
  const { h, presence: p, s, crm, state } = await setup("crm-held"),
    c = h.tenant();
  const other = await signUp(h, "other");
  await assert.rejects(review(c, other.presence, s, crm));
  assert.equal(state.requests, 0);
  state.portal = "9";
  await assert.rejects(review(c, p, s, crm), /configured HubSpot account/);
  assert.equal(state.requests, 1);
  state.portal = "12345";
  state.associated = "15";
  await assert.rejects(review(c, p, s, crm), /associated|confirmed/);
  state.associated = "42";
  const r = await review(c, p, s, crm);
  state.email = "changed@example.test";
  await assert.rejects(createLinkedDraft(c, p, s, r.digest, crm), /changed/);
  assert.equal((await overview(c, p, crm)).deals.length, 0);
  state.email = r.customer.email;
  const id = await createLinkedDraft(c, p, s, r.digest, crm);
  await database.query(
    "update envelopes set title='Changed customer terms' where id=$1",
    [id],
  );
  const prior = h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);
  await assert.rejects(recordAgreement(c, p, id), /differs from the draft/);
  assert.equal(h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/), prior);
  assert.equal(state.writes, 0);
});
test("unverified sealed file and occupied properties hold writeback; a lost uncommitted PATCH permits only read-only reconciliation", async () => {
  const { h, presence: p, s, crm, state } = await setup("crm-reconcile"),
    c = h.tenant(),
    r = await review(c, p, s, crm);
  const id = await createLinkedDraft(c, p, s, r.digest, crm);
  await finish(h, p, id, r.customer);
  const key = (
    await database.query("select signed_pdf_key from envelopes where id=$1", [
      id,
    ])
  ).rows[0].signed_pdf_key;
  const original = await storageService.getObject(key);
  await storageService.putObject({
    key,
    body: Buffer.from("different sealed PDF"),
    contentType: "application/pdf",
  });
  await assert.rejects(
    writeback(c, p, s.deal, crm),
    /could not both be verified/,
  );
  assert.equal(state.writes, 0);
  await storageService.putObject({
    key,
    body: original.body,
    contentType: "application/pdf",
  });
  state.ref = "old signed deal";
  await assert.rejects(writeback(c, p, s.deal, crm), /already has a reference/);
  assert.equal(state.writes, 0);
  state.ref = "";
  state.drop = true;
  state.suppress = true;
  await assert.rejects(writeback(c, p, s.deal, crm), /has not been confirmed/);
  state.drop = false;
  state.suppress = false;
  await assert.rejects(writeback(c, p, s.deal, crm), /previous write/);
  assert.equal(state.writes, 1);
});
