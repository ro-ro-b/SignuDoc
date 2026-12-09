import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { withTransaction } from "../db/connection.ts";
import { afterStatement, openTestDatabase } from "../db/test-database.ts";
import {
  listWorkspaceJobs,
  readWorkspaceJob,
  updateWorkspaceJob,
  withCurrentJobApproval,
} from "../job-handoff/booking.ts";
import {
  readCurrentInternalInvoice,
  renderInternalInvoiceCsv,
  renderInternalInvoicePdf,
} from "../job-handoff/invoice.ts";
import { archivedQuoteIdentity, readQuoteSourcePages } from "../job-handoff/source.ts";
import { DownloadAccessError, getWorkspaceEnvelopeDownload } from "../downloads.ts";
import { tenantHolderReceiptDocument, tenantRecordDocument } from "../dual-tenant/publish.ts";
import { readHolderVersionStatus } from "../dual-tenant/holder-version-status.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { sha256Hex } from "../dual-tenant/snapshot.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { joinWithInvitation } from "../dual-workspace/members.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { inviteTeammate } from "../dual-workspace/team.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import { eraseSignerData } from "../signer-data.ts";
import { workspaceOwnerRef } from "../envelope-owner.ts";
import { buildEnvelopeOriginalPdfKey } from "../services/storage-keys.ts";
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
import {
  senderPresence,
  viewerPresence,
  type SenderPresence,
} from "../dual-tenant/authority.ts";
import { callTenantDual } from "../dual-tenant/client.ts";
import { tenantContextFrom, type TenantContext } from "../dual-tenant/context.ts";
import { parsePublicObject } from "../dual-tenant/contract.ts";
import { proveRetentionAgreement } from "../dual-tenant/retention-proof.ts";
import {
  checkAgainstDual,
  DUAL_SANDBOX_ORIGIN,
} from "../../../public/verify/tenant/record-check.js";
import { decideApproval } from "../dual-tenant/approval.ts";
import {
  saveTenantTemplate,
  createTenantDraftFromTemplate,
} from "../dual-tenant/templates.ts";
import { createContractSuccessor } from "./successors.ts";
import { listTenantParties, createTenantDraft } from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { recordAgreement } from "../dual-tenant/record.ts";
import { sendAgreement } from "../dual-tenant/send.ts";
import { readTenantAgreement } from "../dual-tenant/store.ts";
import { tenantAgreementView } from "../dual-tenant/view.ts";
import { advanceTenantAgreement } from "../dual-tenant/worker.ts";
import { readWorkspaceQuoteHistory } from "./quote-history.ts";
import { calendarDateOf } from "./due.ts";
import {
  changeContractItem,
  checkContractItem,
  openContractItem,
  readItemRow,
} from "./items.ts";
import {
  proveContract,
  readContractRegister,
  readContractView,
} from "./register.ts";

// The signed agreement register end to end, against a real Postgres. Dual is
// SIMULATED by the in-memory stand-in (src/lib/dual-workspace/stand-in.ts)
// and so is email; nothing reaches a network. Fictional workspaces sign one
// agreement, then open, reschedule and close its obligations on Dual. Run
// with `npm run test:db`.

const SECRET = "contracts-dbtest-secret-0123456789abcdef";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const fixtureWorkspaces = new Set<string>();
const envBefore = new Map<string, string | undefined>();
const outbox: TransactionalEmailMessage[] = [];
const emailService = {
  send: async (message: TransactionalEmailMessage) => {
    outbox.push(message);

    return { accepted: [message.to], messageId: `m-${String(outbox.length)}`, rejected: [] };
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-contracts-"));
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
      await database.query("DELETE FROM envelopes WHERE workspace_id = ANY($1::text[])", values);
      await database.query("DELETE FROM dual_workspaces WHERE id = ANY($1::text[])", values);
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

function harness({ canonicalReceipt = false } = {}) {
  const clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
  let dropNextExecute = false;
  // Dual takes the request and runs it; the answer never arrives.
  const lossy = async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const response = await standIn.fetch(
      canonicalReceipt && url.origin === DUAL_SANDBOX_ORIGIN
        ? new URL(url.pathname + url.search, standIn.bases.sandbox).href
        : href,
      init,
    );

    if (dropNextExecute && new URL(href).pathname.endsWith("/ebus/execute")) {
      dropNextExecute = false;
      throw new TypeError("The connection dropped after Dual took the request.");
    }

    return response;
  };
  const transport = {
    bases: canonicalReceipt ? { ...standIn.bases, sandbox: DUAL_SANDBOX_ORIGIN } : standIn.bases,
    fetch: lossy as typeof fetch,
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
    dropNextExecute: () => {
      dropNextExecute = true;
    },
    executes: () => standIn.count("sandbox", "POST", /^\/ebus\/execute$/),
    standIn,
    templates: () => standIn.count("sandbox", "POST", /^\/templates$/),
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

  await confirmEmail(h.workspace, token, { code: h.standIn.latestCode(email, "confirm") });

  const created = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: `${label} Studio`,
  });

  assert.ok(created.view.step === "active");

  const presence = await senderPresence(h.tenant(), token);

  fixtureWorkspaces.add(presence.workspace.id);

  return { organizationId: created.view.organization.id, presence, token };
}

async function samplePdf(text: string): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  pdf.addPage([612, 792]).drawText(text, { font, x: 72, y: 720 });

  return pdf.save();
}

