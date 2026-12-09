import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { PDFDocument } from "pdf-lib";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { parseDocuSignTemplate } from "../docusign-import/model.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  replaceTenantSeamsForTests,
  requireTenantContext,
} from "../dual-tenant/context.ts";
import { createTenantDraft } from "../dual-tenant/draft.ts";
import { saveTenantTemplate } from "../dual-tenant/templates.ts";
import { sessionIdFor } from "../dual-workspace/crypto.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { workspaceCookieName } from "../dual-workspace/session.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import { manageWorkspaceMcpGrant } from "../product-mcp/grants.ts";
import {
  beginWorkspaceMcpOAuth,
  consentWorkspaceMcpOAuth,
  redeemWorkspaceMcpOAuth,
  registerWorkspaceMcpOAuthClient,
} from "../product-mcp/oauth.ts";
import { createStorageService } from "../services/storage.ts";

test("workspace owners assign a private template once and only the selected connection can prepare its unsent draft", async (t) => {
  const site = "http://127.0.0.1:3999";
  const network =
    process.env.DUAL_WORKSPACE_NETWORK === "mainnet" ? "mainnet" : "sandbox";
  const env = {
    APP_URL: site,
    DUAL_WORKSPACES: "on",
    DUAL_WORKSPACE_NETWORK: network,
    DUAL_WORKSPACE_SECRET: "local-fictional-agent-draft-request-test-1127",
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
  const path = "/api/workspace/agent-draft-requests";
  const source = new URL("../../", import.meta.url);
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
  const routes =
    await import("../../app/api/workspace/agent-draft-requests/route.ts");
  const combined = await import("../../app/api/mcp/route.ts");
  const connected = await import("../../app/api/mcp/connect/route.ts");
  if (network === "mainnet") {
    const { proxy } = await import("../../proxy.ts");
    const { NextRequest } = await import("next/server");
    for (const method of ["GET", "POST"]) {
      const response = await proxy(new NextRequest(site + path, { method }));
      assert.equal(response.headers.get("x-middleware-next"), "1");
    }
    const missing = await proxy(new NextRequest(site + path + "/unknown"));
    assert.equal(missing.status, 404);
  }

  const db = await openTestDatabase();
  replaceDbPoolForTests(db);
  const storageDir = await mkdtemp(
    join(tmpdir(), "signudoc-template-draft-request-test-"),
  );
  const workspaceIds: string[] = [];
  const oauthClientIds: string[] = [];
  t.after(async () => {
    try {
      await db.query(
        "delete from dual_workspace_mcp_oauth_requests where client_id=any($1::uuid[])",
        [oauthClientIds],
      );
      await db.query(
        "delete from dual_workspace_mcp_oauth_clients where id=any($1::uuid[])",
        [oauthClientIds],
      );
      await db.query(
        "delete from envelopes where workspace_id=any($1::text[])",
        [workspaceIds],
      );
      await db.query("delete from dual_workspaces where id=any($1::text[])", [
        workspaceIds,
      ]);
    } finally {
      await db.end();
      await rm(storageDir, { force: true, recursive: true });
      replaceTenantSeamsForTests({});
    }
  });
  const storage = createStorageService({
    env: { STORAGE_DRIVER: "local", STORAGE_LOCAL_DIR: storageDir },
  });
  let onDraftUpload: (() => Promise<void>) | undefined;
  let mailCalls = 0;
  const peer = new DualStandIn({
    bases: requireTenantContext().workspace.config.bases,
    network,
  });
  replaceTenantSeamsForTests({
    fetch: peer.fetch,
    sleep: async () => undefined,
    storage: () => ({
      ...storage,
      putObject: async (input) => {
        const written = await storage.putObject(input);
        await onDraftUpload?.();
        return written;
      },
    }),
    email: () => ({
      send: async () => {
        mailCalls++;
        throw new Error("A draft request must never send mail");
      },
      sendBatch: async () => {
        mailCalls++;
        throw new Error("A draft request must never send mail");
      },
    }),
  });
  const context = requireTenantContext();
  const workspace = context.workspace;
  const cookieName = workspaceCookieName(workspace.config);
  async function owner() {
    const email = `owner-${randomUUID()}@example.test`;
    const organizationName = `Private test ${randomUUID().slice(0, 8)}`;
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
    const id = result.session!.row.workspaceId!;
    assert.equal(result.view.step, "active");
    workspaceIds.push(id);
    return { id, token, presence: await senderPresence(context, token) };
  }
  const sender = await owner();
  const other = await owner();
  const recipient = (name: string) => ({
    name,
    email: `${name.toLowerCase()}@example.test`,
  });
  const guests = [recipient("Buyer"), recipient("Supplier")];
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Fictional test work order");
  const pdfBytes = Buffer.from(await pdf.save());
  const sourceDraft = await createTenantDraft(context, sender.presence, {
    title: "Fixture original",
    filename: "work-order.pdf",
    guests: [recipient("OriginalBuyer"), recipient("OriginalSupplier")],
    pdf: pdfBytes,
  });
  const template = await saveTenantTemplate(
    context,
    sender.presence,
    sourceDraft.envelopeId,
    {
      name: "Fixture work order",
      roleNames: ["Buyer", "Supplier"],
    },
  );
  async function issue(who: typeof sender, name: string, scopes: string[]) {
    const result = await manageWorkspaceMcpGrant(
      new Request(site + "/api/workspace/agent-access", {
        method: "POST",
        headers: { cookie: `${cookieName}=${who.token}`, origin: site },
      }),
      context,
      who.presence,
      {
        action: "create",
        id: randomUUID(),
        expectedWorkspace: who.id,
        minutes: 15,
        name,
        scopes,
      },
    );
    assert.ok("grant" in result && result.grant && result.token);
    return { id: result.grant.id, token: result.token };
  }
  const selected = await issue(sender, "Fictional preparer", [
    "agreements:prepare",
  ]);
  const unassigned = await issue(sender, "Another preparer", [
    "agreements:prepare",
  ]);
  const readOnly = await issue(sender, "Reader", ["workspace:read"]);
  const outside = await issue(other, "Other workspace", ["agreements:prepare"]);
  const oauth = await registerWorkspaceMcpOAuthClient({
    client_name: "Fictional OAuth agent",
    redirect_uris: ["http://127.0.0.1:43111/callback"],
    token_endpoint_auth_method: "none",
  });
  oauthClientIds.push(oauth.client_id);
  const codeVerifier = randomBytes(32).toString("base64url");
  const oauthParams = {
    client_id: oauth.client_id,
    redirect_uri: "http://127.0.0.1:43111/callback",
    resource: site + "/api/mcp/connect",
  };
  const started = await beginWorkspaceMcpOAuth(
    new URLSearchParams({
      ...oauthParams,
      response_type: "code",
      state: randomUUID(),
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(codeVerifier)
        .digest("base64url"),
      scope: "workspace:read agreements:prepare",
    }).toString(),
  );
  const consent = await consentWorkspaceMcpOAuth(
    new Request(site + "/api/mcp-oauth/consent", {
      method: "POST",
      headers: { origin: site, cookie: `${cookieName}=${sender.token}` },
    }),
    context,
    sender.presence,
    {
      query: new URL(started).searchParams.toString(),
      expectedWorkspace: sender.id,
      approve: true,
      minutes: 15,
      scopes: ["workspace:read", "agreements:prepare"],
    },
  );
  const native = await redeemWorkspaceMcpOAuth(
    new URLSearchParams({
      ...oauthParams,
      grant_type: "authorization_code",
      code: new URL(consent.redirectUrl).searchParams.get("code")!,
      code_verifier: codeVerifier,
    }),
  );

  function web(token: string | null, body?: object, query = "", origin = site) {
    const request = new Request(site + path + query, {
      method: body ? "POST" : "GET",
      headers: {
        ...(token ? { cookie: `${cookieName}=${token}` } : {}),
        "content-type": "application/json",
        "x-forwarded-for": "fd00::4213",
        origin,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return body ? routes.POST(request) : routes.GET(request);
  }
  async function agent(token: string, native = false) {
    const client = new Client({
      name: "fictional-template-agent",
      version: "1",
    });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL(native ? "/api/mcp/connect" : "/api/mcp", site),
        {
          requestInit: { headers: { authorization: "Bearer " + token } },
          fetch: (input, init) =>
            (native ? connected : combined).POST(new Request(input, init)),
        },
      ),
    );
    t.after(() => client.close());
    const call = async (step: Parameters<typeof client.callTool>[0]) =>
      CallToolResultSchema.parse(await client.callTool(step));
    return {
      list: (watchTemplateId?: string) =>
        call({
          name: "list_agent_draft_requests",
          arguments: { watchTemplateId },
        }),
      fulfil: (requestId: string, extra: object = {}) =>
        call({
          name: "fulfil_agent_draft_request",
          arguments: { requestId, ...extra },
        }),
    };
  }
  const chosenAgent = await agent(selected.token);
  const unassignedAgent = await agent(unassigned.token);
  const outsideAgent = await agent(outside.token);
  const reader = await agent(readOnly.token);
  const nativeAgent = await agent(native.access_token, true);
  const nativeWriteOffset = peer.requests.length;
  const queued = {
    expectedWorkspace: sender.id,
    requestId: randomUUID(),
    templateId: template.id,
    grantId: selected.id,
    title: "Assigned work order",
    guests,
    note: "Prepare for review",
  };
  const pickResponse = await web(
    sender.token,
    undefined,
    `?templateId=${template.id}`,
  );
  assert.equal(pickResponse.status, 200);
  assert.match(pickResponse.headers.get("cache-control")!, /no-store/);
  const picks = await pickResponse.json();
  assert.equal(picks.workspaceId, sender.id);
  const nativeGrant = picks.grants.find(
    (grant: { name: string }) => grant.name === "Fictional OAuth agent",
  );
  assert.ok(nativeGrant);
  assert.deepEqual(
    picks.grants.map((item: { id: string }) => item.id).sort(),
    [selected.id, unassigned.id, nativeGrant.id].sort(),
  );
  assert.deepEqual(Object.keys(picks.grants[0]).sort(), [
    "expiresAt",
    "id",
    "name",
    "pickupReadyUntil",
  ]);
  assert.equal(picks.grants[0].pickupReadyUntil, null);
  assert.deepEqual(picks.savedChoices, []);
  assert.equal(
    (await web(sender.token, { ...queued, requirePickup: true })).status,
    409,
  );
  assert.equal((await outsideAgent.list(template.id)).isError, true);
  assert.equal((await reader.list(template.id)).isError, true);
  const watching = (await chosenAgent.list(template.id)).structuredContent;
  assert.equal(watching?.grantId, selected.id);
  assert.equal(watching?.templateId, template.id);
  assert.ok(Number(watching?.pickupReadyUntil) > context.now());
  const ready = await (
    await web(sender.token, undefined, `?templateId=${template.id}`)
  ).json();
  assert.equal(ready.pickups.length, 1);
  assert.equal(ready.pickups[0].grantId, selected.id);
  assert.equal(
    (
      await web(sender.token, {
        ...queued,
        requirePickup: true,
        expectedTemplateSha256: "f".repeat(64),
      })
    ).status,
    409,
  );
  assert.equal((await web(null)).ok, false);
  assert.equal(
    (await web(sender.token, undefined, "?unexpected=1")).status,
    400,
  );
  assert.equal(
    (await web(sender.token, queued, "", "https://other.example.test")).ok,
    false,
  );
  assert.equal(
    (await web(sender.token, { ...queued, grantId: outside.id })).status,
    403,
  );
  assert.equal(
    (await web(sender.token, { ...queued, grantId: readOnly.id })).status,
    403,
  );
  assert.equal(
    (await web(sender.token, { ...queued, guests: [guests[0]] })).status,
    400,
  );
  const [posted, duplicate] = await Promise.all([
    web(sender.token, queued),
    web(sender.token, queued),
  ]);
  assert.equal(posted.status, 200);
  assert.equal(duplicate.status, 200);
  const pending = (await posted.json()).request;
  assert.deepEqual((await duplicate.json()).request, pending);
  assert.equal(pending.status, "pending");
  assert.equal(pending.grantName, "Fictional preparer");
  assert.equal(
    (await web(sender.token, { ...queued, title: "Other terms" })).status,
    409,
  );
  assert.deepEqual(
    (
      await (
        await web(other.token, undefined, `?templateId=${template.id}`)
      ).json()
    ).requests,
    [],
  );
  await db.query(
    "update dual_workspace_sessions set role='member',wallet_id=$2,workspace_id=$3,access_org_id=$4 where id=$1",
    [
      sessionIdFor(other.token),
      "fictional-member-wallet",
      sender.id,
      sender.presence.workspace.organizationId,
    ],
  );
  assert.equal((await web(other.token)).status, 403);
  assert.equal((await web(other.token, queued)).status, 403);
  assert.deepEqual((await chosenAgent.list()).structuredContent?.requests, [
    pending,
  ]);
  assert.deepEqual(
    (await unassignedAgent.list()).structuredContent?.requests,
    [],
  );
  assert.deepEqual((await nativeAgent.list()).structuredContent?.requests, []);
  assert.equal((await outsideAgent.fulfil(queued.requestId)).isError, true);
  assert.equal((await unassignedAgent.fulfil(queued.requestId)).isError, true);
  assert.equal((await reader.list()).isError, true);
  assert.equal(
    (
      await chosenAgent.fulfil(queued.requestId, {
        title: "Changed",
        agentName: "Forged",
      })
    ).isError,
    true,
  );
  assert.equal(
    (await chosenAgent.fulfil(queued.requestId, { guests })).isError,
    true,
  );

  const concurrent = await Promise.all([
    chosenAgent.fulfil(queued.requestId),
    chosenAgent.fulfil(queued.requestId),
  ]);
  assert.deepEqual(
    concurrent[0].structuredContent,
    concurrent[1].structuredContent,
  );
  assert.equal(concurrent[0].isError, undefined);
  const fulfilled = concurrent[0].structuredContent?.request as typeof pending;
  assert.equal(fulfilled.status, "fulfilled");
  assert.equal(fulfilled.templateSha256, pending.templateSha256);
  assert.ok(fulfilled.envelopeId);
  assert.equal(
    concurrent[0].structuredContent?.reviewUrl,
    site + fulfilled.redirectPath,
  );
  assert.deepEqual(
    (await (await web(sender.token, queued)).json()).request,
    fulfilled,
  );
  assert.deepEqual((await chosenAgent.list()).structuredContent?.requests, []);
  const repeated = await (await web(sender.token)).json();
  assert.deepEqual(
    repeated.savedChoices.map((c: { guests: unknown }) => c.guests),
    [guests],
  );
  assert.equal(
    repeated.savedChoices[0].templateSha256,
    fulfilled.templateSha256,
  );
  await db.query(
    "update signers set email='changed@example.test' where envelope_id=$1 and sign_order=1",
    [fulfilled.envelopeId],
  );
  assert.deepEqual((await (await web(sender.token)).json()).savedChoices, []);
  await db.query(
    "update signers set email=$2 where envelope_id=$1 and sign_order=1",
    [fulfilled.envelopeId, guests[0].email],
  );
  const exact = await (
    await web(sender.token, undefined, `?requestId=${queued.requestId}`)
  ).json();
  assert.deepEqual(exact.requests, [fulfilled]);
  assert.deepEqual(exact.savedChoices, []);
  const history = await web(
    sender.token,
    undefined,
    `?envelopeId=${fulfilled.envelopeId}`,
  );
  assert.deepEqual((await history.json()).requests, [fulfilled]);
  const drafts = (
    await db.query(
      "select id,status,source_pdf_key from envelopes where workspace_id=$1 and title=$2",
      [sender.id, queued.title],
    )
  ).rows;
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].id, fulfilled.envelopeId);
  assert.equal(drafts[0].status, "draft");
  assert.deepEqual(
    Buffer.from((await storage.getObject(drafts[0].source_pdf_key)).body),
    pdfBytes,
  );
  const recipients = (
    await db.query(
      "select name,email,status,signing_token_hash from signers where envelope_id=$1 order by sign_order",
      [fulfilled.envelopeId],
    )
  ).rows;
  assert.deepEqual(
    recipients,
    guests.map((guest) => ({
      ...guest,
      status: "pending",
      signing_token_hash: null,
    })),
  );
  assert.deepEqual(
    (
      await db.query("select event from audit_events where envelope_id=$1", [
        fulfilled.envelopeId,
      ])
    ).rows,
    [{ event: "created" }],
  );
  assert.equal(
    (
      await db.query(
        "select 1 from dual_tenant_agreements where envelope_id=$1",
        [fulfilled.envelopeId],
      )
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await db.query(
        "select 1 from dual_tenant_invitations where envelope_id=$1",
        [fulfilled.envelopeId],
      )
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await db.query(
        "select guests from signudoc_agent_draft_requests where request_id=$1",
        [queued.requestId],
      )
    ).rows[0].guests,
    null,
  );

  // The next owner session interaction is a minute later. Its pickup lease
  // has expired, while its original 15-minute draft grant remains valid.
  const wallClock = Date.now;
  t.mock.method(Date, "now", () => wallClock() + 61_000);
  const offline = await (
    await web(sender.token, undefined, `?templateId=${template.id}`)
  ).json();
  assert.deepEqual(offline.pickups, []);
  const oauthIntent = {
    ...queued,
    requestId: randomUUID(),
    grantId: nativeGrant.id,
    title: "OAuth work order",
  };
  assert.equal((await web(sender.token, oauthIntent)).status, 200);
  assert.equal((await chosenAgent.fulfil(oauthIntent.requestId)).isError, true);
  assert.equal((await nativeAgent.list()).isError, undefined);
  const nativeDraft = await nativeAgent.fulfil(oauthIntent.requestId);
  assert.equal(nativeDraft.isError, undefined);
  assert.equal(
    (nativeDraft.structuredContent?.request as typeof pending).grantName,
    "Fictional OAuth agent",
  );

  const stale = {
    ...queued,
    requestId: randomUUID(),
    title: "Stale template work order",
  };
  assert.equal((await web(sender.token, stale)).status, 200);
  await db.query(
    "update dual_tenant_agreement_templates set name = 'Changed after request' where id=$1",
    [template.id],
  );
  const rejected = await chosenAgent.fulfil(stale.requestId);
  assert.equal(rejected.isError, true);
  assert.equal(rejected.structuredContent?.code, "conflict");
  const failed = (
    await (
      await web(sender.token, undefined, `?requestId=${stale.requestId}`)
    ).json()
  ).requests[0];
  assert.equal(failed.status, "failed");
  assert.ok(failed.failureReason);
  assert.deepEqual(
    (await chosenAgent.list(template.id)).structuredContent?.requests,
    [],
  );
  await db.query(
    "update signudoc_agent_draft_pickups set ready_until=$1 where grant_id=$2",
    [context.now() - 1, selected.id],
  );
  assert.equal(
    (
      await web(sender.token, {
        ...queued,
        requestId: randomUUID(),
        requirePickup: true,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await db.query(
        "select 1 from envelopes where workspace_id=$1 and title=$2",
        [sender.id, stale.title],
      )
    ).rowCount,
    0,
  );

  const revoked = {
    ...queued,
    requestId: randomUUID(),
    title: "Revoked while preparing",
  };
  assert.equal((await web(sender.token, revoked)).status, 200);
  onDraftUpload = async () => {
    await db.query(
      "update dual_workspace_mcp_grants set revoked_at=$2 where id=$1",
      [selected.id, context.now()],
    );
  };
  const raced = await chosenAgent.fulfil(revoked.requestId);
  onDraftUpload = undefined;
  assert.equal(raced.isError, true);
  assert.equal(
    (
      await db.query(
        "select 1 from envelopes where workspace_id=$1 and title=$2",
        [sender.id, revoked.title],
      )
    ).rowCount,
    0,
  );
  assert.equal(
    (
      await db.query(
        "select fulfilled_at from signudoc_agent_draft_requests where request_id=$1",
        [revoked.requestId],
      )
    ).rows[0].fulfilled_at,
    null,
  );
  assert.deepEqual(
    (
      await (
        await web(
          sender.token,
          undefined,
          `?envelopeId=${fulfilled.envelopeId}`,
        )
      ).json()
    ).requests,
    [fulfilled],
  );
  assert.equal(mailCalls, 0);
  assert.deepEqual(
    peer.requests
      .slice(nativeWriteOffset)
      .filter(({ method, plane }) => method !== "GET" && plane !== "identity"),
    [],
  );

  await t.test(
    "a reviewed imported draft supports one click before any request is fulfilled",
    async () => {
      const importer = await owner();
      const preparationOffset = peer.requests.length;
      const importRoute =
        await import("../../app/api/workspace/agreements/import/route.ts");
      const document = await readFile(
        new URL(
          "../../../public/samples/docusign-work-order.json",
          import.meta.url,
        ),
        "utf8",
      );
      const model = parseDocuSignTemplate(document);
      const handover = model.tabs.find(
        ({ label }) => label === "Handover initials",
      );
      assert.ok(handover);
      const form = new FormData();
      form.set("action", "draft");
      form.set("requestId", randomUUID());
      form.set("keepTemplate", "yes");
      form.set("template", new File([document], "docusign-work-order.json"));
      form.set(
        "decisions",
        JSON.stringify({
          [handover.id]: {
            action: "place",
            page: 1,
            x: 0.12,
            y: 0.78,
            width: 0.12,
            height: 0.038,
          },
        }),
      );
      const importedGuests = [
        { name: "Riley Wattle", email: "riley.wattle@example.test" },
        { name: "Alex Banksia", email: "alex.banksia@example.test" },
      ];
      for (const guest of importedGuests) {
        form.append("guestName", guest.name);
        form.append("guestEmail", guest.email);
      }
      const importedResponse = await importRoute.POST(
        new Request(site + "/api/workspace/agreements/import", {
          method: "POST",
          headers: { origin: site, cookie: `${cookieName}=${importer.token}` },
          body: form,
        }),
      );
      const imported = await importedResponse.json();
      assert.equal(importedResponse.status, 201, JSON.stringify(imported));
      assert.ok(imported.templateId);
      const grant = await issue(importer, "Banksia draft preparer", [
        "agreements:prepare",
      ]);
      const preparer = await agent(grant.token);
      assert.equal(
        (await preparer.list(imported.templateId)).isError,
        undefined,
      );
      const readGallery = async () =>
        (
          await web(
            importer.token,
            undefined,
            `?templateId=${imported.templateId}`,
          )
        ).json();
      const firstGallery = await readGallery();
      assert.deepEqual(firstGallery.requests, []);
      const choice = firstGallery.savedChoice;
      assert.deepEqual(choice, {
        templateId: imported.templateId,
        sourceEnvelopeId: imported.envelopeId,
        title: model.name,
        guests: importedGuests,
        grantId: grant.id,
        templateSha256: choice.templateSha256,
      });
      const { templateSha256, ...details } = choice;
      const quickRequest = {
        ...details,
        expectedTemplateSha256: templateSha256,
        expectedWorkspace: importer.id,
        requestId: randomUUID(),
        requirePickup: true,
      };
      const secondary = await issue(importer, "Another listening preparer", [
        "agreements:prepare",
      ]);
      const secondAgent = await agent(secondary.token);
      assert.equal(
        (await secondAgent.list(imported.templateId)).isError,
        undefined,
      );
      assert.equal((await readGallery()).savedChoice, null);
      assert.equal((await web(importer.token, quickRequest)).status, 409);
      await db.query(
        "update signudoc_agent_draft_pickups set ready_until=$2 where grant_id=$1",
        [secondary.id, context.now() - 1],
      );
      await db.query(
        "update signers set email='new@example.test' where envelope_id=$1 and sign_order=1",
        [imported.envelopeId],
      );
      assert.equal((await web(importer.token, quickRequest)).status, 409);
      await db.query(
        "update signers set email=$2 where envelope_id=$1 and sign_order=1",
        [imported.envelopeId, importedGuests[0]!.email],
      );
      const posted = await web(importer.token, quickRequest);
      assert.equal(posted.status, 200);
      assert.equal(
        (await posted.json()).request.sourceEnvelopeId,
        imported.envelopeId,
      );
      assert.equal(
        (await secondAgent.fulfil(quickRequest.requestId)).isError,
        true,
      );
      const made = await preparer.fulfil(quickRequest.requestId);
      assert.equal(made.isError, undefined);
      assert.equal(made.structuredContent?.network, network);
      const receipt = made.structuredContent?.request as typeof pending;
      assert.notEqual(receipt.envelopeId, imported.envelopeId);
      assert.equal(receipt.sourceEnvelopeId, imported.envelopeId);
      assert.deepEqual(
        (await (await web(importer.token, quickRequest)).json()).request,
        receipt,
      );
      assert.deepEqual(
        (await preparer.fulfil(quickRequest.requestId)).structuredContent
          ?.request,
        receipt,
      );
      assert.deepEqual(
        (
          await db.query(
            "select name,email,status,signing_token_hash from signers where envelope_id=$1 order by sign_order",
            [receipt.envelopeId],
          )
        ).rows,
        importedGuests.map((guest) => ({
          ...guest,
          status: "pending",
          signing_token_hash: null,
        })),
      );
      assert.deepEqual(
        (
          await db.query(
            "select status, source_pdf_hash from envelopes where id=any($1::text[])",
            [[receipt.envelopeId, imported.envelopeId]],
          )
        ).rows,
        [1, 2].map(() => ({
          status: "draft",
          source_pdf_hash: createHash("sha256")
            .update(Buffer.from(model.document.base64!, "base64"))
            .digest("hex"),
        })),
      );
      assert.equal(mailCalls, 0);
      assert.deepEqual(
        peer.requests
          .slice(preparationOffset)
          .filter(
            ({ method, plane }) => method !== "GET" && plane !== "identity",
          ),
        [],
      );
    },
  );
});
