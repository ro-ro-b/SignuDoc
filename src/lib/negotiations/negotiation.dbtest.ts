import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import type pg from "pg";

import { afterStatement, openTestDatabase } from "../db/test-database.ts";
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

import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  tenantContextFrom,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { approverPresence } from "../dual-tenant/approvers.ts";
import { readTenantEnvelope } from "../dual-tenant/draft.ts";
import { recordAgreement } from "../dual-tenant/record.ts";
import { sendAgreement } from "../dual-tenant/send.ts";
import { readTenantAgreement } from "../dual-tenant/store.ts";
import {
  changeWorkOrder,
  stageCounterpartProposal,
  approveCounterpartProposal,
  listWorkOrders,
  openWorkOrder,
  workOrderPdf,
  workOrderView,
} from "./work-orders.ts";
import { hashBytes } from "./native.ts";
import { workOrderTerms } from "./terms.ts";
const SECRET = "work-order-dbtest-secret-0123456789012345";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
const envelopes: string[] = [];
const orderIds: string[] = [];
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

before(async () => {
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-work-order-"));
  Object.assign(process.env, {
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_SECRET: SECRET,
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
  });
  storageService = createStorageService();
});

after(async () => {
  await database.query("delete from envelopes where id=any($1::text[])", [
    envelopes,
  ]);
  await database.query(
    "delete from dual_work_order_versions where order_id=any($1::uuid[])",
    [orderIds],
  );
  await database.query(
    "delete from dual_work_order_negotiations where id=any($1::uuid[])",
    [orderIds],
  );
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

type FetchWrap = (
  fetch: typeof globalThis.fetch,
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
) => Promise<Response>;

function harness(wrap?: FetchWrap) {
  const clock = Date.now();
  const standIn = new DualStandIn({ now: () => clock });
  const fetch: typeof globalThis.fetch = wrap
    ? (input, init) => wrap(standIn.fetch, input, init)
    : standIn.fetch;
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
    sleep: noWait,
    transport: { bases: standIn.bases, fetch, sleep: noWait },
  };
  const tenant = (): TenantContext =>
    tenantContextFrom(workspace.config, {
      database,
      email: () => emailService,
      now: () => clock,
      settleDelaysMs: [0, 0, 0],
      sleep: noWait,
      storage: () => storageService,
      transport: { bases: standIn.bases, fetch, sleep: noWait },
      workspace,
    });
  return { standIn, tenant, workspace };
}
type Harness = ReturnType<typeof harness>;

async function owner(h: Harness, label: string) {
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
  await claimFaucet(h.workspace, token, {
    amount: FAUCET_GRANT_BASE_UNITS,
    confirm: true,
    organizationId: created.view.organization.id,
  });
  return { presence: await senderPresence(h.tenant(), token), token };
}

async function teammate(h: Harness, token: string) {
  const email = "delegate+" + randomUUID() + "@example.test";
  await inviteTeammate(h.workspace, token, { consent: true, email });
  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(email, "invite"),
  });
  return approverPresence(h.tenant(), joined.session!.token);
}
const actions = (h: Harness) =>
  h.standIn.count("sandbox", "POST", /^\/ebus\/execute$/);