async function sign(envelopeId: string, party: { email: string; fields: string[]; name: string }) {
  const invited = /\/sign\/([^\s"<]+)/.exec(
    outbox.findLast((m) => m.to === party.email && m.template === "signing_invitation")
      ?.textBody ?? "",
  )?.[1];
  let token = invited ? decodeURIComponent(invited) : null;

  if (!token) {
    const link = await issueSigningLink({ expiresInSeconds: 3600 });

    await database.query(
      `update signers set signing_token_hash = $1, signing_token_expires_at = $2
       where envelope_id = $3 and email = $4 and status = 'notified'`,
      [link.tokenHash, link.exp, envelopeId, party.email],
    );
    token = link.token;
  }

  await sendSignerEmailCode(token, { database, emailService });

  const code = /^\d{6}$/m.exec(
    outbox.findLast((m) => m.to === party.email && m.template === "signing_code")?.textBody ?? "",
  )?.[0];
  const passed = { database, verifiedMethods: ["email_code" as const] };

  await verifySignerCheck(token, { code, method: "email_code" }, { database });
  await recordSignerConsent(token, { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION }, passed);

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

/** A funded owner's one-guest agreement, signed, completed and published. */
async function signedAgreement(
  h: Harness,
  presence: SenderPresence,
  title: string,
  withApproval = false,
  pdf?: Uint8Array,
) {
  const guest = {
    email: `guest+${randomUUID().slice(0, 8)}@example.test`,
    name: "Fern Fictional",
  };
  let { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "agreement.pdf",
    guests: [guest],
    pdf: pdf ?? await samplePdf("A fictional, non-binding agreement."),
    recordVersion: 2,
    title,
  });
  if (withApproval) {
    const template = await saveTenantTemplate(
      h.tenant(),
      presence,
      envelopeId,
      {
        name: "Signed contract with approval",
        roleNames: ["Customer"],
        approvalRequired: true,
      },
    );
    ({ envelopeId } = await createTenantDraftFromTemplate(
      h.tenant(),
      presence,
      template.id,
      { title, guests: [guest] },
    ));
  }
  const fields = await database.query<{ id: string }>(
    `select f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );

  await recordAgreement(h.tenant(), presence, envelopeId);
  if (withApproval)
    await decideApproval(h.tenant(), presence, envelopeId, {
      decision: "approved",
      confirm: true,
    });
  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  await sign(envelopeId, {
    ...guest,
    fields: fields.rows.map((row) => row.id),
  });

  for (let round = 0; round < 2; round += 1) {
    await advanceTenantAgreement(h.tenant(), envelopeId);
  }

  const agreement = (await readTenantAgreement(database, envelopeId))!;

  assert.ok(
    agreement.completionReleasedAt,
    agreement.releaseProblem ?? "completion held",
  );

  return { agreement, envelopeId };
}

const code = (expected: string) => (error: unknown) =>
  error instanceof TenantError && error.code === expected;

const open = (
  h: Harness,
  presence: SenderPresence,
  envelopeId: string,
  input: { dueOn: string; kind?: string; requestId?: string; title: string },
) =>
  openContractItem(h.tenant(), presence, envelopeId, {
    confirm: true,
    dueOn: input.dueOn,
    kind: input.kind ?? "obligation",
    requestId: input.requestId ?? randomUUID(),
    title: input.title,
  });

async function publicCustom(h: Harness, objectId: string) {
  const read = await callTenantDual(
    "publicObject",
    { credential: { kind: "none" }, params: { objectId } },
    { bases: h.standIn.bases, fetch: h.standIn.fetch },
  );

  assert.equal(read.kind, "ok");

  return parsePublicObject(read.kind === "ok" ? read.json : null);
}

test("the owner opens, reschedules and closes an agreement's items on Dual, each once, bound and proved exactly", async () => {
  const h = harness();
  const owner = await signUp(h, "register");

  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });

  const { agreement, envelopeId } = await signedAgreement(
    h,
    owner.presence,
    "Fictional 50%_supply agreement",
  );
  const workspaceId = owner.presence.workspace.id;
  // A draft is not in the register.
  const { envelopeId: draftId } = await createTenantDraft(h.tenant(), owner.presence, {
    filename: "draft.pdf",
    guests: [{ email: `draft+${randomUUID().slice(0, 8)}@example.test`, name: "Dee Draft" }],
    pdf: await samplePdf("A fictional draft."),
    recordVersion: 2,
    title: "Fictional supply draft",
  });

  // Search: title words (literally), or an exact reference.
  const all = await readContractRegister(database, workspaceId, null);

  assert.deepEqual(all.agreements.map((entry) => entry.envelopeId), [envelopeId]);
  assert.equal(all.agreements[0]!.proof, null);
  assert.deepEqual(
    (await readContractRegister(database, workspaceId, "50%_SUP")).agreements.map((e) => e.envelopeId),
    [envelopeId],
  );
  assert.equal((await readContractRegister(database, workspaceId, "50%x")).agreements.length, 0);
  assert.equal((await readContractRegister(database, workspaceId, "draft")).agreements.length, 0);
  assert.deepEqual(
    (await readContractRegister(database, workspaceId, agreement.businessRef.toLowerCase()))
      .agreements.map((e) => e.envelopeId),
    [envelopeId],
  );
  await assert.rejects(readContractView(database, workspaceId, draftId), code("not_found"));

  // Open: proved owner and agreement, one template, one mint, read back.
  const before = { executes: h.executes(), templates: h.templates() };
  const requestId = randomUUID();
  const opened = await open(h, owner.presence, envelopeId, {
    dueOn: "2027-06-30",
    kind: "renewal",
    requestId,
    title: "Renew the fictional licence",
  });

  assert.deepEqual(opened.settlement, { revision: 1, state: "confirmed" });
  assert.equal(h.executes(), before.executes + 1);
  assert.equal(h.templates(), before.templates + 1);

  const itemId = opened.itemId!;
  let item = (await readItemRow(database, itemId))!;

  assert.equal(item.revision, 1);
  assert.equal(item.status, "open");
  assert.equal(item.title, "Renew the fictional licence");
  assert.equal(item.due_on, "2027-06-30");
  assert.equal(item.agreement_object_id, agreement.objectId);

  // On Dual: the binding and a salted digest, never the title or date.
  const onDual = await publicCustom(h, item.object_id!);
  const published = JSON.stringify(onDual.custom);

  assert.equal(onDual.owner.toLowerCase(), agreement.ownerAddress);
  assert.equal(onDual.custom?.agreement_ref, agreement.businessRef);
  assert.equal(onDual.custom?.agreement_object_id, agreement.objectId);
  assert.equal(onDual.custom?.item_id, itemId);
  assert.equal(onDual.custom?.transition, "opened");
  assert.match(String(onDual.custom?.terms_sha256), /^[0-9a-f]{64}$/);
  assert.ok(!published.includes("licence") && !published.includes("2027-06-30"));

  // Both the current view and its journal must match the committed terms.
  await database.query("UPDATE dual_contract_items SET title = 'Changed locally' WHERE id = $1", [itemId]);
  const changedTitle = await proveContract(h.tenant(), workspaceId, envelopeId);
  assert.equal(changedTitle.items[itemId]?.state, "mismatch");
  await assert.rejects(
    changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
      confirm: true,
      expectedRevision: 1,
      transition: "closed",
    }),
    code("mismatch"),
  );
  assert.equal(h.executes(), before.executes + 1);
  await database.query("UPDATE dual_contract_items SET title = $2 WHERE id = $1", [itemId, item.title]);
  await database.query("UPDATE dual_contract_item_writes SET due_on = '2027-07-01' WHERE item_id = $1", [itemId]);
  const changedJournal = await proveContract(h.tenant(), workspaceId, envelopeId);
  assert.equal(changedJournal.items[itemId]?.state, "mismatch");
  await database.query("UPDATE dual_contract_item_writes SET due_on = $2 WHERE item_id = $1", [itemId, item.due_on]);

  // The same submission again opens nothing more.
  const again = await open(h, owner.presence, envelopeId, {
    dueOn: "2027-06-30",
    kind: "renewal",
    requestId,
    title: "Renew the fictional licence",
  });

  assert.equal(again.itemId, itemId);
  assert.equal(h.executes(), before.executes + 1);

  // Reschedule at the revision seen; the same stale revision again is refused.
  const rescheduled = await changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
    confirm: true,
    dueOn: "2027-09-30",
    expectedRevision: 1,
    transition: "rescheduled",
  });

  assert.deepEqual(rescheduled, { revision: 2, state: "confirmed" });
  await assert.rejects(
    changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
      confirm: true,
      dueOn: "2027-12-31",
      expectedRevision: 1,
      transition: "rescheduled",
    }),
    code("conflict"),
  );
  assert.equal(h.executes(), before.executes + 2);

  // Two changes at once: exactly one runs.
  const raced = await Promise.allSettled([
    changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
      confirm: true,
      dueOn: "2027-10-31",
      expectedRevision: 2,
      transition: "rescheduled",
    }),
    changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
      confirm: true,
      dueOn: "2027-11-30",
      expectedRevision: 2,
      transition: "rescheduled",
    }),
  ]);

  assert.equal(raced.filter((result) => result.status === "fulfilled").length, 1);
  assert.ok(
    raced.some(
      (result) => result.status === "rejected" && code("conflict")(result.reason),
    ),
  );
  assert.equal(h.executes(), before.executes + 3);

  // Close; a closed item stays closed.
  const closed = await changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
    confirm: true,
    expectedRevision: 3,
    transition: "closed",
  });

  assert.deepEqual(closed, { revision: 4, state: "confirmed" });
  await assert.rejects(
    changeContractItem(h.tenant(), owner.presence, envelopeId, itemId, {
      confirm: true,
      dueOn: "2028-01-31",
      expectedRevision: 4,
      transition: "rescheduled",
    }),
    code("conflict"),
  );
  item = (await readItemRow(database, itemId))!;
  assert.equal(item.status, "closed");
  assert.equal(item.current_receipt?.snapshot.previous_action_id !== "", true);
  assert.equal(h.executes(), before.executes + 4);

  // A lost answer is only read back: the original is found by its number.
  h.dropNextExecute();

  const lost = await open(h, owner.presence, envelopeId, {
    dueOn: "2027-03-31",
    title: "Deliver the fictional quarterly report",
  });

  assert.deepEqual(lost.settlement, { revision: 1, state: "confirmed" });
  assert.equal(h.executes(), before.executes + 5);
  assert.deepEqual(
    await checkContractItem(h.tenant(), owner.presence, envelopeId, lost.itemId!),
    { state: "idle" },
  );

  // The proof: the agreement, and each item's whole chain, read afresh.
  const proof = await proveContract(h.tenant(), workspaceId, envelopeId);

  assert.equal(proof.agreement.outcome, "pass", JSON.stringify(proof.agreement.checks));
  assert.equal(proof.items[itemId]?.state, "verified", proof.items[itemId]?.problems.join("; "));
  assert.equal(proof.items[lost.itemId!]?.state, "verified");

  const view = await readContractView(database, workspaceId, envelopeId);
  const byId = new Map(view.items.map((entry) => [entry.id, entry]));

  // Oldest first; this fixture's clock stands still, so then by id.
  assert.deepEqual(
    view.items.map((entry) => entry.id),
    [itemId, lost.itemId!].sort(),
  );
  assert.deepEqual(
    [itemId, lost.itemId!].map((id) => {
      const entry = byId.get(id)!;

      return [entry.status, entry.revision, entry.history.length];
    }),
    [["closed", 4, 4], ["open", 1, 1]],
  );

  const register = await readContractRegister(database, workspaceId, null);

  assert.equal(register.agreements[0]!.proof?.outcome, "pass");
  assert.deepEqual(register.agreements[0]!.items, {
    closed: 1,
    nextDueOn: "2027-03-31",
    open: 1,
    pending: 0,
  });
  assert.deepEqual(
    register.due.map((entry) => [entry.id, entry.dueOn, entry.pending]),
    [[lost.itemId, "2027-03-31", false]],
  );

  // A teammate reads the register and changes nothing.
  const teammate = `teammate+${randomUUID().slice(0, 8)}@example.test`;

  await inviteTeammate(h.workspace, owner.token, { consent: true, email: teammate });

  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(teammate, "invite"),
  });
  const memberToken = joined.session!.token;

  assert.equal((await viewerPresence(h.tenant(), memberToken)).role, "member");
  await assert.rejects(senderPresence(h.tenant(), memberToken));

  // Another organization's owner: neither the agreement nor its items.
  const stranger = await signUp(h, "stranger");
  const strangerBefore = h.executes();

  await assert.rejects(
    open(h, stranger.presence, envelopeId, { dueOn: "2027-05-01", title: "Not theirs" }),
    code("not_found"),
  );
  await assert.rejects(
    changeContractItem(h.tenant(), stranger.presence, envelopeId, lost.itemId!, {
      confirm: true,
      expectedRevision: 1,
      transition: "closed",
    }),
    code("not_found"),
  );
  assert.equal(
    (await readContractRegister(database, stranger.presence.workspace.id, null)).agreements.length,
    0,
  );
  assert.equal(h.executes(), strangerBefore);

  // Retention removes an agreement's items, terms and proofs with it.
  await database.query("DELETE FROM envelopes WHERE id = $1", [envelopeId]);

  const left = await database.query<{ count: number }>(
    `SELECT (SELECT count(*) FROM dual_contract_items WHERE envelope_id = $1)
          + (SELECT count(*) FROM dual_contract_item_writes WHERE item_id = ANY($2::text[]))
          + (SELECT count(*) FROM dual_contract_proofs WHERE envelope_id = $1) AS count`,
    [envelopeId, [itemId, lost.itemId]],
  );

  assert.equal(Number(left.rows[0]!.count), 0);
});

test("nothing is written for an agreement that does not prove exactly", async () => {
  const h = harness();
  const owner = await signUp(h, "unproved");

  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });

  const { envelopeId } = await signedAgreement(h, owner.presence, "Fictional service agreement");
  const key = (
    await database.query<{ key: string }>(
      `SELECT signed_pdf_key AS key FROM envelopes WHERE id = $1`,
      [envelopeId],
    )
  ).rows[0]!.key;
  const sealed = await storageService.getObject(key);
  const before = { executes: h.executes(), templates: h.templates() };

  // The stored PDF is no longer the one sealed and published.
  await storageService.putObject({
    body: await samplePdf("A different fictional document."),
    contentType: "application/pdf",
    key,
  });
  await assert.rejects(
    open(h, owner.presence, envelopeId, { dueOn: "2027-08-01", title: "Fictional audit" }),
    code("mismatch"),
  );
  assert.equal(
    (await proveContract(h.tenant(), owner.presence.workspace.id, envelopeId)).agreement.outcome,
    "fail",
  );
  assert.equal(
    (await readContractRegister(database, owner.presence.workspace.id, null)).agreements[0]!
      .proof?.outcome,
    "fail",
  );

  // Restored, it proves again, and the item opens.
  await storageService.putObject({ body: sealed.body, contentType: "application/pdf", key });
  assert.deepEqual(h.executes(), before.executes);
  assert.deepEqual(h.templates(), before.templates);

  const opened = await open(h, owner.presence, envelopeId, {
    dueOn: "2027-08-01",
    title: "Fictional audit",
  });

  assert.equal(opened.settlement.state, "confirmed");
  assert.equal(
    (await readContractView(database, owner.presence.workspace.id, envelopeId)).items.length,
    1,
  );
});

test("a reviewed successor rechecks its predecessor, has one draft on replay, and independently signs and proves", async () => {
  const h = harness();
  const owner = await signUp(h, "successors");
  const { presence } = owner;
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const { agreement, envelopeId } = await signedAgreement(
    h,
    presence,
    "Contract for a fictional company",
    true,
  );
  const prior = await readContractView(
    database,
    presence.workspace.id,
    envelopeId,
    true,
  );
  const guests = prior.successorRecipients!;
  const body = {
    kind: "renewal",
    requestId: randomUUID(),
    confirm: true,
    effective: "2027-01-01",
    ends: "2027-12-31",
    terms: "Renew the agreement for twelve months at the agreed annual rate.",
    guests,
    finalSha256: prior.agreement.finalSha256,
  };
  const make = (b: Record<string, unknown>) =>
    createContractSuccessor(h.tenant(), presence, envelopeId, b);
  await assert.rejects(
    make({ ...body, ends: "2026-12-31" }),
    code("invalid_request"),
  );
  await assert.rejects(
    make({ ...body, guests: [{ name: "Other", email: "other@example.test" }] }),
    code("mismatch"),
  );
  const outsider = await signUp(h, "other-successor");
  await assert.rejects(
    createContractSuccessor(h.tenant(), outsider.presence, envelopeId, body),
    code("not_found"),
  );
  const [first, replay] = await Promise.all([make(body), make(body)]);
  assert.deepEqual(replay, first);
  await assert.rejects(
    make({ ...body, terms: "Other terms" }),
    code("mismatch"),
  );
  const id = first.envelopeId;
  assert.equal(
    (await readContractView(database, presence.workspace.id, envelopeId))
      .versions[0]?.id,
    id,
  );
  const source = await database.query<{ key: string }>(
    "SELECT signed_pdf_key AS key FROM envelopes WHERE id=$1",
    [envelopeId],
  );
  const key = source.rows[0]!.key;
  const original = await storageService.getObject(key);
  const damaged = Buffer.from(original.body);
  damaged[15] ^= 1;
  const put = (body: Uint8Array) =>
    storageService.putObject({
      key,
      body: Buffer.from(body),
      contentType: "application/pdf",
    });
  await put(damaged);
  await assert.rejects(
    recordAgreement(h.tenant(), presence, id),
    code("mismatch"),
  );
  await put(original.body);
  await recordAgreement(h.tenant(), presence, id);
  await put(damaged);
  await assert.rejects(
    sendAgreement(h.tenant(), presence, id, {
      confirm: true,
      expiresInDays: 7,
    }),
    code("mismatch"),
  );
  await put(original.body);
  await assert.rejects(
    sendAgreement(h.tenant(), presence, id, {
      confirm: true,
      expiresInDays: 7,
    }),
    /needs your approval/,
  );
  await decideApproval(h.tenant(), presence, id, {
    decision: "approved",
    confirm: true,
  });
  await sendAgreement(h.tenant(), presence, id, {
    confirm: true,
    expiresInDays: 7,
  });
  const fields = await database.query<{ id: string }>(
    "SELECT id FROM fields WHERE envelope_id=$1",
    [id],
  );
  const signer = (await listTenantParties(database, id))[0]!;
  await sign(id, { ...signer, fields: fields.rows.map((f) => f.id) });
  for (let n = 0; n < 2; n++) await advanceTenantAgreement(h.tenant(), id);
  const successor = (await readTenantAgreement(database, id))!;
  assert.ok(successor.completionReleasedAt, successor.releaseProblem ?? "held");
  const record = JSON.parse(successor.registration!).record;
  const pointer = [
    "renewal",
    agreement.businessRef,
    agreement.objectId,
    prior.agreement.completionActionId,
    body.finalSha256,
  ].join(":");
  assert.equal(JSON.parse(successor.manifest.toString()).predecessor, pointer);
  assert.ok(
    record.stages.every(
      (s: { snapshot: { predecessor: string } }) =>
        s.snapshot.predecessor === pointer,
    ),
  );
  const proof = await proveContract(h.tenant(), presence.workspace.id, id);
  assert.equal(
    proof.agreement.outcome,
    "pass",
    JSON.stringify(proof.agreement.checks),
  );
  assert.equal(
    proof.agreement.checks.find((c) => c.id === "predecessor")?.status,
    "pass",
  );
  const childKey = (
    await database.query("SELECT signed_pdf_key FROM envelopes WHERE id=$1", [
      id,
    ])
  ).rows[0].signed_pdf_key;
  assert.equal(
    await proveRetentionAgreement(h.tenant(), storageService, {
      ...successor,
      envelopeId: id,
      objectId: successor.objectId!,
      registration: successor.registration!,
      templateId: successor.templateId!,
      signedPdfKey: childKey,
    }),
    true,
  );
  const checkPublicLink = (wrongDigest: boolean) => checkAgainstDual({
    record: { ...record, dual_origin: DUAL_SANDBOX_ORIGIN },
    fileSha256: record.final_sha256,
    getJson: async (href: string) => {
      const url = new URL(href);
      const reply = await h.standIn.fetch(
        new URL(url.pathname + url.search, h.standIn.bases.sandbox).href,
      );
      const json = await reply.json();
      if (wrongDigest && url.pathname === "/public/objects/" + agreement.objectId)
        json.state_hash = "a".repeat(64);
      return { status: reply.status, json };
    },
  });
  assert.partialDeepStrictEqual(
    (await checkPublicLink(false)).checks.find((c) => c.id === "predecessor"),
    { status: "pass", isOriginal: true },
  );
  const wrong = await checkPublicLink(true);
  assert.equal(wrong.outcome, "fail");
  assert.equal(
    wrong.checks.find((c) => c.id === "predecessor")?.status,
    "fail",
  );
  assert.deepEqual((await storageService.getObject(key)).body, original.body);
  assert.equal(
    (await readContractView(database, presence.workspace.id, id)).versions[0]
      ?.id,
    envelopeId,
  );
});

test("workspace quote versions show the signed copies and private totals for the same linked agreements", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "quote-versions");
  const { presence } = owner;
  const workspaceId = presence.workspace.id;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const title = "Fictional quote QS-7738";
  const originalPdf = await samplePdf("Quote QS-7738\nQuote total: A$1,250");
  const { envelopeId: originalId, agreement: original } = await signedAgreement(
    h,
    presence,
    title,
    false,
    originalPdf,
  );
  const contract = (id: string) =>
    readContractView(database, workspaceId, id, true, context.storage);
  const agreement = (id: string) =>
    tenantAgreementView(
      database,
      workspaceId,
      id,
      context.now(),
      undefined,
      context,
    );
  const start = await contract(originalId);
  const effectiveAt = context.now() + 2 * 86_400_000;
  const afterEffective = effectiveAt + 86_400_000;
  const revised = {
    kind: "amendment",
    requestId: randomUUID(),
    confirm: true,
    effective: calendarDateOf(effectiveAt),
    ends: "",
    terms: "",
    replacementQuoteTotal: "A$1,850",
    guests: start.successorRecipients,
    finalSha256: start.agreement.finalSha256,
  };
  await assert.rejects(
    createContractSuccessor(context, presence, originalId, {
      ...revised, terms: "Subject to a separate approval.",
    }),
    code("invalid_request"),
  );
  await assert.rejects(
    createContractSuccessor(context, presence, originalId, {
      ...revised, replacementQuoteTotal: "A$1,850 plus tax",
    }),
    code("invalid_request"),
  );
  const { envelopeId: revisionId } = await createContractSuccessor(
    context,
    presence,
    originalId,
    revised,
  );
  assert.deepEqual(
    await createContractSuccessor(context, presence, originalId, revised),
    { envelopeId: revisionId },
  );
  await assert.rejects(
    createContractSuccessor(context, presence, originalId, {
      ...revised, replacementQuoteTotal: "A$1,950",
    }),
    code("mismatch"),
  );
  const predecessorReceipt = await tenantHolderReceiptDocument(database, workspaceId, originalId);
  assert.ok(predecessorReceipt);
  const originalRecord = JSON.parse(predecessorReceipt);
  assert.equal(originalRecord.agreement_type, "agreement");
  const readVersion = (now: number) => readHolderVersionStatus(database, {
    objectId: originalRecord.object_id,
    receiptSha256: sha256Hex(canonicalJson(originalRecord)),
  }, {
    now,
    storage: context.storage,
    network: "sandbox",
    getPublicJson: async (url) => {
      if (url.pathname.endsWith("/attributes")) return { status: 200, json: { attributes: [] } };
      const response = await context.transport.fetch!(url);
      const json = await response.json();
      for (const action of json?.action_logs ?? []) {
        action.when_modified ??= action.when_created;
      }
      return { status: response.status, json };
    },
  });
  assert.deepEqual(await readVersion(afterEffective), { status: "no_later_version_found" });
  await createTenantDraft(context, presence, {
    filename: "unlinked.pdf",
    guests: start.successorRecipients!,
    pdf: originalPdf,
    recordVersion: 2,
    title,
  });
  const pending = (await agreement(revisionId)).quoteHistory!;
  assert.deepEqual(
    pending.versions.map((v) => [v.id, v.label, v.total]),
    [
      [originalId, "Original", "A$1,250"],
      [revisionId, "Revision 2", "A$1,850"],
    ],
  );
  assert.equal(pending.versions[1].status, "draft");
  assert.equal(pending.versions[1].signedPdfPath, null);
  assert.equal(pending.versions[1].verifyPath, null);
  const stranger = await signUp(h, "another-quote-workspace");
  assert.equal(
    await readWorkspaceQuoteHistory(
      database,
      stranger.presence.workspace.id,
      originalId,
      title,
      context.storage,
    ),
    null,
  );
  await assert.rejects(
    readContractView(database, stranger.presence.workspace.id, originalId),
    code("not_found"),
  );

  await recordAgreement(context, presence, revisionId);
  await sendAgreement(context, presence, revisionId, {
    confirm: true,
    expiresInDays: 7,
  });
  const sent = (await agreement(revisionId)).quoteHistory!.versions[1];
  assert.equal(sent.status, "sent");
  assert.ok(sent.businessRef);
  assert.equal(sent.verifyPath, null);
  assert.equal(sent.signedPdfPath, null);
  assert.equal(await tenantRecordDocument(database, sent.businessRef), null);
  await assert.rejects(
    getWorkspaceEnvelopeDownload(workspaceId, revisionId, "signed", {
      database,
    }),
    (error) => error instanceof DownloadAccessError && error.statusCode === 409,
  );
  const fields = await database.query<{ id: string }>(
    "SELECT id FROM fields WHERE envelope_id=$1",
    [revisionId],
  );
  const signer = (await listTenantParties(database, revisionId))[0]!;
  await sign(revisionId, {
    ...signer,
    fields: fields.rows.map((field) => field.id),
  });
  for (let n = 0; n < 2; n++) await advanceTenantAgreement(context, revisionId);

  const receipt = await tenantHolderReceiptDocument(database, workspaceId, revisionId);
  assert.ok(receipt);
  const amendment = JSON.parse(receipt);
  assert.equal(amendment.agreement_type, "service_quote_amendment");
  for (const { snapshot } of amendment.stages) assert.equal(snapshot.agreement_type, amendment.agreement_type);
  assert.equal(await tenantRecordDocument(database, amendment.business_ref), null);
  const proof = await proveContract(context, workspaceId, revisionId);
  assert.equal(proof.agreement.outcome, "pass", JSON.stringify(proof.agreement.checks));
  const [publicObject, publicTemplate] = await Promise.all([
    h.standIn.fetch(new URL(`/public/objects/${amendment.object_id}`, h.standIn.bases.sandbox).href).then((response) => response.json()),
    h.standIn.fetch(new URL(`/public/templates/${amendment.template_id}`, h.standIn.bases.sandbox).href).then((response) => response.json()),
  ]);
  assert.deepEqual(Object.keys(publicObject.custom), ["fingerprint"]);
  assert.deepEqual(publicObject.metadata, { name: "Receipt" });
  assert.match(publicTemplate.name, /^receipt-[0-9a-f]{32}$/);
  assert.deepEqual(publicTemplate.object, { custom: { fingerprint: "" }, metadata: { name: "Receipt" } });

  assert.deepEqual(await readVersion(context.now()), { status: "linked_amendment" });
  assert.deepEqual(await readVersion(afterEffective), { status: "quote_total_superseded" });
  const finished = (await contract(revisionId)).quoteHistory!;
  assert.deepEqual(finished, (await contract(originalId)).quoteHistory);
  assert.deepEqual(finished, (await agreement(revisionId)).quoteHistory);
  assert.equal(finished.latestSignedId, revisionId);
  assert.equal(finished.branched, false);
  assert.deepEqual(
    finished.versions.map((v) => [
      v.id,
      v.status,
      v.businessRef,
      v.predecessorId,
      v.signedPdfPath,
      v.verifyPath,
    ]),
    [
      [
        originalId,
        "completed",
        original.businessRef,
        null,
        `/api/workspace/agreements/${originalId}/download?file=signed`,
        "/verify/tenant",
      ],
      [
        revisionId,
        "completed",
        sent.businessRef,
        originalId,
        `/api/workspace/agreements/${revisionId}/download?file=signed`,
        "/verify/tenant",
      ],
    ],
  );
  for (const version of finished.versions) {
    const download = await getWorkspaceEnvelopeDownload(
      workspaceId,
      version.id,
      "signed",
      { database },
    );
    const sealed = await storageService.getObject(download.key);
    const holder = await tenantHolderReceiptDocument(database, workspaceId, version.id);
    assert.ok(holder);
    assert.equal(JSON.parse(holder).final_sha256, sha256Hex(sealed.body));
    const publicRecord = await tenantRecordDocument(
      database,
      version.businessRef!,
    );
    assert.equal(publicRecord, null);
    await assert.rejects(
      getWorkspaceEnvelopeDownload(
        stranger.presence.workspace.id,
        version.id,
        "signed",
        { database },
      ),
      (error) =>
        error instanceof DownloadAccessError && error.statusCode === 404,
    );
  }

  // A second child of the original is a sibling, never an inferred revision 3.
  const { envelopeId: siblingId } = await createContractSuccessor(
    context,
    presence,
    originalId,
    {
      ...revised,
      requestId: randomUUID(),
      terms: "Revised quote total: A$1,900",
      replacementQuoteTotal: undefined,
    },
  );
  const branched = (await agreement(revisionId)).quoteHistory!;
  assert.equal(branched.branched, true);
  assert.equal(branched.latestSignedId, null);
  assert.equal(branched.versions.length, 3);
  assert.equal(
    branched.versions.find((v) => v.id === siblingId)?.label,
    "Revision 2",
  );
  assert.equal(
    branched.versions.find((v) => v.id === siblingId)?.total,
    "A$1,900",
  );
});

test("a public quote with an effective private amendment gives the same anonymous result as a quote without a successor", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "mixed-public-private-quote");
  const { presence } = owner;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const { envelopeId: originalId } = await createTenantDraft(context, presence, {
    filename: "quote.pdf",
    guests: [
      { name: "Fictional buyer", email: "buyer+mixed@example.test" },
      { name: "Fictional manager", email: "manager+mixed@example.test" },
    ],
    pdf: await samplePdf("Fictional quote QS-4811\nQuote total: A$1,200"),
    title: "Fictional quote QS-4811",
    recordVersion: 1,
  });
  async function finish(envelopeId: string) {
    await recordAgreement(context, presence, envelopeId);
    await sendAgreement(context, presence, envelopeId, {
      confirm: true,
      expiresInDays: 7,
    });
    for (const guest of await listTenantParties(database, envelopeId)) {
      const fields = await database.query<{ id: string }>(
        "SELECT id FROM fields WHERE envelope_id=$1 AND signer_id=$2",
        [envelopeId, guest.id],
      );
      await sign(envelopeId, { ...guest, fields: fields.rows.map((f) => f.id) });
      for (let n = 0; n < 2; n++) await advanceTenantAgreement(context, envelopeId);
    }
    const agreement = await readTenantAgreement(database, envelopeId);
    assert.ok(agreement?.completionReleasedAt, agreement?.releaseProblem ?? "completion held");
    return agreement;
  }
  const original = await finish(originalId);
  assert.ok(await tenantRecordDocument(database, original.businessRef));
  let ledgerReads = 0;
  const publicResult = () => readHolderVersionStatus(
    database,
    { businessRef: original.businessRef },
    {
      network: "sandbox",
      now: context.now() + 86_400_000,
      getPublicJson: async () => {
        ledgerReads++;
        throw new Error("A hidden successor must not cause a public network lookup");
      },
    },
  );
  const baseline = await publicResult();
  assert.deepEqual(baseline, { status: "version_status_unavailable" });

  const view = await readContractView(database, presence.workspace.id, originalId, true);
  const { envelopeId: amendmentId } = await createContractSuccessor(context, presence, originalId, {
    kind: "amendment",
    requestId: randomUUID(),
    confirm: true,
    effective: calendarDateOf(context.now()),
    ends: "",
    terms: "",
    replacementQuoteTotal: "A$1,450",
    guests: view.successorRecipients,
    finalSha256: view.agreement.finalSha256,
  });
  const amendment = await finish(amendmentId);
  const holder = await tenantHolderReceiptDocument(database, presence.workspace.id, amendmentId);
  assert.ok(holder);
  const receipt = JSON.parse(holder);
  assert.equal(receipt.record_schema, "signudoc-private-agreement-receipt-v1");
  assert.match(receipt.stages.at(-1).snapshot.predecessor, new RegExp(original.businessRef));
  assert.equal(await tenantRecordDocument(database, amendment.businessRef), null);
  const proof = await proveContract(context, presence.workspace.id, amendmentId);
  assert.equal(proof.agreement.outcome, "pass", JSON.stringify(proof.agreement.checks));

  assert.deepEqual(await publicResult(), baseline);
  assert.equal(ledgerReads, 0);
});

test("dispatch and issued invoices require the current signed quote on every request", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "job-gate");
  const { presence } = owner;
  const workspaceId = presence.workspace.id;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const quote = await samplePdf(
    "Service quote QS-9766\nScope of work: Replace and test four light fittings.\nTotal A$1,250",
  );
  const original = await signedAgreement(
    h,
    presence,
    "Quote QS-9766",
    false,
    quote,
  );
  const originalId = original.envelopeId;
  const readJob = (id: string) =>
    readWorkspaceJob(context, workspaceId, id, true);
  const originalJob = await readJob(originalId);
  assert.equal(originalJob.evidence.status, "current_approved");
  assert.ok(originalJob.evidence.receipt.holderReceiptPath);
  assert.equal(originalJob.evidence.total, "A$1,250");
  assert.match(
    originalJob.evidence.scope[0].pages[0].text,
    /Replace and test four light fittings/,
  );

  const originalInputs = {
    confirm: true,
    approvalFingerprint: originalJob.evidence.approvalFingerprint,
  };
  const visit = {
    date: calendarDateOf(context.now() + 86_400_000),
    site: "14 Example Road",
    assignee: "Test crew",
  };
  const operate = (action: string) =>
    updateWorkspaceJob(context, presence, originalId, {
      ...originalInputs,
      action,
    });
  const exportInvoice = (id: string, source = context) =>
    withCurrentJobApproval(
      source,
      presence,
      id,
      async ({ tx, evidence, current }) =>
        readCurrentInternalInvoice(tx, evidence, current),
    );
  const amounts = async () =>
    (
      await database.query(
        `SELECT i.id, i.amount_minor::text, i.currency, i.payment_due, i.network, i.superseded_at
     FROM workspace_job_invoices i JOIN workspace_job_bookings b ON b.sequence=i.booking_sequence
     WHERE b.workspace_id=$1 ORDER BY b.sequence`,
        [workspaceId],
      )
    ).rows;
  const effects = { sends: outbox.length, executes: h.executes() };
  await assert.rejects(operate("dispatch"), code("conflict"));
  await assert.rejects(operate("raise_invoice"), code("conflict"));

  await assert.rejects(
    updateWorkspaceJob(context, presence, originalId, {
      ...originalInputs,
      action: "book",
      ...visit,
      total: "A$1",
    }),
    code("invalid_request"),
  );
  assert.equal((await readJob(originalId)).booking, null);
  const booking = await updateWorkspaceJob(context, presence, originalId, {
    ...originalInputs,
    action: "book",
    ...visit,
  });
  assert.equal(booking.invoiceId, null);
  await assert.rejects(exportInvoice(originalId), code("not_ready"));

  const injectedFailure = afterStatement(
    database,
    (sql) => sql.includes("INSERT INTO workspace_job_invoices"),
    async () => {
      throw new Error("Test rollback after invoice insert");
    },
  );
  await assert.rejects(
    updateWorkspaceJob(
      { ...context, database: injectedFailure },
      presence,
      originalId,
      {
        ...originalInputs,
        action: "raise_invoice",
      },
    ),
    /Test rollback after invoice insert/,
  );
  assert.deepEqual(await amounts(), []);

  const parallel = await Promise.allSettled([
    operate("raise_invoice"),
    operate("raise_invoice"),
  ]);
  const raisedOnce = parallel.find((result) => result.status === "fulfilled");
  assert.equal(raisedOnce?.status, "fulfilled");
  assert.ok(raisedOnce.value.invoiceId);
  const raisedAgain = await operate("raise_invoice");
  assert.equal(raisedAgain.invoiceId, raisedOnce.value.invoiceId);
  assert.equal(raisedAgain.invoiceRaisedAt, raisedOnce.value.invoiceRaisedAt);
  assert.equal(raisedAgain.invoiceTest, true);
  assert.deepEqual(await amounts(), [
    {
      id: raisedAgain.invoiceId,
      amount_minor: "125000",
      currency: "AUD",
      payment_due: false,
      network: "sandbox",
      superseded_at: null,
    },
  ]);
  const dispatched = await operate("dispatch");
  assert.ok(dispatched.dispatchedAt);
  assert.equal(
    (await operate("dispatch")).dispatchedAt,
    dispatched.dispatchedAt,
  );
  const invoice = await exportInvoice(originalId);
  assert.match(
    renderInternalInvoiceCsv(invoice),
    /SANDBOX_TEST_NO_PAYMENT_DUE.*1250\.00/,
  );
  assert.match(
    (await readQuoteSourcePages(
      await renderInternalInvoicePdf(invoice),
      null,
    ))![0].text,
    /No payment due/,
  );
  assert.deepEqual({ sends: outbox.length, executes: h.executes() }, effects);

  // An on-network read failure also holds a previously recorded operation.
  const unavailable = {
    ...context,
    transport: {
      ...context.transport,
      fetch: ((input, init) =>
        new URL(String(input)).pathname.startsWith("/public/")
          ? Promise.resolve(new Response(null, { status: 503 }))
          : context.transport.fetch!(input, init)) as typeof fetch,
    },
  };
  await assert.rejects(
    updateWorkspaceJob(unavailable, presence, originalId, {
      ...originalInputs,
      action: "dispatch",
    }),
    code("not_ready"),
  );
  await assert.rejects(
    updateWorkspaceJob(unavailable, presence, originalId, {
      ...originalInputs,
      action: "raise_invoice",
    }),
    code("not_ready"),
  );
  await assert.rejects(
    exportInvoice(originalId, unavailable),
    code("not_ready"),
  );

  const originalView = await readContractView(
    database,
    workspaceId,
    originalId,
    true,
    context.storage,
  );
  const { envelopeId: amendedId } = await createContractSuccessor(
    context,
    presence,
    originalId,
    {
      kind: "amendment",
      requestId: randomUUID(),
      confirm: true,
      effective: calendarDateOf(context.now()),
      ends: "",
      terms: "",
      replacementQuoteTotal: "A$1,850",
      guests: originalView.successorRecipients,
      finalSha256: originalView.agreement.finalSha256,
    },
  );
  const finish = async (id: string) => {
    const [party] = await listTenantParties(database, id);
    await recordAgreement(context, presence, id);
    await sendAgreement(context, presence, id, {
      confirm: true,
      expiresInDays: 7,
    });
    const fields = await database.query<{ id: string }>(
      "SELECT id FROM fields WHERE envelope_id=$1",
      [id],
    );
    await sign(id, { ...party, fields: fields.rows.map(({ id }) => id) });
    for (let round = 0; round < 2; round += 1)
      await advanceTenantAgreement(context, id);
  };
  const waiting = await readJob(originalId);
  assert.equal(waiting.evidence.status, "pending");
  assert.equal(waiting.evidence.reviewEnvelopeId, amendedId);
  assert.equal(
    (await listWorkspaceJobs(database, workspaceId)).jobs[0]
      .needsApprovalReview,
    true,
  );
  await assert.rejects(operate("dispatch"), code("not_ready"));
  await assert.rejects(operate("raise_invoice"), code("not_ready"));
  await assert.rejects(exportInvoice(originalId), code("not_ready"));
  assert.equal((await amounts()).length, 1);

  await finish(amendedId);
  const revisionJob = await readJob(amendedId);
  assert.equal(revisionJob.evidence.status, "current_approved");
  assert.equal(revisionJob.evidence.total, "A$1,850");
  assert.ok(revisionJob.evidence.receipt.holderReceiptPath);
  assert.equal(revisionJob.evidence.scope.length, 2);
  const amendedInputs = {
    confirm: true,
    approvalFingerprint: revisionJob.evidence.approvalFingerprint,
  };
  assert.equal((await readJob(originalId)).evidence.status, "superseded");
  for (const action of ["dispatch", "raise_invoice"]) {
    await assert.rejects(operate(action), code("not_ready"));
    await assert.rejects(
      updateWorkspaceJob(context, presence, originalId, {
        ...amendedInputs,
        action,
      }),
      code("not_ready"),
    );
    await assert.rejects(
      updateWorkspaceJob(context, presence, amendedId, {
        ...originalInputs,
        action,
      }),
      code("mismatch"),
    );
  }
  await assert.rejects(exportInvoice(originalId), code("not_ready"));
  await assert.rejects(
    updateWorkspaceJob(context, presence, amendedId, {
      action: "raise_invoice",
      ...amendedInputs,
    }),
    code("conflict"),
  );
  await updateWorkspaceJob(context, presence, amendedId, {
    action: "book",
    ...amendedInputs,
    ...visit,
  });
  const revisedInvoice = await updateWorkspaceJob(
    context,
    presence,
    amendedId,
    {
      action: "raise_invoice",
      ...amendedInputs,
    },
  );
  assert.notEqual(revisedInvoice.invoiceId, raisedAgain.invoiceId);
  const issued = await amounts();
  assert.deepEqual(
    issued.map(({ amount_minor, superseded_at }) => [
      amount_minor,
      superseded_at !== null,
    ]),
    [
      ["125000", true],
      ["185000", false],
    ],
  );
  assert.match(
    renderInternalInvoiceCsv(await exportInvoice(amendedId)),
    /SANDBOX_TEST_NO_PAYMENT_DUE.*1850\.00[\s\S]*Replace and test four light fittings/,
  );

  const revisionView = await readContractView(
    database,
    workspaceId,
    amendedId,
    true,
    context.storage,
  );
  const { envelopeId: genericId } = await createContractSuccessor(
    context,
    presence,
    amendedId,
    {
      kind: "amendment",
      requestId: randomUUID(),
      confirm: true,
      effective: calendarDateOf(context.now()),
      ends: "",
      terms: "Revised total: A$2,000. The scope also changes.",
      guests: revisionView.successorRecipients,
      finalSha256: revisionView.agreement.finalSha256,
    },
  );
  await finish(genericId);
  const generic = await readJob(genericId);
  assert.equal(generic.evidence.status, "unavailable");
  await assert.rejects(exportInvoice(amendedId), code("not_ready"));
  assert.deepEqual(await amounts(), issued);
});

// These cases exercise several independent conflicts in the same disposable
// workspace. Remove the synthetic records without inheriting a prior test's hold.
function resetSyntheticHandoffCandidate(
  workspaceId: string,
  envelopeId: string,
) {
  return withTransaction(async (tx) => {
    await tx.query("DELETE FROM envelopes WHERE id=$1 AND workspace_id=$2", [
      envelopeId,
      workspaceId,
    ]);
    await tx.query(
      "DELETE FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1",
      [workspaceId],
    );
  }, database);
}

test("quote handoffs hold divergent signed reissues and preserve a single linked approval across identical copies", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "job-version-collision");
  const { presence } = owner;
  const workspaceId = presence.workspace.id;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const reference = "QS-4716";
  const document = (buyer: string, total: string) =>
    samplePdf(
      [
        `Quote ${reference}`,
        "Supplier: Kestrel Electrical",
        `Bill to: ${buyer}`,
        "Scope: Test four light fittings.",
        `Quote total: ${total}`,
      ].join("\n"),
    );
  const unchanged = await document("Cedar Shop", "A$1200");
  const issue = (source: Uint8Array, title = `Quote ${reference}`) =>
    signedAgreement(h, presence, title, false, source);
  const { envelopeId: originalId } = await issue(unchanged);
  const { envelopeId: unrelatedId } = await issue(
    await samplePdf(
      "Quote QT-7416\nScope: Test another fixture.\nQuote total: A$400",
    ),
    "Quote QT-7416",
  );
  const read = async (id: string) =>
    (await readWorkspaceJob(context, workspaceId, id, true)).evidence;
  const initial = await read(originalId);
  assert.equal(initial.status, "current_approved");
  assert.equal((await read(unrelatedId)).status, "current_approved");
  const act = (
    id: string,
    action: "book" | "dispatch" | "raise_invoice",
    fingerprint = initial.approvalFingerprint,
  ) =>
    updateWorkspaceJob(context, presence, id, {
      confirm: true,
      action,
      approvalFingerprint: fingerprint,
      ...(action === "book"
        ? {
            date: calendarDateOf(context.now()),
            site: "4 Cedar Lane",
            assignee: "Test crew",
          }
        : {}),
    });
  await act(originalId, "book");

  const { envelopeId: changedId } = await issue(
    await document("Cedar Shop Pty Ltd", "A$1700"),
    "Service update",
  );
  const heldForChange = await read(originalId);
  assert.equal(heldForChange.status, "unavailable");
  assert.equal(heldForChange.reviewEnvelopeId, changedId);
  await assert.rejects(read(changedId), code("not_found"));
  await assert.rejects(act(changedId, "raise_invoice"), code("not_ready"));
  assert.equal((await read(unrelatedId)).status, "current_approved");
  await assert.rejects(act(originalId, "dispatch"), code("not_ready"));
  await assert.rejects(act(originalId, "raise_invoice"), code("not_ready"));
  await resetSyntheticHandoffCandidate(workspaceId, changedId);

  const { envelopeId: copyB } = await issue(
    unchanged,
    "Signed service paperwork",
  );
  const plainDuplicateHold = await read(originalId);
  assert.equal(plainDuplicateHold.status, "unavailable");
  assert.equal(plainDuplicateHold.reviewEnvelopeId, copyB);
  await assert.rejects(act(originalId, "dispatch"), code("not_ready"));
  await assert.rejects(act(copyB, "dispatch"), code("not_ready"));
  const { envelopeId: copyA } = await issue(
    unchanged,
    `Quote ${reference} signed copy`,
  );
  for (const id of [originalId, copyA]) {
    assert.equal((await read(id)).status, "unavailable");
  }

  const amend = async (parent: string, total: string) => {
    const current = await readContractView(
      database,
      workspaceId,
      parent,
      true,
      context.storage,
    );
    return (
      await createContractSuccessor(context, presence, parent, {
        kind: "amendment",
        requestId: randomUUID(),
        confirm: true,
        effective: calendarDateOf(context.now()),
        ends: "",
        terms: "",
        replacementQuoteTotal: total,
        guests: current.successorRecipients,
        finalSha256: current.agreement.finalSha256,
      })
    ).envelopeId;
  };
  const finish = async (id: string) => {
    const [party] = await listTenantParties(database, id);
    await recordAgreement(context, presence, id);
    await sendAgreement(context, presence, id, {
      confirm: true,
      expiresInDays: 7,
    });
    const rows = await database.query<{ id: string }>(
      "SELECT id FROM fields WHERE envelope_id=$1",
      [id],
    );
    await sign(id, { ...party, fields: rows.rows.map(({ id }) => id) });
    for (let round = 0; round < 2; round += 1)
      await advanceTenantAgreement(context, id);
  };
  const headId = await amend(originalId, "A$1,850");
  await finish(headId);
  const head = await read(headId);
  assert.equal(head.status, "current_approved");
  assert.equal(head.total, "A$1,850");
  assert.equal((await read(originalId)).status, "superseded");
  await assert.rejects(
    act(originalId, "dispatch", head.approvalFingerprint),
    code("not_ready"),
  );
  await assert.rejects(act(originalId, "raise_invoice"), code("not_ready"));
  for (const id of [copyA]) {
    const held = await read(id);
    assert.equal(held.status, "unavailable");
    assert.equal(held.reviewEnvelopeId, headId);
    await assert.rejects(act(id, "dispatch"), code("not_ready"));
    await assert.rejects(act(id, "raise_invoice"), code("not_ready"));
  }
  await assert.rejects(
    act(copyB, "raise_invoice", head.approvalFingerprint),
    code("not_ready"),
  );
  await act(headId, "book", head.approvalFingerprint);
  await act(headId, "dispatch", head.approvalFingerprint);
  const invoice = await act(headId, "raise_invoice", head.approvalFingerprint);
  assert.ok(invoice.invoiceId);
  assert.equal(
    (await act(headId, "raise_invoice", head.approvalFingerprint)).invoiceId,
    invoice.invoiceId,
  );

  const { envelopeId: hiddenRevision } = await issue(
    await document("Cedar Shop", "A$2500"),
    "Quote QT-7777",
  );
  const heldHead = await read(headId);
  assert.equal(heldHead.status, "unavailable");
  assert.equal(heldHead.reviewEnvelopeId, hiddenRevision);
  await assert.rejects(
    act(headId, "dispatch", head.approvalFingerprint),
    code("not_ready"),
  );
  await assert.rejects(
    act(headId, "raise_invoice", head.approvalFingerprint),
    code("not_ready"),
  );
  await resetSyntheticHandoffCandidate(workspaceId, hiddenRevision);

  const stranger = await signUp(h, "another-job-collision-workspace");
  await claimFaucet(h.workspace, stranger.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: stranger.organizationId,
  });
  const outsideSource = await document("Cedar Shop", "A$2900");
  const outside = await signedAgreement(
    h,
    stranger.presence,
    "Service update",
    false,
    outsideSource,
  );
  assert.equal((await read(headId)).status, "current_approved");
  await assert.rejects(read(outside.envelopeId), code("not_found"));
  assert.equal(
    (await act(headId, "raise_invoice", head.approvalFingerprint)).invoiceId,
    invoice.invoiceId,
  );

  const declined = await amend(copyA, "A$1,680");
  await database.query("UPDATE signers SET signed_at=12 WHERE envelope_id=$1", [
    declined,
  ]);
  await database.query("UPDATE envelopes SET status='declined' WHERE id=$1", [
    declined,
  ]);
  const previouslySigned = await read(copyA);
  assert.equal(previouslySigned.status, "unavailable");
  assert.equal(previouslySigned.reviewEnvelopeId, declined);
  await database.query(
    "DELETE FROM dual_contract_successors WHERE workspace_id=$1 AND envelope_id=$2",
    [workspaceId, declined],
  );
  await resetSyntheticHandoffCandidate(workspaceId, declined);

  const competingHead = await amend(copyA, "A$1,700");
  assert.equal((await read(headId)).status, "unavailable");
  await finish(competingHead);
  for (const id of [headId, competingHead, copyA])
    assert.equal((await read(id)).status, "unavailable");
  await assert.rejects(
    act(headId, "raise_invoice", head.approvalFingerprint),
    code("not_ready"),
  );

  // Old installations could leave a released child in a terminal status.
  // Emulate that persisted shape in this disposable fixture only.
  const legacy = await database.connect();
  try {
    await legacy.query("BEGIN");
    await legacy.query(
      "ALTER TABLE envelopes DISABLE TRIGGER dual_tenant_withdrawal_void_guard",
    );
    await legacy.query("UPDATE envelopes SET status='voided' WHERE id=$1", [
      competingHead,
    ]);
    await legacy.query(
      "ALTER TABLE envelopes ENABLE TRIGGER dual_tenant_withdrawal_void_guard",
    );
    await legacy.query("COMMIT");
  } finally {
    await legacy.query("ROLLBACK");
    legacy.release();
  }
  const closed = await read(copyA);
  assert.equal(closed.status, "unavailable");
  assert.equal(closed.reviewEnvelopeId, competingHead);
  assert.match(closed.reason, /signed version is closed/);
  assert.equal((await read(headId)).status, "unavailable");
  const retained = await database.query(
    "SELECT i.id FROM workspace_job_invoices i JOIN workspace_job_bookings b ON b.sequence=i.booking_sequence WHERE b.workspace_id=$1",
    [workspaceId],
  );
  assert.deepEqual(retained.rows, [{ id: invoice.invoiceId }]);
});

test("quote handoff serializes an ordinary root completing and holds an unresolved archive", async (t) => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "job-quote-serialization");
  const { presence } = owner;
  const workspaceId = presence.workspace.id;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const pdf = await samplePdf(
    "Quote QS-8492\nScope: Repair fixture.\nTotal A$600",
  );
  const { envelopeId: originalId } = await signedAgreement(
    h,
    presence,
    "Quote QS-8492",
    false,
    pdf,
  );
  const { envelopeId: freshId } = await createTenantDraft(context, presence, {
    filename: "other.pdf",
    title: "Service update",
    guests: [{ name: "Another guest", email: "another-guest@example.test" }],
    pdf,
  });
  const read = async () =>
    (await readWorkspaceJob(context, workspaceId, originalId, true)).evidence;
  assert.equal((await read()).status, "current_approved");

  let ready!: () => void;
  let finish!: () => void;
  const decisionLocked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const releaseDecision = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const repeatableDefault = afterStatement(
    database,
    (sql) => sql === "BEGIN",
    async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    },
  );
  const lockedDecision = withCurrentJobApproval(
    { ...context, database: repeatableDefault },
    presence,
    originalId,
    async ({ tx }) => {
      const result = await tx.query<{ transaction_isolation: string }>(
        "SHOW transaction_isolation",
      );
      ready();
      await releaseDecision;
      assert.equal(result.rows[0].transaction_isolation, "read committed");
    },
  );
  await Promise.race([decisionLocked, lockedDecision]);
  const competing = await database.connect();
  try {
    await competing.query("BEGIN");
    await competing.query("SET LOCAL lock_timeout = '120ms'");
    await assert.rejects(
      competing.query("UPDATE signers SET signed_at=12 WHERE envelope_id=$1", [
        freshId,
      ]),
      { code: "55P03" },
    );
    await competing.query("ROLLBACK");
    await competing.query("BEGIN");
    await competing.query("SET LOCAL lock_timeout = '120ms'");
    await assert.rejects(
      competing.query("UPDATE envelopes SET status='completed' WHERE id=$1", [
        freshId,
      ]),
      { code: "55P03" },
    );
    await competing.query("ROLLBACK");
  } finally {
    finish();
    competing.release();
    await lockedDecision;
  }
  assert.equal((await read()).status, "current_approved");
  await database.query("UPDATE signers SET signed_at=12 WHERE envelope_id=$1", [
    freshId,
  ]);
  assert.equal((await read()).status, "unavailable");
  await resetSyntheticHandoffCandidate(workspaceId, freshId);

  // An archive without a verified quote identity is opaque. A future archive
  // captures its reference digest from the exact source while retaining it.
  const archiveId = randomUUID();
  const archive = (
    id: string,
    ref: string,
    identity = { recorded: false, quoteReference: null as string | null },
  ) =>
    database.query(
      `INSERT INTO dual_tenant_archived_records (
        envelope_id, workspace_id, organization_id, business_ref, registration,
        registration_sha256, completion_released_at, archived_at, retention_policy_object_id,
        retention_policy_action_id, retention_policy_revision, retention_policy_checked_at,
        job_quote_identity_recorded, job_quote_reference_sha256)
       VALUES ($1,$2,$3,$4,'{}',repeat('a',64),1,2,repeat('b',24),'fixture-archive',1,2,
         $5, workspace_job_quote_reference_hash($2, $6))`,
      [
        id,
        workspaceId,
        owner.organizationId,
        ref,
        identity.recorded,
        identity.quoteReference,
      ],
    );
  const otherSource = await samplePdf(
    "Quote QT-1025\nScope: Another repair.\nTotal A$400",
  );
  const otherArchived = await createTenantDraft(context, presence, {
    filename: "different-quote.pdf",
    title: "Quote QT-1025",
    guests: [{ name: "Another guest", email: "another-pdf@example.test" }],
    pdf: otherSource,
  });
  t.after(async () => {
    await database.query(
      "DELETE FROM dual_tenant_archived_records WHERE workspace_id=$1",
      [workspaceId],
    );
  });
  const unrelated = archivedQuoteIdentity(
    "Quote QT-1025",
    await readQuoteSourcePages(otherSource, null),
  );
  const customSource = await samplePdf(
    "EAST-WORK-12\nScope: Fit an outdoor light.\nTotal A$510",
  );
  const { envelopeId: customId } = await signedAgreement(
    h,
    presence,
    "Quote EAST-WORK-12 · Fictional customer",
    false,
    customSource,
  );
  const readCustom = async () =>
    (await readWorkspaceJob(context, workspaceId, customId, true)).evidence;
  assert.equal((await readCustom()).status, "current_approved");

  await archive(otherArchived.envelopeId, "SDT-BBBBBBBBBBBB", unrelated);
  assert.equal((await read()).status, "current_approved");
  assert.equal((await readCustom()).status, "unavailable");

  const missingSource = archivedQuoteIdentity("Quote QT-1025", null);
  await archive(archiveId, "SDT-AAAAAAAAAAAA", missingSource);
  assert.equal((await read()).status, "unavailable");
});

test("quote handoff checks later candidate pages and refuses truncated coverage", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "job-signed-scan-bound");
  const { presence } = owner;
  const { id: workspaceId } = presence.workspace;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const original = await samplePdf(
    "Quote QS-7148\nScope: Replace two lights.\nTotal A$650",
  );
  const { envelopeId } = await signedAgreement(
    h,
    presence,
    "Quote QS-7148",
    false,
    original,
  );
  const unrelated = await samplePdf(
    "Quote QS-71480\nScope: Replace three lights.\nTotal A$950",
  );
  const divergent = await samplePdf(
    "Quote QS-7148\nScope: Replace four lights.\nTotal A$1250",
  );

  // Ordinary legacy completed roots can lack a Dual registration. Their own
  // exact retained source still decides whether the selected quote is in doubt.
  const fixture = async (ordinal: number, source: Uint8Array) => {
    const id = `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;
    const key = buildEnvelopeOriginalPdfKey({
      envelopeId: id,
      userId: workspaceOwnerRef(workspaceId),
    });
    await storageService.putObject({
      body: source,
      contentType: "application/pdf",
      key,
    });
    await database.query(
      `INSERT INTO envelopes (id, workspace_id, title, status, source_pdf_key, source_pdf_filename,
         source_pdf_size_bytes, page_count, source_pdf_hash, completed_at)
       VALUES ($1,$2,'Service update','completed',$3,'signed-work-source.pdf',$4,1,$5,1)`,
      [id, workspaceId, key, source.byteLength, sha256Hex(source)],
    );
    return id;
  };
  for (let ordinal = 1; ordinal <= 17; ordinal += 1)
    await fixture(ordinal, unrelated);
  const disclosable = () =>
    readWorkspaceJob(context, workspaceId, envelopeId, true);
  assert.equal((await disclosable()).evidence.status, "current_approved");
  const late = await fixture(18, divergent);
  const result = (await disclosable()).evidence;
  assert.equal(result.status, "unavailable");
  assert.equal(result.reviewEnvelopeId, late);
  await resetSyntheticHandoffCandidate(workspaceId, late);
  for (let ordinal = 18; ordinal <= 48; ordinal += 1)
    await fixture(ordinal, unrelated);
  assert.equal((await disclosable()).evidence.status, "current_approved");
  await fixture(49, unrelated);
  assert.equal((await disclosable()).evidence.status, "unavailable");
});

