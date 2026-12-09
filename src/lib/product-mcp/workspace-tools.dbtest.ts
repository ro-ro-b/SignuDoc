import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PDFDocument } from "pdf-lib";
import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { readMainnetAgreementReview } from "../dual-tenant/mainnet-review.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { createStorageService } from "../services/storage.ts";
import { registerWorkspaceTools } from "./workspace-tools.ts";
import { archiveEvidenceChunk } from "./workspace-files.ts";
import {
  runWorkspaceCommand,
  type WorkspaceScope,
} from "./workspace-command.ts";

test("workspace MCP prepares, records and sends the same agreement once, and preserves workspace, grant, recipient and fee boundaries", async (t) => {
  const database = await openTestDatabase();
  const storageDir = await mkdtemp(join(tmpdir(), "signudoc-workspace-mcp-"));
  const webOrigin = "http://localhost:3100";
  const secret = "fictional-workspace-mcp-database-test-key-1126";
  const before = {
    APP_URL: process.env.APP_URL,
    DUAL_WORKSPACE_SECRET: process.env.DUAL_WORKSPACE_SECRET,
  };
  process.env.APP_URL = webOrigin;
  process.env.DUAL_WORKSPACE_SECRET = secret;
  const previousPool = globalThis.__signudocPgPool;
  globalThis.__signudocPgPool = database;
  const workspaceIds: string[] = [];
  t.after(async () => {
    try {
      for (const statement of [
        "DELETE FROM dual_bulk_native_writes WHERE batch_id IN (SELECT id FROM dual_bulk_batches WHERE workspace_id=ANY($1::text[]))",
        "DELETE FROM dual_bulk_rows WHERE batch_id IN (SELECT id FROM dual_bulk_batches WHERE workspace_id=ANY($1::text[]))",
        "DELETE FROM dual_bulk_batches WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM dual_intake_actions WHERE grant_id IN (SELECT id FROM dual_intake_forms WHERE workspace_id=ANY($1::text[]))",
        "DELETE FROM dual_intake_forms WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM dual_retention_native_writes WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM dual_retention_native WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM dual_tenant_agreement_templates WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM envelopes WHERE workspace_id=ANY($1::text[])",
        "DELETE FROM dual_workspaces WHERE id=ANY($1::text[])",
      ])
        await database.query(statement, [workspaceIds]);
    } finally {
      globalThis.__signudocPgPool = previousPool;
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await database.end();
      await rm(storageDir, { force: true, recursive: true });
    }
  });
  const dual = new DualStandIn();
  const { key, keyId } = deriveWorkspaceKey("dedicated:" + secret);
  const transport = {
    bases: dual.bases,
    fetch: dual.fetch,
    sleep: async () => undefined,
  };
  const workspace: WorkspaceContext = {
    config: {
      bases: dual.bases,
      key,
      keyId,
      fqdnSuffix: "signudoc.test",
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      secureCookies: false,
      standIn: true,
    },
    database,
    now: Date.now,
    sleep: transport.sleep,
    transport,
  };
  const mail: string[] = [];
  const storage = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });
  const context = tenantContextFrom(workspace.config, {
    database,
    workspace,
    storage: () => storage,
    transport,
    now: Date.now,
    sleep: transport.sleep,
    settleDelaysMs: [0, 0],
    email: () => ({
      send: async (message, options) => {
        await options?.beforeSubmit?.();
        mail.push(message.to);
        return {
          accepted: [message.to],
          rejected: [],
          messageId: "captured-" + mail.length,
        };
      },
      sendBatch: async () => [],
    }),
  });
  async function makeOwner(label: string) {
    const email = label + "-" + randomUUID().slice(0, 8) + "@example.test";
    const organizationName = "MCP " + label;
    const start = await startSignup(workspace, null, {
      consent: true,
      email,
      organizationName,
    });
    const token = start.session!.token;
    await confirmEmail(workspace, token, {
      code: dual.latestCode(email, "confirm"),
    });
    const org = await createOrganization(workspace, token, {
      confirm: true,
      organizationName,
    });
    assert.equal(org.view.step, "active");
    const presence = await senderPresence(context, token);
    workspaceIds.push(presence.workspace.id);
    await claimFaucet(workspace, token, {
      amount: FAUCET_GRANT_BASE_UNITS,
      confirm: true,
      organizationId: presence.workspace.organizationId,
    });
    return presence;
  }
  const jane = await makeOwner("Fern");
  const other = await makeOwner("Clara");
  let current = jane,
    mainnet = false;
  let scopes = new Set<WorkspaceScope>([
    "workspace:read",
    "agreements:prepare",
    "workspace:operate",
  ]);
  const server = new McpServer({ name: "workspace-test", version: "1" });
  registerWorkspaceTools(
    server,
    async (scope) => {
      if (!scopes.has(scope))
        throw new TenantError("forbidden", "Scope denied.", 403);
      return {
        context: mainnet
          ? {
              ...context,
              transport: {
                ...transport,
                bases: { ...dual.bases, network: "mainnet" },
              },
            }
          : context,
        presence: current,
      };
    },
    webOrigin,
  );
  const client = new Client({ name: "test-client", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), client.connect(right)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const invoke = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await invoke(name, args);
    assert(!result.isError, JSON.stringify(result.content));
    assert(result.structuredContent);
    return result.structuredContent as Record<string, unknown>;
  };
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert(
    names.includes("create_document_draft") &&
      names.includes("create_draft_from_template") &&
      names.includes("update_draft_recipient") &&
      names.includes("get_archive_recovery") &&
      names.includes("replay_verified_event"),
  );
  const pdf = await PDFDocument.create();
  pdf.addPage([500, 700]).drawText("Fictional MCP service agreement.");
  const bytes = Buffer.from(await pdf.save());
  const party = { name: "Robin Finch", email: "robin@example.test" };
  const source = {
    requestId: randomUUID(),
    title: "Service quote",
    filename: "quote.pdf",
    guests: [party],
    pdfBase64: bytes.toString("base64"),
  };
  const [created, simultaneous] = await Promise.all([
    call("create_agreement_draft", source),
    call("create_agreement_draft", source),
  ]);
  const original = await call("create_agreement_draft", source);
  assert.equal(original.replayed, true);
  assert.equal(
    [created, simultaneous].filter((r) => r.replayed === false).length,
    1,
  );
  assert.equal(
    (
      await invoke("create_agreement_draft", {
        ...source,
        title: "Changed intent",
      })
    ).isError,
    true,
  );
  const quoteSource = {
    requestId: randomUUID(),
    documentType: "quote" as const,
    reference: "MCP-QUOTE-1048",
    seller: "Fictional Fern Services",
    customer: "Robin Finch",
    items: [
      { description: "Fictional discovery session", amount: "1250.00" },
      { description: "Fictional travel allowance", amount: "80" },
    ],
    notes: "Fictional local draft only.",
    signer: party,
  };
  const [quoteCreated, quoteSimultaneous] = await Promise.all([
    call("create_document_draft", quoteSource),
    call("create_document_draft", quoteSource),
  ]);
  const quoteOriginal = await call("create_document_draft", quoteSource);
  assert.equal(quoteOriginal.replayed, true);
  assert.equal(
    [quoteCreated, quoteSimultaneous].filter((r) => r.replayed === false)
      .length,
    1,
  );
  const quoteAgreementId = String(quoteOriginal.agreementId);
  assert.equal(quoteOriginal.status, "draft");
  assert.equal(quoteOriginal.total, "A$1,330.00");
  assert.equal(
    quoteOriginal.reviewUrl,
    webOrigin + "/workspace/agreements/" + quoteAgreementId,
  );
  const quoteView = await call("get_workspace_agreement", {
    agreementId: quoteAgreementId,
  });
  assert.equal((quoteView.envelope as { status: string }).status, "draft");
  assert.equal(
    (
      await invoke("create_document_draft", {
        ...quoteSource,
        reference: "CHANGED-QUOTE",
      })
    ).isError,
    true,
  );
  const agreementId = String(original.agreementId);
  const originalFile = await call("read_agreement_document", {
    agreementId,
    file: "source",
  });
  assert.equal(
    originalFile.sha256,
    createHash("sha256").update(bytes).digest("hex"),
  );
  assert.equal(originalFile.base64, bytes.toString("base64"));
  const packet = await call("create_agreement_packet_draft", {
    requestId: randomUUID(),
    title: "Packet with terms and schedule",
    guests: [party],
    coverColor: "#226688",
    documents: ["Terms.pdf", "Schedule.pdf"].map((filename) => ({
      filename,
      pdfBase64: bytes.toString("base64"),
    })),
  });
  const packetView = await call("get_workspace_agreement", {
    agreementId: packet.agreementId,
  });
  const packetEnvelope = packetView.envelope as {
    pageCount: number;
    documentPackage: { documents: { filename: string; first_page: number }[] };
  };
  assert.equal(packet.documentCount, 2);
  assert.equal(packetEnvelope.pageCount, 3);
  assert.deepEqual(
    packetEnvelope.documentPackage.documents.map(({ filename, first_page }) => [
      filename,
      first_page,
    ]),
    [
      ["Terms.pdf", 2],
      ["Schedule.pdf", 3],
    ],
  );
  const packetFile = await call("read_agreement_document", {
    agreementId: packet.agreementId,
    file: "source",
    length: 128,
  });
  assert.equal(packetFile.sha256, packet.combinedSha256);
  assert.equal(packetFile.nextOffset, 128);
  assert.equal(
    (
      await invoke("read_verified_archive_file", {
        agreementId,
        file: "evidence",
      })
    ).isError,
    true,
  );

  // The capture seam models an independently verified, timestamped archive
  // evidence file. A continuation must return bytes from the original capture.
  const archiveTarget = {
    workspaceId: jane.workspace.id,
    envelopeId: agreementId,
    revision: 1,
    actionId: "b".repeat(24),
  };
  let captures = 0;
  const capture = async () => {
    captures++;
    return Buffer.from("0123456789");
  };
  const first = await archiveEvidenceChunk(
    database,
    archiveTarget,
    0,
    4,
    undefined,
    capture,
  );
  const second = await archiveEvidenceChunk(
    database,
    archiveTarget,
    4,
    6,
    first.sha256,
    capture,
  );
  assert.equal(captures, 1);
  assert.equal(
    Buffer.concat([
      Buffer.from(first.base64, "base64"),
      Buffer.from(second.base64, "base64"),
    ]).toString(),
    "0123456789",
  );
  assert.equal(second.nextOffset, null);
  await assert.rejects(
    archiveEvidenceChunk(
      database,
      archiveTarget,
      4,
      6,
      "0".repeat(64),
      capture,
    ),
    /expired or changed/,
  );
  await assert.rejects(
    archiveEvidenceChunk(database, archiveTarget, 4, 6, undefined, capture),
    /first evidence chunk/,
  );
  const template = await call("save_agreement_template", {
    agreementId,
    requestId: randomUUID(),
    name: "Standard quote",
    roleNames: ["Buyer"],
  });
  const next = await call("create_draft_from_template", {
    templateId: template.templateId,
    title: "Second quote",
    guests: [party],
    requestId: randomUUID(),
  });
  const target = String(next.agreementId);
  const sourceBeforeRecipientUpdate = await call("read_agreement_document", {
    agreementId: target,
    file: "source",
  });
  const beforeRecipientReview = await readMainnetAgreementReview(
    context,
    jane,
    target,
  );
  scopes.delete("agreements:prepare");
  assert.equal(
    (
      await invoke("update_draft_recipient", {
        agreementId: target,
        position: 1,
        email: "robin.updated@example.test",
        requestId: randomUUID(),
      })
    ).isError,
    true,
  );
  scopes.add("agreements:prepare");
  const recipientUpdate = await call("update_draft_recipient", {
    agreementId: target,
    position: 1,
    email: "robin.updated@example.test",
    requestId: randomUUID(),
  });
  assert.equal(recipientUpdate.agreementId, target);
  assert.equal(recipientUpdate.status, "draft");
  assert.deepEqual(recipientUpdate.recipient, {
    position: 1,
    email: "robin.updated@example.test",
  });
  const afterRecipientReview = await readMainnetAgreementReview(
    context,
    jane,
    target,
  );
  assert.notEqual(afterRecipientReview.digest, beforeRecipientReview.digest);
  assert.equal(
    (recipientUpdate.review as { digest: string }).digest,
    afterRecipientReview.digest,
  );
  const sourceAfterRecipientUpdate = await call("read_agreement_document", {
    agreementId: target,
    file: "source",
  });
  assert.equal(
    sourceAfterRecipientUpdate.sha256,
    sourceBeforeRecipientUpdate.sha256,
  );
  const layout = await call("get_draft_fields", { agreementId: target });
  const fields = layout.fields as Array<Record<string, unknown>>;
  assert.equal(fields.length, 1);
  assert.deepEqual(layout.signers, [
    {
      id: (layout.signers as Array<{ id: string }>)[0]!.id,
      order: 1,
      name: party.name,
      email: "robin.updated@example.test",
    },
  ]);
  const firstReview = await readMainnetAgreementReview(context, jane, target);
  await call("replace_draft_fields", {
    agreementId: target,
    fields: fields.map((field) => ({ ...field, y: 0.1 })),
    requestId: randomUUID(),
  });
  const updated = await call("get_draft_fields", { agreementId: target });
  assert.equal((updated.fields as Array<{ y: number }>)[0].y, 0.1);
  assert.deepEqual(mail, []);

  const stale = {
    agreementId: target,
    reviewDigest: firstReview.digest,
    confirm: true,
    requestId: randomUUID(),
  };
  const nativeState = () => [
    dual.richTemplates.size,
    dual.smartObjects.size,
    dual.actionLogs.length,
  ];
  const beforeStale = nativeState();
  const refused = await invoke("record_agreement", stale);
  assert.equal(refused.isError, true);
  const staleRefusal = refused.structuredContent as Record<string, unknown>;
  assert.equal(staleRefusal.code, "conflict");
  assert.match(String(staleRefusal.message), /reviewed draft/);
  assert.deepEqual(nativeState(), beforeStale);
  assert.equal(
    (await call("get_workspace_agreement", { agreementId: target })).record,
    null,
  );
  const currentReview = await readMainnetAgreementReview(context, jane, target);
  assert.notEqual(currentReview.digest, firstReview.digest);
  const action = {
    agreementId: target,
    reviewDigest: currentReview.digest,
    confirm: true,
    requestId: randomUUID(),
  };
  assert.equal(
    (
      await invoke("record_agreement", {
        agreementId: target,
        confirm: true,
        requestId: randomUUID(),
      })
    ).isError,
    true,
  );
  scopes = new Set(["workspace:read"]);
  assert.equal((await invoke("record_agreement", action)).isError, true);
  assert.equal(
    (
      await invoke("create_agreement_draft", {
        ...source,
        requestId: randomUUID(),
      })
    ).isError,
    true,
  );
  scopes.add("workspace:operate");
  current = other;
  assert.equal(
    (await invoke("get_workspace_agreement", { agreementId: target })).isError,
    true,
  );
  assert.equal(
    (await invoke("get_workspace_request", { requestId: source.requestId }))
      .isError,
    true,
  );
  current = jane;
  const beforeRecord = dual.actionLogs.length;
  mainnet = true;
  const mainnetReadback = await call("record_agreement", action);
  assert.equal(mainnetReadback.state, "owner_review_required");
  assert.equal(
    mainnetReadback.reviewUrl,
    webOrigin + "/workspace/agreements/" + target,
  );
  assert.equal(dual.actionLogs.length, beforeRecord);
  mainnet = false;
  const recorded = await call("record_agreement", action);
  assert.equal(typeof recorded.objectId, "string");
  assert(
    (recorded.stages as Array<{ stage: string; state: string }>).some(
      (s) => s.stage === "issued" && s.state === "confirmed",
    ),
  );
  const postRecord = dual.actionLogs.length;
  assert(postRecord > beforeRecord);
  assert.equal((await call("record_agreement", action)).replayed, true);
  assert.equal(dual.actionLogs.length, postRecord);
  const send = {
    agreementId: target,
    confirm: true,
    requestId: randomUUID(),
    expiresInDays: 7,
  };
  assert.equal(
    (await invoke("send_agreement", { ...send, confirm: false })).isError,
    true,
  );
  assert.deepEqual(mail, []);
  const sent = await call("send_agreement", send);
  assert.equal(sent.status, "sent");
  assert.deepEqual(mail, ["robin.updated@example.test"]);
  assert.equal((await call("send_agreement", send)).replayed, true);
  assert.deepEqual(mail, ["robin.updated@example.test"]);
  const final = await call("get_workspace_agreement", { agreementId: target });
  assert(!JSON.stringify(final).includes("keyId"));
  assert.doesNotMatch(
    JSON.stringify(final),
    /\/sign(?:ing)?\/|authoritySealed|tokenNonce|recoveryKey/,
  );
  assert(!JSON.stringify(final).includes(jane.session.token));
  assert.equal(
    (await call("get_workspace_request", { requestId: send.requestId })).state,
    "returned",
  );
  const audit = await call("read_agreement_audit", { agreementId: target });
  assert.match(
    Buffer.from(String(audit.base64), "base64").toString("utf8"),
    /Dual verified stage/i,
  );
  const controls = await call("get_invitation_controls", {
    agreementId: target,
  });
  assert.deepEqual(controls.targets, [{ name: party.name, position: 1 }]);
  assert(!JSON.stringify(controls).includes("/sign/"));
  const timers = await call("get_reminder_timers", { agreementId: target });
  assert.equal((timers.targets as { position: number }[])[0].position, 1);
  const forms = await call("list_intake_forms");
  assert(
    (forms.templates as { id: string }[]).some(
      (f) => f.id === template.templateId,
    ),
  );
  const form = await call("create_intake_form", {
    requestId: randomUUID(),
    templateId: template.templateId,
    title: "Request a quote",
    expiresInDays: 10,
    confirm: true,
  });
  assert.equal(typeof form.objectId, "string");
  assert(!JSON.stringify(form).includes("/intake/"));
  assert.equal(
    (
      await call("manage_intake_form", {
        formId: form.formId,
        action: "revoke",
        confirm: true,
        requestId: randomUUID(),
      })
    ).formId,
    form.formId,
  );
  const batch = await call("create_bulk_agreement_plan", {
    requestId: randomUUID(),
    templateId: template.templateId,
    expiresInDays: 10,
    confirm: true,
    rows: [
      { title: "First order", guests: [party] },
      { title: "Second order", guests: [party] },
    ],
  });
  await call("authorize_bulk_agreement_plan", {
    batchId: batch.batchId,
    confirm: true,
    requestId: randomUUID(),
  });
  const row = {
    batchId: batch.batchId,
    action: "send",
    confirm: true,
    position: 1,
    requestId: randomUUID(),
  };
  await call("advance_bulk_agreement_row", row);
  const sentCount = mail.length;
  assert.equal(sentCount, 2);
  assert.equal((await call("advance_bulk_agreement_row", row)).replayed, true);
  assert.equal(
    (
      await invoke("advance_bulk_agreement_row", {
        ...row,
        requestId: randomUUID(),
      })
    ).isError,
    true,
  );
  assert.equal(mail.length, sentCount);
  const registered = await call("get_bulk_agreement_plan", {
    batchId: batch.batchId,
  });
  assert.equal((registered.rows as { state: string }[])[1].state, "planned");
  const team = await call("get_workspace_team");
  assert.equal(
    (team.team as { organizationName: string }).organizationName,
    jane.workspace.organizationName,
  );
  const retention = await call("get_workspace_retention");
  const policy = await call("change_workspace_retention", {
    periodDays: 90,
    version: (retention.retention as { version: number }).version,
    confirm: true,
    requestId: randomUUID(),
  });
  assert.equal((policy.retention as { periodDays: number }).periodDays, 90);
  assert(
    Array.isArray((await call("get_verified_event_delivery")).subscriptions),
  );
  assert(Array.isArray((await call("list_negotiations")).negotiations));
  assert((await call("list_contracts")).register);
  assert.deepEqual(
    (await call("get_agreement_payment", { agreementId: target })).enabled,
    false,
  );

  let effect = 0;
  const pending = { requestId: randomUUID(), agreementId: target };
  const owner = { context, presence: jane };
  const failure = await runWorkspaceCommand(
    owner,
    "simulated_lost_response",
    pending,
    async () => {
      effect++;
      throw Error("private provider internals");
    },
  );
  assert(failure.isError);
  assert(!JSON.stringify(failure).includes("private provider internals"));
  await runWorkspaceCommand(
    owner,
    "simulated_lost_response",
    pending,
    async () => {
      effect++;
      return {};
    },
  );
  assert.equal(effect, 1);
  // An abrupt process exit leaves a reservation with no recorded outcome.
  await database.query(
    "UPDATE signudoc_mcp_workspace_requests SET outcome=NULL WHERE workspace_id=$1 AND request_id=$2",
    [jane.workspace.id, pending.requestId],
  );
  const afterCrash = await runWorkspaceCommand(
    owner,
    "simulated_lost_response",
    pending,
    async () => {
      effect++;
      return {};
    },
  );
  assert.equal(afterCrash.structuredContent?.state, "unconfirmed");
  assert.equal(effect, 1);
});