async function setup(label: string, h = harness()) {
  const { presence, token } = await owner(h, label),
    member = await teammate(h, token),
    o = { ...presence, role: "owner" as const };
  const input = {
    id: randomUUID(),
    action: "open",
    title: "Equipment inspection work order",
    counterpart: member.session.row.walletId,
    guest: {
      name: "Greta Finch",
      email: "greta+" + randomUUID() + "@example.test",
    },
    clauses: workOrderTerms,
  };
  orderIds.push(input.id);
  return { h, c: h.tenant(), presence, o, member, input, token };
}
test("counterpart proposals, latest-version acceptance, exact generated PDF and normal record/send, then accepted clause reuse", async () => {
  const { c, presence, o, member, input } = await setup("nego-main");
  await openWorkOrder(c, presence, input);
  const read = () => workOrderView(c, o, input.id);
  const v1 = (await read()).versions[0]!;
  assert.equal(
    (await listWorkOrders(c, member)).find((item) => item.id === input.id)
      ?.confirmed,
    true,
  );
  const modified = input.clauses.map((clause, i) =>
    i === 1
      ? {
          ...clause,
          text: "Deliver the inspection report within three business days.",
        }
      : clause,
  );
  const proposal = {
    action: "propose",
    revision: 1,
    digest: v1.digest,
    requestId: randomUUID(),
    clauses: modified,
  };
  await changeWorkOrder(c, member, input.id, proposal);
  await changeWorkOrder(c, member, input.id, proposal);
  const v2 = (await workOrderView(c, member, input.id)).versions[1]!;
  assert.equal(v2.clauses[1]!.text, modified[1]!.text);
  assert.notEqual(v1.pdfHash, v2.pdfHash);
  const again = modified.map((clause, i) =>
    i === 2 ? { ...clause, text: "The fixed fee is 450 test units." } : clause,
  );
  await changeWorkOrder(c, member, input.id, {
    action: "propose",
    revision: 2,
    digest: v2.digest,
    requestId: randomUUID(),
    clauses: again,
  });
  const v3 = (await read()).versions[2]!;
  await assert.rejects(
    changeWorkOrder(c, presence, input.id, {
      action: "accept",
      revision: 2,
      digest: v2.digest,
      requestId: randomUUID(),
    }),
    /latest proposal/,
  );
  const acceptance = {
    action: "accept",
    revision: 3,
    digest: v3.digest,
    requestId: randomUUID(),
  };
  await changeWorkOrder(c, presence, input.id, acceptance);
  await changeWorkOrder(c, presence, input.id, acceptance);
  const chosen = (await read()).versions[3]!;
  assert.equal(chosen.digest, v3.digest);
  assert.equal(chosen.pdfHash, v3.pdfHash);
  assert.ok(chosen.receipt?.actionId);
  assert.notEqual(chosen.receipt.objectId, v3.receipt?.objectId);
  const pdf = await workOrderPdf(c, member, input.id, 3);
  assert.equal(hashBytes(pdf), chosen.pdfHash);
  assert.equal(outbox.length, 0);
  const generate = { action: "generate", revision: 4, digest: chosen.digest };
  const both = await Promise.allSettled([
    changeWorkOrder(c, presence, input.id, generate),
    changeWorkOrder(c, presence, input.id, generate),
  ]);
  assert.equal(
    both.filter((r) => r.status === "fulfilled").length,
    2,
    JSON.stringify(
      both.map((r) => (r.status === "rejected" ? String(r.reason) : "ok")),
    ),
  );
  const draft = (await read()).draftId!;
  envelopes.push(draft);
  await changeWorkOrder(c, presence, input.id, generate);
  assert.equal((await read()).draftId, draft);
  const envelope = (await readTenantEnvelope(
    database,
    presence.workspace.id,
    draft,
  ))!;
  assert.equal(envelope.status, "draft");
  assert.equal(envelope.sourcePdfHash, chosen.pdfHash);
  assert.deepEqual(
    Buffer.from((await c.storage().getObject(envelope.sourcePdfKey)).body),
    pdf,
  );
  await recordAgreement(c, presence, draft);
  await sendAgreement(c, presence, draft, { confirm: true, expiresInDays: 7 });
  assert.equal(
    (await readTenantAgreement(database, draft))?.sourceSha256,
    chosen.pdfHash,
  );
  assert.equal(
    outbox.filter(
      (m) => m.template === "signing_invitation" && m.to === input.guest.email,
    ).length,
    1,
  );
  const reused = {
    ...input,
    id: randomUUID(),
    title: "Follow-up inspection",
    clauses: again,
    reuseFrom: input.id,
  };
  orderIds.push(reused.id);
  await openWorkOrder(c, presence, reused);
  const second = await workOrderView(c, o, reused.id);
  assert.equal(second.reusedFrom, input.id);
  assert.deepEqual(second.versions[0]!.clauses, again);
  const snapshots = (
    await database.query(
      "select kind,snapshot,actor from dual_work_order_versions where order_id=$1 order by revision",
      [input.id],
    )
  ).rows;
  assert.notEqual(snapshots[0].actor, snapshots[1].actor);
  assert.equal(snapshots[0].actor, snapshots[3].actor);
  assert.equal(snapshots[3].snapshot.previous_action, v3.receipt!.actionId);
  const publicJson = JSON.stringify(snapshots);
  for (const privateText of [
    input.title,
    input.guest.email,
    input.guest.name,
    again[1]!.text,
  ])
    assert.ok(!publicJson.includes(privateText));
});
test("private terms require the named workspace membership and the exact actor role", async () => {
  const { c, h, presence, o, member, input, token } =
    await setup("nego-private");
  await openWorkOrder(c, presence, input);
  const unrelated = await teammate(h, token),
    other = await owner(h, "nego-outsider");
  const v = (await workOrderView(c, o, input.id)).versions[0]!,
    proposal = {
      action: "propose",
      revision: 1,
      digest: v.digest,
      requestId: randomUUID(),
      clauses: [{ title: "Scope", text: "New terms" }],
    };
  const before = actions(h);
  assert.deepEqual(await listWorkOrders(c, unrelated), []);
  await assert.rejects(workOrderView(c, unrelated, input.id), /No such/);
  await assert.rejects(workOrderPdf(c, unrelated, input.id, 1), /No such/);
  await assert.rejects(changeWorkOrder(c, unrelated, input.id, proposal));
  await assert.rejects(
    changeWorkOrder(c, other.presence, input.id, proposal),
    /No such/,
  );
  await assert.rejects(changeWorkOrder(c, presence, input.id, proposal));
  await assert.rejects(
    changeWorkOrder(c, member, input.id, {
      action: "accept",
      revision: 1,
      digest: v.digest,
      requestId: randomUUID(),
    }),
  );
  await assert.rejects(
    changeWorkOrder(c, member, input.id, { ...proposal, clauses: v.clauses }),
    /Change a clause/,
  );
  h.standIn.removeMember(
    presence.workspace.organizationId,
    (await workOrderView(c, o, input.id)).counterpart,
  );
  await assert.rejects(changeWorkOrder(c, member, input.id, proposal));
  await assert.rejects(workOrderView(c, member, input.id));
  assert.equal(actions(h), before);
});
test("uncertain native proposal reconciles once and an altered private PDF or missing native proof blocks draft generation", async () => {
  let lost = false,
    hide = false;
  const h = harness(async (fetch, input, init) => {
    const url = String(input);
    if (hide && url.includes("/public/action-logs"))
      return new Response("unavailable", { status: 503 });
    const response = await fetch(input, init);
    if (lost && url.endsWith("/ebus/execute")) {
      lost = false;
      hide = true;
      throw new Error("lost response");
    }
    return response;
  });
  const { c, presence, o, member, input } = await setup("nego-recover", h);
  await openWorkOrder(c, presence, input);
  const v1 = (await workOrderView(c, o, input.id)).versions[0]!;
  const proposal = {
    action: "propose",
    requestId: randomUUID(),
    revision: 1,
    digest: v1.digest,
    clauses: [{ title: "Scope", text: "Submit one revised report." }],
  };
  lost = true;
  const before = actions(h);
  await assert.rejects(changeWorkOrder(c, member, input.id, proposal));
  assert.equal(actions(h), before + 1);
  hide = false;
  await changeWorkOrder(c, member, input.id, proposal);
  assert.equal(actions(h), before + 1);
  const v2 = (await workOrderView(c, o, input.id)).versions[1]!;
  await changeWorkOrder(c, presence, input.id, {
    action: "accept",
    requestId: randomUUID(),
    revision: 2,
    digest: v2.digest,
  });
  const generation = { action: "generate", revision: 3, digest: v2.digest };
  hide = true;
  assert.equal(
    (await listWorkOrders(c, o)).find((item) => item.id === input.id)
      ?.confirmed,
    false,
  );
  await assert.rejects(changeWorkOrder(c, presence, input.id, generation));
  hide = false;
  await database.query(
    "update dual_work_order_versions set pdf=$2 where order_id=$1 and revision=2",
    [input.id, Buffer.from("wrong fixture")],
  );
  await assert.rejects(changeWorkOrder(c, presence, input.id, generation));
  assert.equal(
    (
      await database.query(
        "select draft_id from dual_work_order_negotiations where id=$1",
        [input.id],
      )
    ).rows[0].draft_id,
    null,
  );
});

