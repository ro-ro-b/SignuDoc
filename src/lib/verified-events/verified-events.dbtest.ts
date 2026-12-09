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
import { manageSubscription, subscriptionViews } from "./subscriptions.ts";
import {
  collectCompletions,
  deliver,
  deliveryHistory,
  replay,
  scan,
} from "./outbox.ts";
import { parseDestinations, hash, type Handoff } from "./transport.ts";
import { openTestReceiver } from "./test-receiver.ts";

const SECRET = "events-fixture-test-secret-0123456789abcdef";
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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-events-"));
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
        "delete from dual_completion_attempts using dual_completion_deliveries d,dual_completion_subscriptions s where d.id=delivery_id and d.subscription_id=s.id and s.workspace_id=any($1::text[])",
        values,
      );
      await database.query(
        "delete from dual_completion_deliveries using dual_completion_subscriptions s where subscription_id=s.id and s.workspace_id=any($1::text[])",
        values,
      );
      await database.query(
        "delete from dual_completion_policies using dual_completion_subscriptions s where subscription_id=s.id and s.workspace_id=any($1::text[])",
        values,
      );
      await database.query(
        "delete from dual_completion_subscriptions where workspace_id=any($1::text[])",
        values,
      );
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
  let clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock });
  const key = deriveWorkspaceKey(`dedicated:${SECRET}`);
  const noWait = async () => undefined;
  let dropNextExecute = false;
  // Dual takes the request and runs it; the answer never arrives.
  const lossy = async (input: string | URL | Request, init?: RequestInit) => {
    const response = await standIn.fetch(input as string, init);
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (dropNextExecute && new URL(href).pathname.endsWith("/ebus/execute")) {
      dropNextExecute = false;
      throw new TypeError(
        "The connection dropped after Dual took the request.",
      );
    }

    return response;
  };
  const transport = {
    bases: standIn.bases,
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
    tick: (n = 1000) => {
      clock += n;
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

/** A funded owner's one-guest agreement, signed, completed and published. */
async function signedAgreement(
  h: Harness,
  presence: SenderPresence,
  title: string,
) {
  const guest = {
    email: `guest+${randomUUID().slice(0, 8)}@example.test`,
    name: "Fern Fictional",
  };
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "agreement.pdf",
    guests: [guest],
    pdf: await samplePdf("A fictional, non-binding agreement."),
    recordVersion: 2,
    title,
  });
  const fields = await database.query<{ id: string }>(
    `select f.id from fields f join signers s on s.id = f.signer_id where f.envelope_id = $1`,
    [envelopeId],
  );

  await recordAgreement(h.tenant(), presence, envelopeId);
  await sendAgreement(h.tenant(), presence, envelopeId, {
    confirm: true,
    expiresInDays: 7,
  });
  await sign({ ...guest, fields: fields.rows.map((row) => row.id) });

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

const dest = parseDestinations(
  JSON.stringify([
    {
      id: "records",
      label: "Fictional records desk",
      url: "https://records.example/completions",
      ipv4: "93.184.215.14",
    },
  ]),
);
async function subscribe(h: Harness, p: SenderPresence) {
  const id = randomUUID();
  await manageSubscription(
    h.tenant(),
    p,
    { action: "authorize", id, destination: "records" },
    dest,
  );
  return {
    id,
    view: (await subscriptionViews(h.tenant(), p, dest)).find(
      (s) => s.id === id,
    )!,
  };
}
test("verified completion, ambiguous handoff, signature-checked receiver deduplication, and native revocation", async (t) => {
  const h = harness(),
    { presence } = await signUp(h, "events");
  const historical = await signedAgreement(h, presence, "Historical fixture");

  const sub = await subscribe(h, presence);
  assert.equal(sub.view.status, "active");

  const { agreement, envelopeId } = await signedAgreement(
    h,
    presence,
    "Private titled agreement",
  );
  const receiverStore = new Map<string, string>(),
    arrivals: { id: string; key: string; body: string }[] = [];
  const receiver = await openTestReceiver(
    sub.id,
    sub.view.publicKey,
    (body, id, key) => {
      const packet = JSON.parse(body);
      assert.equal(packet.data.object_id, agreement.objectId);
      assert.equal(packet.data.organization_id, agreement.organizationId);
      assert.deepEqual(Object.keys(packet.data).sort(), [
        "completion_action_id",
        "manifest_sha256",
        "object_id",
        "organization_id",
        "sealed_pdf_sha256",
        "state_change_id",
        "state_hash",
        "template_id",
      ]);
      assert.doesNotMatch(
        body,
        /Private titled agreement|Fern Fictional|@example.test|\/sign\//,
      );
      if (receiverStore.has(key)) assert.equal(receiverStore.get(key), body);
      else receiverStore.set(key, body);
      arrivals.push({ id, key, body });
      return 204;
    },
  );
  try {
    let lost = true;
    const local: Handoff = async (...args) => {
      const status = await receiver.send(...args);
      if (lost) {
        lost = false;
        throw new Error("fixture lost 204 after receiver committed");
      }
      return status;
    };
    const result = await scan(h.tenant(), presence.workspace.id, dest, local);
    assert.equal(result.collected, 1);
    let rows = await deliveryHistory(h.tenant(), presence);
    assert.equal(rows.length, 1);
    const d = rows[0]!;
    assert.equal(d.envelopeId, envelopeId);
    assert.notEqual(d.envelopeId, historical.envelopeId);
    assert.equal(d.state, "unknown");
    assert.equal(receiverStore.size, 1);
    await scan(h.tenant(), presence.workspace.id, dest, local);
    assert.equal(arrivals.length, 1);
    assert.equal(
      await replay(h.tenant(), presence, d.id, sub.id, [], local),
      "held",
    );
    h.tick(65_000);
    await scan(h.tenant(), presence.workspace.id, dest, local);
    assert.equal(arrivals.length, 1);
    await replay(h.tenant(), presence, d.id, sub.id, dest, local);
    rows = await deliveryHistory(h.tenant(), presence);
    assert.equal(rows[0]!.state, "delivered");
    assert.equal(rows[0]!.lastStatus, 204);
    assert.equal(rows[0]!.attempts, 2);
    assert.equal(rows[0]!.completion?.object_id, agreement.objectId);
    assert.equal(
      rows[0]!.completion?.sealed_pdf_sha256,
      JSON.parse(arrivals[0]!.body).data.sealed_pdf_sha256,
    );
    assert.equal(arrivals.length, 2);
    assert.deepEqual(arrivals[0], arrivals[1]);
    assert.equal(receiverStore.size, 1);
    assert.deepEqual(
      rows[0]!.history.map((a) => a.outcome),
      ["delivered", "unknown"],
    );
    await manageSubscription(
      h.tenant(),
      presence,
      { action: "revoke", id: sub.id },
      dest,
    );
    const revoked = (await subscriptionViews(h.tenant(), presence, dest))[0]!;
    assert.equal(revoked.status, "revoked");
    t.diagnostic(
      JSON.stringify({
        policy: sub.view.grant,
        revocation: revoked.revocation,
        event: arrivals[0]?.id,
        payloadHash: hash(arrivals[0]!.body),
        receiverRecords: receiverStore.size,
        attempts: rows[0]!.attempts,
        status: rows[0]!.lastStatus,
      }),
    );
    assert.equal(revoked.revocation?.objectId, sub.view.grant?.objectId);
    await assert.rejects(
      replay(h.tenant(), presence, d.id, sub.id, dest, local),
      /inactive/,
    );
    assert.equal(arrivals.length, 2);
  } finally {
    await receiver.close();
  }
});
test("held completion verification and destination changes produce no handoff; replay is workspace-scoped", async () => {
  const h = harness(),
    { presence } = await signUp(h, "event-hold"),
    other = await signUp(h, "outsider");
  const sub = await subscribe(h, presence);
  h.tick();
  const { envelopeId } = await signedAgreement(h, presence, "Held agreement");
  await collectCompletions(h.tenant(), presence.workspace.id);
  const d = (await deliveryHistory(h.tenant(), presence))[0]!;
  let sends = 0;
  const capture: Handoff = async () => {
      sends++;
      return 200;
    },
    altered = [{ ...dest[0]!, url: "https://records.example/other" }];
  await assert.rejects(
    replay(h.tenant(), other.presence, d.id, sub.id, dest, capture),
  );
  assert.equal(
    await replay(h.tenant(), presence, d.id, sub.id, altered, capture),
    "held",
  );
  const result = await database.query(
    "select signed_pdf_key from envelopes where id=$1",
    [envelopeId],
  );
  const key = result.rows[0].signed_pdf_key;
  const original = await storageService.getObject(key);
  await storageService.putObject({
    key,
    body: Buffer.from("unproved sealed PDF fixture"),
    contentType: "application/pdf",
  });
  assert.equal(
    await replay(h.tenant(), presence, d.id, sub.id, dest, capture),
    "held",
  );
  assert.equal(sends, 0);
  await storageService.putObject({
    key,
    body: original.body,
    contentType: "application/pdf",
  });
  assert.equal(
    await replay(h.tenant(), presence, d.id, sub.id, dest, capture),
    "delivered",
  );
  assert.equal(sends, 1);
});
test("owner revocation and concurrent retriggers respect the delivery that already claimed the policy", async () => {
  const h = harness(),
    { presence } = await signUp(h, "event-race"),
    sub = await subscribe(h, presence);
  h.tick();
  await signedAgreement(h, presence, "Concurrent event");
  await collectCompletions(h.tenant(), presence.workspace.id);
  const d = (await deliveryHistory(h.tenant(), presence))[0]!;
  const start = Promise.withResolvers<void>(),
    finish = Promise.withResolvers<void>();
  let sends = 0;
  const post: Handoff = async () => {
    sends++;
    start.resolve();
    await finish.promise;
    return 202;
  };
  const job = deliver(
    h.tenant(),
    {
      workspace: presence.workspace.id,
      subscription: sub.id,
      delivery: d.id,
      manual: false,
    },
    dest,
    post,
  );
  await start.promise;
  try {
    await assert.rejects(
      replay(h.tenant(), presence, d.id, sub.id, dest, post),
      /still running/,
    );
    await assert.rejects(
      manageSubscription(
        h.tenant(),
        presence,
        { action: "revoke", id: sub.id },
        dest,
      ),
      /still running/,
    );
  } finally {
    finish.resolve();
  }
  assert.equal(await job, "delivered");
  await manageSubscription(
    h.tenant(),
    presence,
    { action: "revoke", id: sub.id },
    dest,
  );
  assert.equal(sends, 1);
});

test("an interrupted durable handoff settles as unknown until an owner replays; pre-dispatch checks stop after three failures", async () => {
  const h = harness(),
    { presence } = await signUp(h, "event-recovery"),
    sub = await subscribe(h, presence);
  await signedAgreement(h, presence, "Recovery agreement");
  await collectCompletions(h.tenant(), presence.workspace.id);
  const [row] = await deliveryHistory(h.tenant(), presence);
  assert.ok(row);
  let sends = 0;
  const capture: Handoff = async () => {
    sends++;
    return 204;
  };
  const altered = [{ ...dest[0]!, ipv4: "93.184.215.15" }];
  for (let i = 0; i < 3; i++) {
    assert.equal(
      (await scan(h.tenant(), presence.workspace.id, altered, capture)).checked,
      1,
    );
    h.tick(200_000);
  }
  assert.equal(
    (await scan(h.tenant(), presence.workspace.id, dest, capture)).checked,
    0,
  );
  assert.equal(sends, 0);
  // Reconstruct the state left by a worker crash immediately after committing its handoff claim.
  const old = h.tenant().now() - 65_000;
  await database.query(
    "update dual_completion_deliveries set state='sending',attempts=1,started_at=$2 where id=$1",
    [row.id, old],
  );
  await database.query(
    "insert into dual_completion_attempts(delivery_id,attempt,started_at,outcome) values($1,1,$2,'sending')",
    [row.id, old],
  );
  assert.equal(
    (await scan(h.tenant(), presence.workspace.id, dest, capture)).checked,
    1,
  );
  const [settled] = await deliveryHistory(h.tenant(), presence);
  assert.equal(settled?.state, "unknown");
  assert.equal(settled.history[0]?.outcome, "unknown");
  assert.equal(
    (await scan(h.tenant(), presence.workspace.id, dest, capture)).checked,
    0,
  );
  assert.equal(sends, 0);
  assert.equal(
    await replay(h.tenant(), presence, row.id, sub.id, dest, capture),
    "delivered",
  );
  assert.equal(sends, 1);
});

test("lost native subscription responses recover one authorization and one revocation on the original object", async () => {
  const h = harness(),
    { presence } = await signUp(h, "event-native"),
    id = randomUUID();
  const change = (action: "authorize" | "revoke") =>
    manageSubscription(
      h.tenant(),
      presence,
      { action, id, destination: "records" },
      action === "authorize" ? dest : [],
    );
  const start = h.executes();
  h.dropNextExecute();
  await change("authorize");
  const [grant] = await subscriptionViews(h.tenant(), presence, dest);
  assert.equal(grant?.status, "active");
  assert.ok(grant.grant);
  await change("authorize");
  assert.equal(h.executes(), start + 1);
  h.dropNextExecute();
  await change("revoke");
  await change("revoke");
  const [revoked] = await subscriptionViews(h.tenant(), presence, []);
  assert.equal(revoked?.status, "revoked");
  assert.equal(grant.grant.objectId, revoked.revocation?.objectId);
  assert.equal(h.executes(), start + 2);
});