test("classic signer erasure removes signed workspace data and preserves an opaque quote hold", async () => {
  const h = harness({ canonicalReceipt: true });
  const owner = await signUp(h, "job-erasure-record");
  const { presence } = owner;
  const { id: workspaceId } = presence.workspace;
  const context = h.tenant();
  await claimFaucet(h.workspace, owner.token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: owner.organizationId,
  });
  const original = await signedAgreement(
    h,
    presence,
    "Quote QS-8325",
    false,
    await samplePdf("Quote QS-8325\nScope: Repair a fitting.\nTotal A$900"),
  );
  const read = async () =>
    (await readWorkspaceJob(context, workspaceId, original.envelopeId, true))
      .evidence;
  const approval = await read();
  assert.equal(approval.status, "current_approved");
  const operate = (action: "book" | "dispatch" | "raise_invoice") =>
    updateWorkspaceJob(context, presence, original.envelopeId, {
      confirm: true,
      approvalFingerprint: approval.approvalFingerprint,
      action,
      ...(action === "book"
        ? {
            date: calendarDateOf(context.now()),
            site: "Test site",
            assignee: "Test crew",
          }
        : {}),
    });
  await operate("book");
  const reissue = await signedAgreement(
    h,
    presence,
    "Service update",
    false,
    await samplePdf(
      "Reference QS-8325\nScope: Repair three fittings.\nTotal A$1500",
    ),
  );
  const live = await read();
  assert.equal(live.status, "unavailable");
  assert.equal(live.reviewEnvelopeId, reissue.envelopeId);
  const candidate = (
    await database.query<{
      email: string;
      sourceKey: string;
      signedKey: string;
    }>(
      `SELECT s.email, e.source_pdf_key AS "sourceKey", e.signed_pdf_key AS "signedKey"
     FROM envelopes e JOIN signers s ON s.envelope_id=e.id WHERE e.id=$1`,
      [reissue.envelopeId],
    )
  ).rows[0];
  assert.equal(
    (await storageService.headObject(candidate.sourceKey)).exists,
    true,
  );
  const result = await eraseSignerData(
    candidate.email,
    candidate.email,
    database,
  );
  assert.equal(result.deletedEnvelopes, 1);
  assert.equal(
    (await storageService.headObject(candidate.sourceKey)).exists,
    false,
  );
  assert.equal(
    (await storageService.headObject(candidate.signedKey)).exists,
    false,
  );
  assert.equal(await readTenantAgreement(database, reissue.envelopeId), null);
  assert.equal(
    (
      await database.query("SELECT 1 FROM signers WHERE email=$1", [
        candidate.email,
      ])
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await database.query(
        "SELECT 1 FROM dual_tenant_archived_records WHERE envelope_id=$1",
        [reissue.envelopeId],
      )
    ).rowCount,
    0,
  );

  const marker = await database.query(
    "SELECT * FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1",
    [workspaceId],
  );
  assert.deepEqual(marker.rows, [{ workspace_id: workspaceId }]);
  const erased = await read();
  assert.equal(erased.status, "unavailable");
  assert.match(erased.reason, /Signed workspace records were erased/);
  assert.equal(
    (await listWorkspaceJobs(database, workspaceId)).jobs[0]
      .needsApprovalReview,
    true,
  );
  await assert.rejects(operate("dispatch"), code("not_ready"));
  await assert.rejects(operate("raise_invoice"), code("not_ready"));
});