test("lost draft COMMIT acknowledgement reconciles the source link and preserves the accepted PDF", async () => {
  const { c, presence, o, member, input } = await setup("nego-commit");
  await openWorkOrder(c, presence, input);
  const first = (await workOrderView(c, o, input.id)).versions[0]!;
  await changeWorkOrder(c, member, input.id, {
    action: "propose",
    revision: 1,
    digest: first.digest,
    requestId: randomUUID(),
    clauses: [{ title: "Delivery", text: "Provide a final written report." }],
  });
  const proposal = (await workOrderView(c, o, input.id)).versions[1]!;
  await changeWorkOrder(c, presence, input.id, {
    action: "accept",
    revision: 2,
    digest: proposal.digest,
    requestId: randomUUID(),
  });
  let linked = false,
    lost = false;
  const seam = afterStatement(
    database,
    (text) => {
      if (
        text
          .toLowerCase()
          .includes("update dual_work_order_negotiations n set draft_id")
      )
        linked = true;
      return linked && !lost && text.toLowerCase() === "commit";
    },
    async () => {
      lost = true;
      throw new Error("fixture lost generated draft COMMIT reply");
    },
  );
  const action = { action: "generate", revision: 3, digest: proposal.digest };
  await changeWorkOrder({ ...c, database: seam }, presence, input.id, action);
  assert.equal(lost, true);
  const draft = (await workOrderView(c, o, input.id)).draftId!;
  envelopes.push(draft);
  const envelope = (await readTenantEnvelope(
    database,
    presence.workspace.id,
    draft,
  ))!;
  assert.equal(
    hashBytes((await c.storage().getObject(envelope.sourcePdfKey)).body),
    proposal.pdfHash,
  );
  await changeWorkOrder(c, presence, input.id, action);
  assert.equal((await workOrderView(c, o, input.id)).draftId, draft);
});

