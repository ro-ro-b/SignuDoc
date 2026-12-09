import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { openTestDatabase } from "../db/test-database.ts";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  requireTenantContext,
} from "../dual-tenant/context.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
  signOut,
} from "../dual-workspace/flow.ts";
import { workspaceCookieName } from "../dual-workspace/session.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import { sessionIdFor } from "../dual-workspace/crypto.ts";
import { SESSION_LIMITS } from "../dual-workspace/protocol.ts";
import { createPrivateJob } from "../private-agent-room/store.ts";
import { northlineExampleCsv } from "../agent-reviews/example.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { authorizeWorkspaceMcp, manageWorkspaceMcpGrant } from "./grants.ts";

// Exercise the real management routes, a migrated disposable Postgres and
// Dual's in-memory identity peer. No accounts or grants on a hosted system.
const source = new URL("../../", import.meta.url);
const site = "http://127.0.0.1:3999";
const options = {
  name: "Local test client",
  minutes: 15,
  scopes: ["workspace:read"],
};

test("workspace MCP grants bind a scoped connector to a live owner and installation", async (t) => {
  const env = {
    APP_URL: site,
    DUAL_WORKSPACES: "on",
    DUAL_WORKSPACE_NETWORK: "sandbox",
    DUAL_WORKSPACE_SECRET: "local-fictional-grants-fixture-46-0001",
    DUAL_WORKSPACE_STAND_IN_URL: "http://127.0.0.1:1",
    VERCEL: "0",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const db = await openTestDatabase();
  replaceDbPoolForTests(db);
  const workspaceIds: string[] = [];
  t.after(async () => {
    try {
      await db.query("delete from dual_workspaces where id = any($1::text[])", [
        workspaceIds,
      ]);
    } finally {
      await db.end();
    }
  });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", context);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", source).href, context);
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const routes = await import("../../app/api/workspace/agent-access/route.ts");
  let now = Date.now();
  const nowFn = () => now;
  const peer = new DualStandIn({
    bases: requireTenantContext().workspace.config.bases,
    now: nowFn,
  });
  const seams = { fetch: peer.fetch, now: nowFn, sleep: async () => undefined };
  replaceTenantSeamsForTests(seams);
  t.after(() => replaceTenantSeamsForTests({}));
  const context = requireTenantContext();
  const workspace = context.workspace;
  const cookieName = workspaceCookieName(workspace.config);
  const clientAddress = "fd00::" + randomUUID().slice(0, 4);

  async function owner() {
    const email = `qa-${randomUUID()}@example.test`;
    const organizationName = `Test ${randomUUID().slice(0, 8)}`;
    const start = await startSignup(workspace, null, {
      email,
      organizationName,
      consent: true,
    });
    const token = start.session!.token;
    await confirmEmail(workspace, token, {
      code: peer.latestCode(email, "confirm"),
    });
    const result = await createOrganization(workspace, token, {
      confirm: true,
      organizationName,
    });
    assert.equal(result.view.step, "active");
    const id = result.session!.row.workspaceId!;
    workspaceIds.push(id);
    return { id, token };
  }
  function management(
    cookie: string | null,
    body?: Record<string, unknown>,
    origin = site,
  ) {
    const request = new Request(site + "/api/workspace/agent-access", {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": clientAddress,
        ...(cookie ? { cookie: `${cookieName}=${cookie}` } : {}),
        origin,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return body ? routes.POST(request) : routes.GET(request);
  }
  function agent(
    token?: string,
    url = site + "/api/mcp",
    extra: Record<string, string> = {},
  ) {
    return new Request(url, {
      method: "POST",
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...extra,
      },
    });
  }
  function createBody(ownerId: string, patch: Record<string, unknown> = {}) {
    return {
      action: "create",
      id: randomUUID(),
      expectedWorkspace: ownerId,
      ...options,
      ...patch,
    };
  }
  async function issue(
    sender: Awaited<ReturnType<typeof owner>>,
    patch: Record<string, unknown> = {},
  ) {
    const body = createBody(sender.id, patch);
    const response = await management(sender.token, body);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control")!, /no-store/);
    const { token, grant } = await response.json();
    assert.match(token, /^sdoc_mcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(grant.id, body.id);
    return { token: token as string, id: body.id, body };
  }
  const sender = await owner();
  const other = await owner();
  const grant = await issue(sender);
  const revoke = {
    action: "revoke",
    id: grant.id,
    expectedWorkspace: sender.id,
  };

  await t.test(
    "a read-only agent receives only its buyer’s open jobs and can page through deadlines",
    async () => {
      const { createPrivateJob } =
        await import("../private-agent-room/store.ts");
      async function seed(workspaceId: string, deadline: string) {
        const jobId = randomUUID();
        await createPrivateJob(context, {
          jobId,
          workspaceId,
          requesterName: "Owner",
          sellerName: "Invited reviewer",
          sellerEmail: "reviewer@example.test",
          title: "Review output",
          request: "Check the export",
          deliverable: "Review notes",
          criteria: ["Reference every finding"],
          deadline,
          pricing: "unpaid",
        });
        return jobId;
      }
      const early = await seed(sender.id, "2026-01-01");
      const late = await seed(sender.id, "2026-01-02");
      await seed(other.id, "2025-01-01");
      const endpoint = await import("../../app/api/mcp/route.ts");
      const client = new Client({ name: "fixture-queue", version: "1" });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("/api/mcp", site), {
            requestInit: {
              headers: { authorization: "Bearer " + grant.token },
            },
            fetch: (input, init) => endpoint.POST(new Request(input, init)),
          }),
        );
        async function page(offset: number) {
          const result = CallToolResultSchema.parse(
            await client.callTool({
              name: "get_agent_work_queue",
              arguments: { view: "deadlines", limit: 1, offset },
            }),
          );
          assert.ok(!result.isError);
          return result.structuredContent as {
            workspaceId: string;
            total: number;
            nextOffset: number | null;
            jobs: { jobId: string; roomUrl: string }[];
          };
        }
        const first = await page(0);
        assert.equal(first.workspaceId, sender.id);
        assert.equal(first.total, 2);
        assert.equal(first.nextOffset, 1);
        assert.equal(first.jobs[0]?.jobId, early);
        assert.equal(first.jobs[0]?.roomUrl, site + "/agent-jobs/" + early);
        assert.ok(!JSON.stringify(first).includes("reviewer@example.test"));
        const second = await page(1);
        assert.equal(second.jobs[0]?.jobId, late);
        assert.equal(second.nextOffset, null);
      } finally {
        await client.close();
      }
    },
  );

  await t.test(
    "a client on the combined HTTP route can create and read one draft, then loses access on revocation",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "signudoc-mcp-draft-"));
      const { createStorageService } = await import("../services/storage.ts");
      const storage = createStorageService({
        env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: dir },
      });
      replaceTenantSeamsForTests({ ...seams, storage: () => storage });
      const delegated = await issue(sender, {
        scopes: ["workspace:read", "agreements:prepare"],
      });
      const endpoint = await import("../../app/api/mcp/route.ts");
      const client = new Client({ name: "fixture-sender", version: "1" });
      const call = async (params: Parameters<typeof client.callTool>[0]) =>
        CallToolResultSchema.parse(await client.callTool(params));
      let agreementId: string | undefined;
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL("/api/mcp", site), {
            requestInit: {
              headers: { authorization: "Bearer " + delegated.token },
            },
            fetch: (input, init) => endpoint.POST(new Request(input, init)),
          }),
        );
        assert.ok(
          (await client.listTools()).tools.some(
            (tool) => tool.name === "create_agreement_draft",
          ),
        );
        const identity = await call({
          name: "get_connection_identity",
          arguments: {},
        });
        assert.equal(identity.structuredContent?.workspaceId, sender.id);
        const doc = await PDFDocument.create();
        doc.addPage();
        const args = {
          requestId: randomUUID(),
          title: "Fixture quote",
          filename: "quote.pdf",
          pdfBase64: Buffer.from(await doc.save()).toString("base64"),
          guests: [{ name: "Fixture Guest", email: "guest@example.test" }],
        };
        const draft = await call({
          name: "create_agreement_draft",
          arguments: args,
        });
        assert.ok(!draft.isError, JSON.stringify(draft.content));
        agreementId = String(draft.structuredContent?.agreementId);
        const again = await call({
          name: "create_agreement_draft",
          arguments: args,
        });
        assert.equal(again.structuredContent?.agreementId, agreementId);
        assert.equal(again.structuredContent?.replayed, true);
        const read = () =>
          call({
            name: "get_workspace_agreement",
            arguments: { agreementId },
          });
        const visible = await read();
        assert.ok(!visible.isError, JSON.stringify(visible.content));
        const reviewed = await call({
          name: "review_agreement_network_actions",
          arguments: { agreementId },
        });
        assert.ok(!reviewed.isError, JSON.stringify(reviewed.content));
        const review = reviewed.structuredContent?.review;
        assert.ok(review && typeof review === "object" && "digest" in review);
        const write = await call({
          name: "record_agreement",
          arguments: {
            agreementId,
            requestId: randomUUID(),
            reviewDigest: review.digest,
            confirm: true,
          },
        });
        assert.equal(write.isError, true);
        assert.equal(write.structuredContent?.code, "forbidden");
        assert.equal(
          (
            await management(sender.token, {
              action: "revoke",
              id: delegated.id,
              expectedWorkspace: sender.id,
            })
          ).status,
          200,
        );
        assert.equal((await read()).isError, true);
      } finally {
        await client.close();
        if (agreementId)
          await db.query(
            "delete from envelopes where id=$1 and workspace_id=$2",
            [agreementId, sender.id],
          );
        replaceTenantSeamsForTests(seams);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  await t.test(
    "only the owner can issue and revoke, from the site's own JSON route",
    async () => {
      assert.equal((await management(null, revoke)).status, 401);
      assert.equal(
        (await management(sender.token, revoke, "https://unrelated.example"))
          .status,
        404,
      );
      assert.equal((await management(other.token, revoke)).status, 409);
      assert.equal(
        (
          await management(other.token, {
            ...revoke,
            expectedWorkspace: other.id,
          })
        ).status,
        404,
      );
      assert.deepEqual(
        (await (await management(other.token)).json()).grants,
        [],
      );
      assert.equal(
        (
          await management(
            sender.token,
            createBody(sender.id, { scopes: ["unknown"] }),
          )
        ).status,
        400,
      );
      assert.equal(
        (await management(sender.token, createBody(sender.id, { minutes: 61 })))
          .status,
        400,
      );
      const sessionId = sessionIdFor(other.token);
      await db.query(
        "update dual_workspace_sessions set role='member',wallet_id=$2,workspace_id=$3,access_org_id=(select organization_id from dual_workspaces where id=$3) where id=$1",
        [sessionId, "fictional-member-wallet", sender.id],
      );
      assert.equal(
        (await management(other.token, createBody(sender.id))).status,
        403,
      );
      assert.equal((await management(other.token, revoke)).status, 403);
    },
  );

  await t.test(
    "the API accepts the selected long durations but never outlives its owner session",
    async () => {
      const longGrantOwner = await owner();
      const oneDay = await issue(longGrantOwner, { minutes: 1_440 });
      const oneWeek = await issue(longGrantOwner, { minutes: 10_080 });
      const {
        rows: [expiry],
      } = await db.query(
        `select
          (select expires_at from dual_workspace_mcp_grants where id=$1) as day,
          (select expires_at from dual_workspace_mcp_grants where id=$2) as week,
          (select expires_at from dual_workspace_sessions where id=$3) as session`,
        [oneDay.id, oneWeek.id, sessionIdFor(longGrantOwner.token)],
      );
      assert.equal(expiry.day, now + 24 * 60 * 60_000);
      assert.equal(expiry.week, expiry.session);
      assert.equal(expiry.week, now + SESSION_LIMITS.activeMs);
      assert.equal(
        (await management(longGrantOwner.token, oneDay.body)).status,
        409,
      );
    },
  );

  await t.test(
    "a token is returned once, only its digest is stored, and browser cookies cannot authenticate MCP",
    async () => {
      assert.equal((await management(sender.token, grant.body)).status, 409);
      const summary = await (await management(sender.token)).json();
      assert.deepEqual(Object.keys(summary.grants[0]).sort(), [
        "expiresAt",
        "id",
        "name",
        "scopes",
      ]);
      const {
        rows: [stored],
      } = await db.query(
        "select * from dual_workspace_mcp_grants where id=$1",
        [grant.id],
      );
      assert.equal(stored.token_hash, hashOpaqueToken(grant.token));
      assert.equal(stored.session_id, sessionIdFor(sender.token));
      assert.ok(
        !JSON.stringify(stored).includes(grant.token) &&
          !JSON.stringify(stored).includes(sender.token),
      );
      await assert.rejects(
        authorizeWorkspaceMcp(agent(sender.token), "workspace:read"),
        { status: 401 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(undefined, undefined, {
            cookie: `${cookieName}=${sender.token}`,
          }),
          "workspace:read",
        ),
        { status: 401 },
      );
      assert.equal((await management(grant.token)).status, 401);
    },
  );

  await t.test(
    "checks the live owner and exact scope, origin, network and workspace on every call",
    async () => {
      const baseline = peer.requests.length;
      now += 2 * 60_000;
      const { presence } = await authorizeWorkspaceMcp(
        agent(grant.token),
        "workspace:read",
      );
      assert.equal(presence.workspace.id, sender.id);
      assert.ok(!("token" in presence.session));
      assert.ok(
        peer.requests
          .slice(baseline)
          .some((r) => r.method === "GET" && r.path.endsWith("/wallets/me")),
      );
      assert.ok(
        peer.requests
          .slice(baseline)
          .some(
            (r) =>
              r.method === "GET" &&
              r.path.endsWith(
                "/organizations/" + presence.workspace.organizationId,
              ),
          ),
      );
      const request = new Request(site + "/api/workspace/agent-access", {
        method: "POST",
        headers: { origin: site },
      });
      const browser = await senderPresence(context, sender.token);
      await assert.rejects(
        manageWorkspaceMcpGrant(
          request,
          context,
          browser,
          createBody(sender.id),
        ),
        { status: 403 },
      );
      await assert.rejects(
        manageWorkspaceMcpGrant(
          request,
          context,
          presence,
          createBody(sender.id),
        ),
        { status: 403 },
      );
      const reads = peer.requests.length;
      await assert.rejects(
        authorizeWorkspaceMcp(agent(grant.token), "workspace:operate"),
        { status: 403 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(grant.token, site + "/api/mcp?extra=1"),
          "workspace:read",
        ),
        { status: 403 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(grant.token, "http://localhost:3999/api/mcp"),
          "workspace:read",
        ),
        { status: 403 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(grant.token, undefined, { host: "unrelated.example" }),
          "workspace:read",
        ),
        { status: 403 },
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          agent(grant.token, undefined, {
            origin: "https://unrelated.example",
          }),
          "workspace:read",
        ),
        { status: 403 },
      );
      await db.query(
        "update dual_workspace_mcp_grants set network='mainnet' where id=$1",
        [grant.id],
      );
      await assert.rejects(
        authorizeWorkspaceMcp(agent(grant.token), "workspace:read"),
        { status: 401 },
      );
      await db.query(
        "update dual_workspace_mcp_grants set network='sandbox',workspace_id=$2 where id=$1",
        [grant.id, other.id],
      );
      await assert.rejects(
        authorizeWorkspaceMcp(agent(grant.token), "workspace:read"),
        { status: 401 },
      );
      await db.query(
        "update dual_workspace_mcp_grants set workspace_id=$2 where id=$1",
        [grant.id, sender.id],
      );
      assert.equal(peer.requests.length, reads);
      const wrongOwner: typeof fetch = async (input, init) => {
        const result = await peer.fetch(input, init);
        if (
          !new Request(input, init).url.endsWith(
            "/organizations/" + presence.workspace.organizationId,
          )
        )
          return result;
        return Response.json({
          ...(await result.json()),
          owner_id: "aaaaaaaaaaaaaaaaaaaaaaaa",
        });
      };
      replaceTenantSeamsForTests({ ...seams, fetch: wrongOwner });
      try {
        await assert.rejects(
          authorizeWorkspaceMcp(agent(grant.token), "workspace:read"),
          /confirm ownership/,
        );
      } finally {
        replaceTenantSeamsForTests(seams);
      }
    },
  );

  await t.test(
    "revocation also stops a call in flight while its owner is being checked",
    async () => {
      let revoked = false;
      const revokeDuringRead: typeof fetch = async (input, init) => {
        const result = await peer.fetch(input, init);
        if (!revoked && new Request(input, init).url.endsWith("/wallets/me")) {
          revoked = true;
          assert.equal((await management(sender.token, revoke)).status, 200);
        }
        return result;
      };
      replaceTenantSeamsForTests({ ...seams, fetch: revokeDuringRead });
      try {
        await assert.rejects(
          authorizeWorkspaceMcp(agent(grant.token), "workspace:read"),
          { status: 401 },
        );
        assert.ok(revoked);
        assert.equal((await management(sender.token, revoke)).status, 200);
      } finally {
        replaceTenantSeamsForTests(seams);
      }
      assert.deepEqual(
        (await (await management(sender.token)).json()).grants,
        [],
      );
    },
  );

  await t.test(
    "grant expiry, browser idle timeout and signing out all end access",
    async () => {
      const short = await issue(sender);
      now += 15 * 60_000;
      await assert.rejects(
        authorizeWorkspaceMcp(agent(short.token), "workspace:read"),
        { status: 401 },
      );
      const valid = await issue(sender, {
        scopes: ["agreements:prepare", "workspace:operate"],
      });
      await authorizeWorkspaceMcp(agent(valid.token), "agreements:prepare");
      await authorizeWorkspaceMcp(agent(valid.token), "workspace:operate");
      await assert.rejects(
        authorizeWorkspaceMcp(agent(valid.token), "workspace:read"),
        { status: 403 },
      );
      const sessionId = sessionIdFor(sender.token);
      const beforeIdle = now - SESSION_LIMITS.idleMs + 1;
      await db.query(
        "update dual_workspace_sessions set last_seen_at=$2 where id=$1",
        [sessionId, beforeIdle],
      );
      await authorizeWorkspaceMcp(agent(valid.token), "workspace:operate");
      const {
        rows: [session],
      } = await db.query(
        "select last_seen_at from dual_workspace_sessions where id=$1",
        [sessionId],
      );
      assert.equal(session.last_seen_at, beforeIdle);
      now += 1;
      await assert.rejects(
        authorizeWorkspaceMcp(agent(valid.token), "workspace:operate"),
        { status: 401 },
      );
      await db.query(
        "update dual_workspace_sessions set last_seen_at=$2 where id=$1",
        [sessionId, now],
      );
      await signOut(workspace, sender.token);
      await assert.rejects(
        authorizeWorkspaceMcp(agent(valid.token), "workspace:operate"),
        { status: 401 },
      );
      assert.equal(
        (
          await db.query(
            "select 1 from dual_workspace_mcp_grants where session_id=$1",
            [sessionId],
          )
        ).rowCount,
        0,
      );
    },
  );

  await t.test(
    "a Mainnet owner grant is installation-bound, uses the same durations, and cannot create a fee approval",
    async () => {
      const previousNetwork = process.env.DUAL_WORKSPACE_NETWORK;
      const previousApp = process.env.SIGNUDOC_APP;
      process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
      process.env.SIGNUDOC_APP = "agents";
      try {
        const mainnetContext = requireTenantContext();
        const mainnetPeer = new DualStandIn({
          bases: mainnetContext.workspace.config.bases,
          now: nowFn,
        });
        replaceTenantSeamsForTests({
          fetch: mainnetPeer.fetch,
          now: nowFn,
          sleep: async () => undefined,
        });
        const mainnetWorkspace = requireTenantContext().workspace;
        const email = `mainnet-${randomUUID()}@example.test`;
        const organizationName = `Mainnet ${randomUUID().slice(0, 8)}`;
        const started = await startSignup(mainnetWorkspace, null, {
          email,
          organizationName,
          consent: true,
        });
        const ownerToken = started.session!.token;
        await confirmEmail(mainnetWorkspace, ownerToken, {
          code: mainnetPeer.latestCode(email, "confirm"),
        });
        const created = await createOrganization(mainnetWorkspace, ownerToken, {
          confirm: true,
          organizationName,
        });
        assert.equal(created.view.step, "active");
        const workspaceId = created.session!.row.workspaceId!;
        workspaceIds.push(workspaceId);
        const mainnetBody = {
          action: "create" as const,
          id: randomUUID(),
          expectedWorkspace: workspaceId,
          name: "Mainnet fixture",
          scopes: ["workspace:read"] as const,
          minutes: 1_440 as const,
        };
        const response = await routes.POST(
          new Request(site + "/api/workspace/agent-access", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: site,
              cookie: `${workspaceCookieName(mainnetWorkspace.config)}=${ownerToken}`,
            },
            body: JSON.stringify(mainnetBody),
          }),
        );
        assert.equal(response.status, 200);
        const grant = (await response.json()) as {
          token: string;
          grant: { expiresAt: number };
        };
        assert.equal(grant.grant.expiresAt, now + 24 * 60 * 60_000);
        await authorizeWorkspaceMcp(agent(grant.token), "workspace:read");
        const jobId = randomUUID();
        await createPrivateJob(requireTenantContext(), {
          jobId,
          workspaceId,
          requesterName: "Example buyer",
          sellerName: "Example reviewer",
          sellerEmail: "reviewer@example.test",
          title: "Check delivery notes",
          request: "Check the delivery notes against the agreed records.",
          deliverable: "Review findings",
          criteria: ["Cite the source for each finding"],
          deadline: "2030-06-30",
          pricing: "unpaid",
        });
        const endpoint = await import("../../app/api/mcp/route.ts");
        const client = new Client({ name: "Mainnet Agents fixture", version: "1" });
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL("/api/mcp", site), {
              requestInit: { headers: { authorization: "Bearer " + grant.token } },
              fetch: (input, init) => endpoint.POST(new Request(input, init)),
            }),
          );
          async function call(name: string, args: Record<string, unknown> = {}) {
            return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
          }
          const identity = await call("get_connection_identity");
          assert.equal(identity.structuredContent?.network, "mainnet");
          assert.equal(identity.structuredContent?.workspaceId, workspaceId);
          const queue = await call("get_agent_work_queue");
          assert.equal(queue.isError, undefined);
          assert.equal(queue.structuredContent?.workspaceId, workspaceId);
          const jobs = queue.structuredContent?.jobs as { jobId: string }[];
          assert.deepEqual(jobs.map((job) => job.jobId), [jobId]);
          const work = await call("preview_work_plan", {
            plan: {
              name: "Check delivery",
              question: "Was a signed receipt supplied?",
              checks: [{ id: "receipt", label: "Signed receipt", kind: "present" }],
            },
            facts: [{ checkId: "receipt", value: "Present", source: "Example delivery page 1" }],
          });
          assert.equal(work.isError, undefined);
          const freight = await call("preview_freight_review", {
            ...northlineExampleCsv,
            carrier: "Example freight",
          });
          assert.equal(freight.isError, undefined);
          assert.equal(freight.structuredContent?.currency, "AUD");
          const verify = await call("verify_agent_delivery", {
            jobId,
            deliveryId: randomUUID(),
          });
          assert.equal(verify.isError, true);
          assert.equal(verify.structuredContent?.code, "not_found");
        } finally {
          await client.close();
        }
        const feeReviews = await db.query(
          "select 1 from signudoc_mainnet_operation_fee_reviews where workspace_id=$1",
          [workspaceId],
        );
        assert.equal(feeReviews.rowCount, 0);

        // The same origin and token cannot cross the pinned network boundary.
        process.env.DUAL_WORKSPACE_NETWORK = "sandbox";
        await assert.rejects(
          authorizeWorkspaceMcp(agent(grant.token), "workspace:read"),
          { status: 401 },
        );
        process.env.DUAL_WORKSPACE_NETWORK = "mainnet";
      } finally {
        if (previousApp === undefined) delete process.env.SIGNUDOC_APP;
        else process.env.SIGNUDOC_APP = previousApp;
        if (previousNetwork === undefined)
          delete process.env.DUAL_WORKSPACE_NETWORK;
        else process.env.DUAL_WORKSPACE_NETWORK = previousNetwork;
        replaceTenantSeamsForTests(seams);
      }
    },
  );
});