test("workspace erasure locks before inspecting legacy signer evidence and cascading it", async () => {
  const h = harness({ canonicalReceipt: true });
  const { presence } = await signUp(h, "job-legacy-erasure");
  const context = h.tenant();
  const { id: workspaceId } = presence.workspace;
  const pdf = await samplePdf("Service update");
  const draft = (email: string) =>
    createTenantDraft(context, presence, {
      title: "Service update",
      filename: "scope.pdf",
      pdf,
      guests: [{ name: "Test signer", email }],
    });
  const unsignedEmail = "unsigned-scope@example.test";
  const unsigned = await draft(unsignedEmail);
  await database.query("UPDATE envelopes SET status='declined' WHERE id=$1", [
    unsigned.envelopeId,
  ]);
  const marker = () =>
    database.query(
      "SELECT * FROM workspace_job_unclassified_signed_erasures WHERE workspace_id=$1",
      [workspaceId],
    );
  assert.equal(
    (await eraseSignerData(unsignedEmail, unsignedEmail, database))
      .deletedEnvelopes,
    1,
  );
  assert.equal((await marker()).rowCount, 0);

  const legacyEmail = "legacy-signed-scope@example.test";
  const partial = await draft(legacyEmail);
  // The legacy row has no Dual agreement or completion fields. Its signer
  // status must be seen before the cascade removes the only signing signal.
  await database.query("UPDATE envelopes SET status='declined' WHERE id=$1", [
    partial.envelopeId,
  ]);
  await database.query(
    "UPDATE signers SET status='signed' WHERE envelope_id=$1",
    [partial.envelopeId],
  );
  const held = await database.connect();
  const erasing = await database.connect();
  try {
    await held.query("BEGIN");
    await held.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      `workspace-job:${workspaceId}`,
    ]);
    await erasing.query("BEGIN");
    await erasing.query("SET LOCAL lock_timeout = '120ms'");
    await assert.rejects(
      erasing.query("DELETE FROM envelopes WHERE id=$1", [partial.envelopeId]),
      { code: "55P03" },
    );
    await erasing.query("ROLLBACK");
    assert.equal((await marker()).rowCount, 0);
  } finally {
    await erasing.query("ROLLBACK");
    await held.query("ROLLBACK");
    held.release();
    erasing.release();
  }
  assert.equal(
    (await eraseSignerData(legacyEmail, legacyEmail, database))
      .deletedEnvelopes,
    1,
  );
  assert.deepEqual((await marker()).rows, [{ workspace_id: workspaceId }]);
  assert.equal(
    (
      await database.query("SELECT 1 FROM signers WHERE email=$1", [
        legacyEmail,
      ])
    ).rowCount,
    0,
  );
});