const asMainnet = (c: TenantContext): TenantContext => ({
  ...c,
  transport: {
    ...c.transport,
    bases: {
      ...c.transport.bases,
      mainnet: c.transport.bases.sandbox,
      network: "mainnet",
    },
  },
});
const nativeWrites = (h: Harness) =>
  h.standIn.count("sandbox", "POST", /^\/(?:templates|ebus\/execute)$/);

test("Mainnet counterpart stages exact private terms, owner authorizes operation counts, member publishes once", async () => {
  const {
    c: sandbox,
    presence,
    o,
    member,
    input,
    h,
    token,
  } = await setup("nego-fee");
  await openWorkOrder(sandbox, presence, input);
  const c = asMainnet(sandbox),
    opening = (await workOrderView(c, o, input.id)).versions[0]!;
  const proposal = {
    action: "propose",
    requestId: randomUUID(),
    revision: 1,
    digest: opening.digest,
    clauses: [
      { title: "Scope", text: "A private exact owner-reviewed revision." },
    ],
  };
  const before = nativeWrites(h),
    beforeMail = outbox.length;
  await assert.rejects(
    changeWorkOrder(c, member, input.id, proposal),
    /fee review first/,
  );
  await stageCounterpartProposal(c, member, input.id, proposal);
  await stageCounterpartProposal(c, member, input.id, proposal);
  const staged = await workOrderView(c, o, input.id),
    review = staged.counterpartReview!;
  assert.equal(staged.versions.length, 1);
  assert.equal(review.approved, false);
  assert.equal(review.member.walletId, member.session.row.walletId);
  assert.match(review.summary, /one template creation and one mint/);
  assert.match(review.summary, /unquoted/);
  assert.equal(nativeWrites(h), before);
  await assert.rejects(
    changeWorkOrder(c, member, input.id, proposal),
    /owner must review/,
  );
  const approval = {
    requestId: proposal.requestId,
    mainnetReviewSha256: review.reviewDigest,
  };
  const unrelated = await teammate(h, token),
    other = await owner(h, "fee-outsider");
  await assert.rejects(
    stageCounterpartProposal(c, unrelated, input.id, proposal),
  );
  await assert.rejects(
    approveCounterpartProposal(c, member, input.id, approval),
  );
  await assert.rejects(
    approveCounterpartProposal(c, other.presence, input.id, approval),
  );
  await assert.rejects(
    approveCounterpartProposal(c, presence, input.id, {
      ...approval,
      mainnetReviewSha256: "0".repeat(64),
    }),
    /changed/,
  );
  await approveCounterpartProposal(c, presence, input.id, approval);
  await approveCounterpartProposal(c, presence, input.id, approval);
  assert.equal(nativeWrites(h), before);
  assert.equal(
    (await workOrderView(c, member, input.id)).counterpartReview?.approved,
    true,
  );
  await assert.rejects(
    changeWorkOrder(c, member, input.id, {
      ...proposal,
      clauses: [{ title: "Scope", text: "An unreviewed change." }],
    }),
    /exact counterpart proposal/,
  );
  await changeWorkOrder(c, member, input.id, proposal);
  const after = nativeWrites(h),
    result = await workOrderView(c, o, input.id);
  assert.equal(after, before + 2);
  assert.equal(result.versions.length, 2);
  assert.equal(result.versions[1]?.verified, true);
  assert.equal(result.versions[1]?.digest, review.termsDigest);
  assert.equal(result.counterpartReview, null);
  await changeWorkOrder(c, member, input.id, proposal);
  assert.equal(nativeWrites(h), after);
  assert.equal(outbox.length, beforeMail);
  const next = {
    ...proposal,
    requestId: randomUUID(),
    revision: 2,
    digest: result.versions[1]!.digest,
    clauses: [
      { title: "Scope", text: "A later separately reviewed revision." },
    ],
  };
  await stageCounterpartProposal(c, member, input.id, next);
  await assert.rejects(
    changeWorkOrder(c, member, input.id, next),
    /owner must review/,
  );
  await assert.rejects(changeWorkOrder(c, member, input.id, proposal), /stale/);
  await assert.rejects(
    approveCounterpartProposal(c, presence, input.id, approval),
    /changed/,
  );
  assert.equal(nativeWrites(h), after);
});

