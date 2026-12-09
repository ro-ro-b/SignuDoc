import assert from "node:assert/strict";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openTestDatabase } from "../db/test-database.ts";
import {
  tenantContextFrom,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { readWorkspaceMode } from "../dual-workspace/config.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  privateJobProtocol,
  type JobRoom,
  type PrivateBrief,
  type SellerRequest,
} from "../private-agent-room/protocol.ts";
import {
  createPrivateJob,
  readPrivateJob,
  buyerPrivateJob,
  sellerPrivateJob,
} from "../private-agent-room/store.ts";
import { repeatAction, type RepeatRequest } from "./protocol.ts";
import {
  approveRepeatOrder,
  readRepeatOrders,
  revokeRepeatOrder,
  type RepeatOwner,
} from "./store.ts";

function device() {
  const pair = generateKeyPairSync("ed25519");
  const publicKey = pair.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  return (
    jobId: string,
    operation: SellerRequest["operation"],
    expectedVersion: number | null,
    body: Record<string, unknown>,
  ) => {
    const envelope: Omit<SellerRequest, "signature"> = {
      protocol: privateJobProtocol,
      jobId,
      operation,
      expectedVersion,
      body,
      publicKey,
      requestId: randomUUID(),
      issuedAt: Date.now(),
    };
    return {
      ...envelope,
      signature: sign(
        null,
        Buffer.from(canonicalJson(envelope)),
        pair.privateKey,
      ).toString("base64"),
    };
  };
}
async function asSeller(
  context: TenantContext,
  req: SellerRequest,
  invite: string | null = null,
) {
  const response = await sellerPrivateJob(context, req.jobId, req, invite);
  assert.ok("room" in response);
  return response.room;
}
const future = (days: number) =>
  new Date(Date.now() + days * 86400_000).toISOString();
const quote = {
  amountMinor: 1800,
  currency: "AUD" as const,
  terms: "Return one indexed CSV.",
};
const brief: PrivateBrief = {
  title: "Index the collection",
  requesterName: "Example Museum",
  sellerName: "Example Cataloguer",
  sellerEmail: "cataloguer@example.invalid",
  request: "Index 100 records.",
  deliverable: "A CSV and a list of exceptions.",
  criteria: ["100 unique IDs", "Flag missing provenance"],
  pricing: "paid",
  deadline: future(2),
};