test("Mainnet replacement terms, revocation and cross-request review replay fail closed", async () => {
  const {
    c: sandbox,
    presence,
    o,
    member,
    input,
    h,
  } = await setup("nego-fee-stale");
  await openWorkOrder(sandbox, presence, input);
  const c = asMainnet(sandbox),
    opening = (await workOrderView(c, o, input.id)).versions[0]!;
  const first = {
    action: "propose",
    requestId: randomUUID(),
    revision: 1,
    digest: opening.digest,
    clauses: [{ title: "Scope", text: "First review candidate." }],
  };
  const before = nativeWrites(h);
  await stageCounterpartProposal(c, member, input.id, first);
  const original = (await workOrderView(c, o, input.id)).counterpartReview!;
  await approveCounterpartProposal(c, presence, input.id, {
    requestId: first.requestId,
    mainnetReviewSha256: original.reviewDigest,
  });
  const second = {
    ...first,
    requestId: randomUUID(),
    clauses: [{ title: "Scope", text: "Replacement review candidate." }],
  };
  await stageCounterpartProposal(c, member, input.id, second);
  await assert.rejects(
    stageCounterpartProposal(c, member, input.id, first),
    /another exact proposal/,
  );
  await assert.rejects(
    changeWorkOrder(c, member, input.id, first),
    /fee review first/,
  );
  await assert.rejects(
    approveCounterpartProposal(c, presence, input.id, {
      requestId: second.requestId,
      mainnetReviewSha256: original.reviewDigest,
    }),
    /changed/,
  );
  const current = (await workOrderView(c, o, input.id)).counterpartReview!;
  assert.notEqual(current.reviewDigest, original.reviewDigest);
  assert.equal(current.approved, false);
  await approveCounterpartProposal(c, presence, input.id, {
    requestId: second.requestId,
    mainnetReviewSha256: current.reviewDigest,
  });
  h.standIn.removeMember(
    presence.workspace.organizationId,
    current.member.label,
  );
  await assert.rejects(changeWorkOrder(c, member, input.id, second));
  await assert.rejects(
    approveCounterpartProposal(c, presence, input.id, {
      requestId: second.requestId,
      mainnetReviewSha256: current.reviewDigest,
    }),
  );
  assert.equal(nativeWrites(h), before);
  assert.equal(
    (
      await database.query(
        "select * from dual_work_order_versions where order_id=$1",
        [input.id],
      )
    ).rowCount,
    1,
  );
});

test("Mainnet approved counterpart uncertain action resumes the same journal with no second charge", async () => {
  let lose = false,
    hide = false;
  const h = harness(async (fetch, input, init) => {
    const url = String(input);
    if (hide && url.includes("/public/action-logs"))
      return new Response("unavailable", { status: 503 });
    const response = await fetch(input, init);
    if (lose && url.endsWith("/ebus/execute")) {
      lose = false;
      hide = true;
      throw new Error("lost simulated reply");
    }
    return response;
  });
  const {
    c: sandbox,
    presence,
    o,
    member,
    input,
  } = await setup("nego-fee-resume", h);
  await openWorkOrder(sandbox, presence, input);
  const c = asMainnet(sandbox),
    opening = (await workOrderView(c, o, input.id)).versions[0]!;
  const proposal = {
    action: "propose",
    requestId: randomUUID(),
    revision: 1,
    digest: opening.digest,
    clauses: [{ title: "Scope", text: "Resume only the saved action." }],
  };
  await stageCounterpartProposal(c, member, input.id, proposal);
  const review = (await workOrderView(c, o, input.id)).counterpartReview!;
  await approveCounterpartProposal(c, presence, input.id, {
    requestId: proposal.requestId,
    mainnetReviewSha256: review.reviewDigest,
  });
  const before = nativeWrites(h);
  lose = true;
  await assert.rejects(changeWorkOrder(c, member, input.id, proposal));
  assert.equal(nativeWrites(h), before + 2);
  hide = false;
  await changeWorkOrder(c, member, input.id, {
    action: "resume",
    revision: 2,
    digest: review.termsDigest,
  });
  assert.equal(nativeWrites(h), before + 2);
  assert.equal(
    (await workOrderView(c, o, input.id)).versions[1]?.verified,
    true,
  );
});