test("repeat orders use one workspace approval for one exact seller, job and quote", async (t) => {
  const db = await openTestDatabase();
  t.after(() => db.end());
  const mode = readWorkspaceMode({
    APP_URL: "http://localhost:3000",
    DUAL_WORKSPACE_SECRET: randomBytes(32).toString("hex"),
  });
  assert.equal(mode.state, "on");
  const context = tenantContextFrom(mode.config, {
    database: db,
    email: () => {
      throw new Error("Unexpected email");
    },
    storage: () => {
      throw new Error("Unexpected external storage");
    },
  });
  const owner: RepeatOwner = {
    workspaceId: randomUUID(),
    walletId: randomUUID(),
    role: "owner",
  };
  const organizationId = randomBytes(12).toString("hex");
  const verifyOwner = async () => ({
    workspaceName: "Example Museum",
    organizationId,
    ownerWalletId: owner.walletId,
  });
  await db.query(
    `insert into dual_workspaces(id, wallet_id, organization_id, fqdn, organization_name, status, created_at, updated_at)
    values ($1, $2, $3, $4, 'Example Museum', 'active', 1, 1)`,
    [
      owner.workspaceId,
      owner.walletId,
      organizationId,
      owner.workspaceId + ".example.invalid",
    ],
  );
  const seller = device();
  const impostor = device();
  const acceptedOriginal = async (pricing: PrivateBrief["pricing"]) => {
    const sourceId = randomUUID();
    const { invitationUrl } = await createPrivateJob(context, {
      ...brief,
      pricing,
      jobId: sourceId,
      workspaceId: owner.workspaceId,
    });
    const opened = await asSeller(
      context,
      seller(sourceId, "open", null, {}),
      invitationUrl.split("#invite=")[1],
    );
    const offered = await asSeller(
      context,
      seller(sourceId, "quote", opened.version, {
        ...quote,
        amountMinor: pricing === "unpaid" ? 0 : quote.amountMinor,
      }),
    );
    const ordered = await buyerPrivateJob(
      context,
      owner.workspaceId,
      sourceId,
      {
        operation: "accept_quote",
        body: { quoteId: offered.latestQuoteId },
        requestId: randomUUID(),
        expectedVersion: offered.version,
      },
      verifyOwner,
    );
    const file = Buffer.from("id,title\n1,Example\n");
    const sha256 = createHash("sha256").update(file).digest("hex");
    const delivered = await asSeller(
      context,
      seller(sourceId, "deliver", ordered.version, {
        filename: "records.csv",
        contentBase64: file.toString("base64"),
        sha256,
      }),
    );
    assert.ok(delivered.latestQuoteId && delivered.latestDeliveryId);
    const base: RepeatRequest = {
      action: "approve",
      requestId: randomUUID(),
      sourceQuoteId: delivered.latestQuoteId,
      sourceDeliveryId: delivered.latestDeliveryId,
      capMinor: pricing === "unpaid" ? 0 : 2000,
      deadline: future(14),
      expiresAt: future(3),
    };
    await assert.rejects(
      approveRepeatOrder(context, owner, sourceId, base),
      /accepted delivery/,
    );
    await buyerPrivateJob(
      context,
      owner.workspaceId,
      sourceId,
      {
        operation: "accept_delivery",
        body: { deliveryId: delivered.latestDeliveryId, sha256 },
        requestId: randomUUID(),
        expectedVersion: delivered.version,
      },
      verifyOwner,
    );
    return { sourceId, base };
  };
  const { sourceId, base } = await acceptedOriginal("paid");
  const make = async (options: Partial<RepeatRequest> = {}) => {
    const input = { ...base, requestId: randomUUID(), ...options };
    const jobId = await approveRepeatOrder(context, owner, sourceId, input);
    const room = await readPrivateJob(context, owner.workspaceId, jobId);
    const approval = (
      await readRepeatOrders(db, owner, sourceId)
    ).approvals.find((a) => a.jobId === jobId)!;
    return { jobId, room, input, approval };
  };
  const connect = async (room: JobRoom) => {
    assert.ok(room.invitationUrl);
    return asSeller(
      context,
      seller(room.jobId, "open", null, {}),
      room.invitationUrl.split("#invite=")[1],
    );
  };
  const lookup = async (id: string) =>
    (await readRepeatOrders(db, owner, sourceId)).approvals.find(
      (a) => a.jobId === id,
    )!;
  const policyEvents = (room: JobRoom) =>
    room.events.filter(
      (e) => e.actor === "policy" && e.kind === "accept_quote",
    );
  await t.test(
    "only the bound owner can read, approve or revoke; extra terms and stale sources are refused",
    async () => {
      const wrongActors: RepeatOwner[] = [
        { ...owner, role: "member" },
        { ...owner, walletId: randomUUID() },
        { ...owner, workspaceId: randomUUID() },
      ];
      for (const actor of wrongActors) {
        await assert.rejects(readRepeatOrders(db, actor, sourceId));
        await assert.rejects(
          approveRepeatOrder(context, actor, sourceId, base),
        );
        await assert.rejects(
          revokeRepeatOrder(db, actor, sourceId, randomUUID()),
        );
      }
      assert.throws(() =>
        repeatAction.parse({ ...base, sellerName: "Other seller" }),
      );
      assert.throws(() => repeatAction.parse({ ...base, capMinor: 2.5 }));
      await assert.rejects(
        make({ sourceDeliveryId: randomUUID() }),
        /accepted job has changed/,
      );
      await assert.rejects(make({ expiresAt: future(-1) }), /future/);
      assert.equal(
        (await readRepeatOrders(db, owner, sourceId)).approvals.length,
        0,
      );
    },
  );
  await t.test(
    "concurrent create retries return one private room and immutable source, terms and cap",
    async () => {
      const [first, retry] = await Promise.all([
        make({ requestId: base.requestId }),
        make({ requestId: base.requestId }),
      ]);
      assert.equal(first.jobId, retry.jobId);
      assert.equal(first.approval.id, retry.approval.id);
      await assert.rejects(
        revokeRepeatOrder(
          db,
          { ...owner, workspaceId: randomUUID() },
          sourceId,
          first.approval.id,
        ),
      );
      await assert.rejects(
        revokeRepeatOrder(
          db,
          { ...owner, walletId: randomUUID() },
          sourceId,
          first.approval.id,
        ),
      );
      assert.equal((await lookup(first.jobId)).state, "waiting");
      assert.equal(
        (await readRepeatOrders(db, owner, sourceId)).approvals.length,
        1,
      );
      assert.equal(first.room.brief.sourceJobId, sourceId);
      assert.deepEqual(first.room.brief.criteria, brief.criteria);
      assert.equal(first.room.brief.deliverable, brief.deliverable);
      assert.equal(first.room.brief.deadline, base.deadline);
      assert.deepEqual(first.room.recommendedQuote, quote);
      assert.equal(first.approval.expiresAt, base.expiresAt);
      await assert.rejects(
        make({ requestId: base.requestId, capMinor: 2100 }),
        /already used/,
      );
      await assert.rejects(
        db.query(
          "update private_agent_repeat_approvals set seller_key = 'other' where id = $1",
          [first.approval.id],
        ),
        /immutable/,
      );
      await assert.rejects(
        asSeller(
          context,
          impostor(first.jobId, "open", null, {}),
          first.room.invitationUrl!.split("#invite=")[1],
        ),
      );
      assert.equal(
        (await readPrivateJob(context, owner.workspaceId, first.jobId))
          .sellerConnected,
        false,
      );
    },
  );
  await t.test(
    "the original seller commits exactly one in-cap quote under concurrent submissions and retries",
    async () => {
      const { jobId, room, approval, input } = await make();
      const connected = await connect(room);
      const candidates = [1900, 2000].map((amountMinor) =>
        seller(jobId, "quote", connected.version, { ...quote, amountMinor }),
      );
      const results = await Promise.allSettled(
        candidates.map((req) => asSeller(context, req)),
      );
      const winners = results.flatMap((r, index) =>
        r.status === "fulfilled" ? [index] : [],
      );
      assert.equal(winners.length, 1);
      const winner = candidates[winners[0]];
      const replay = await asSeller(context, winner);
      assert.equal(replay.status, "working");
      assert.deepEqual(
        policyEvents(replay).map((e) => e.body),
        [{ quoteId: winner.requestId, policyId: approval.id }],
      );
      const persisted = await lookup(jobId);
      assert.equal(persisted.state, "used");
      assert.equal(persisted.committedMinor, winner.body.amountMinor);
      assert.equal(
        await approveRepeatOrder(context, owner, sourceId, input),
        jobId,
      );
      await assert.rejects(
        revokeRepeatOrder(db, owner, sourceId, approval.id),
        /already accepted/,
      );
    },
  );
  await t.test(
    "over-budget quotes and changed seller terms require an explicit buyer decision",
    async () => {
      for (const exceptional of [
        { ...quote, amountMinor: 2001 },
        { ...quote, terms: "Return a different file." },
      ]) {
        const { jobId, room } = await make();
        const connected = await connect(room);
        const quoted = await asSeller(
          context,
          seller(jobId, "quote", connected.version, exceptional),
        );
        assert.equal(quoted.status, "quoted");
        assert.deepEqual(policyEvents(quoted), []);
        assert.equal((await lookup(jobId)).state, "review");
        const accepted = await buyerPrivateJob(
          context,
          owner.workspaceId,
          jobId,
          {
            operation: "accept_quote",
            body: { quoteId: quoted.latestQuoteId },
            requestId: randomUUID(),
            expectedVersion: quoted.version,
          },
          verifyOwner,
        );
        assert.equal(accepted.status, "working");
        assert.equal((await lookup(jobId)).state, "buyer_accepted");
        assert.equal((await lookup(jobId)).committedMinor, null);
      }
    },
  );
  await t.test(
    "unpaid work accepts a zero quote once and cannot acquire a positive spending limit",
    async () => {
      const original = await acceptedOriginal("unpaid");
      await assert.rejects(
        approveRepeatOrder(context, owner, original.sourceId, {
          ...original.base,
          capMinor: 1,
        }),
        /A\$0 for unpaid/,
      );
      const jobId = await approveRepeatOrder(
        context,
        owner,
        original.sourceId,
        original.base,
      );
      const room = await connect(
        await readPrivateJob(context, owner.workspaceId, jobId),
      );
      const zeroQuote = seller(jobId, "quote", room.version, {
        ...quote,
        amountMinor: 0,
      });
      await asSeller(context, zeroQuote);
      assert.equal(policyEvents(await asSeller(context, zeroQuote)).length, 1);
      const [approval] = (await readRepeatOrders(db, owner, original.sourceId))
        .approvals;
      assert.equal(approval.state, "used");
      assert.equal(approval.committedMinor, 0);
    },
  );
  await t.test(
    "changed scope, deliverable, criteria order or deadline prevents delegated acceptance",
    async () => {
      const changes = [
        { request: "Index 200 records." },
        { deliverable: "A slide deck." },
        { criteria: [...brief.criteria].reverse() },
        { deadline: future(28) },
      ];
      for (const change of changes) {
        const { jobId, room } = await make();
        const connected = await connect(room);
        await db.query(
          "update private_agent_jobs set brief = brief || $2::jsonb where job_id = $1",
          [jobId, JSON.stringify(change)],
        );
        const quoted = await asSeller(
          context,
          seller(jobId, "quote", connected.version, quote),
        );
        assert.equal(quoted.status, "quoted");
        assert.equal((await lookup(jobId)).committedMinor, null);
      }
    },
  );
  await t.test(
    "both expiry and delivery deadline are independently enforced when the seller replies",
    async () => {
      const cutoff = new Date(Date.now() + 1500).toISOString();
      const jobs = await Promise.all([
        make({ expiresAt: cutoff }),
        make({ deadline: cutoff }),
      ]);
      const connected = await Promise.all(jobs.map((j) => connect(j.room)));
      await delay(Math.max(0, Date.parse(cutoff) - Date.now()) + 10);
      for (const [index, room] of connected.entries()) {
        const quoted = await asSeller(
          context,
          seller(room.jobId, "quote", room.version, quote),
        );
        assert.equal(quoted.status, "quoted");
        assert.equal(
          (await lookup(room.jobId)).state,
          index === 0 ? "expired" : "deadline_passed",
        );
      }
    },
  );
  await t.test(
    "revocation survives retries and is atomic against a competing signed quote",
    async () => {
      const first = await make();
      const connected = await connect(first.room);
      await revokeRepeatOrder(db, owner, sourceId, first.approval.id);
      await revokeRepeatOrder(db, owner, sourceId, first.approval.id);
      assert.equal(
        await approveRepeatOrder(context, owner, sourceId, first.input),
        first.jobId,
      );
      const afterRevoke = await asSeller(
        context,
        seller(first.jobId, "quote", connected.version, quote),
      );
      assert.equal(afterRevoke.status, "quoted");
      assert.equal((await lookup(first.jobId)).state, "revoked");
      const raced = await make();
      const next = await connect(raced.room);
      const [submitted] = await Promise.allSettled([
        asSeller(context, seller(next.jobId, "quote", next.version, quote)),
        revokeRepeatOrder(db, owner, sourceId, raced.approval.id),
      ]);
      assert.equal(submitted.status, "fulfilled");
      const grant = await lookup(next.jobId);
      const outcomes = policyEvents(submitted.value).length;
      assert.ok(
        (grant.state === "revoked" &&
          grant.committedMinor === null &&
          outcomes === 0) ||
          (grant.state === "used" &&
            grant.committedMinor === quote.amountMinor &&
            outcomes === 1),
      );
    },
  );
});
