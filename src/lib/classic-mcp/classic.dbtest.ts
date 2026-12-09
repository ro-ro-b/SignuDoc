import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PDFDocument } from "pdf-lib";
import { replaceDbPoolForTests } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import {
  createDraftEnvelope,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
} from "../envelopes.ts";
import { saveSettings, readStoredSettings } from "../settings.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { classicMcpInstallation } from "./installation.ts";

// Private native users, local PDF storage, capture mail, real Better Auth
// sign-in and the SDK's HTTP transport through the real Next route handlers.
test("classic sender access is independent, scoped, revocable and bound to the reviewed envelope", async (t) => {
  const site = "http://127.0.0.1:3988";
  const dir = await mkdtemp(path.join(tmpdir(), "signudoc-classic-mcp-"));
  const env = {
    APP_URL: site,
    BETTER_AUTH_URL: site,
    BETTER_AUTH_SECRET: "fictional-classic-fixture-secret-only-20261126",
    NODE_ENV: "test",
    EMAIL_DRIVER: "capture",
    EMAIL_CAPTURE_DIR: path.join(dir, "mail"),
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(dir, "storage"),
    DUAL_WORKSPACES: "off",
    DUAL_HOSTED: "off",
    DUAL_WORKSPACE_NETWORK: "sandbox",
    SIGNUDOC_CLASSIC_MCP: "on",
    VERCEL: "0",
  };
  const before = new Map(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const db = await openTestDatabase();
  const users: string[] = [];
  replaceDbPoolForTests(db);
  const previous = await readStoredSettings(db);
  t.after(async () => {
    try {
      await db.query('delete from public."user" where id=any($1::text[])', [
        users,
      ]);
      if (previous)
        await saveSettings(
          {
            requireTwoFactor: previous.requireTwoFactor,
            sessionIdleMinutes: previous.sessionIdleMinutes,
          },
          db,
        );
      else await db.query("delete from app_settings where id");
    } finally {
      await db.end();
    }
  });
  const root = new URL("../../", import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, ctx, next) {
      if (/^next\/[a-z-]+$/.test(specifier))
        return next(specifier + ".js", ctx);
      if (specifier.startsWith("@/"))
        return next(new URL(specifier.slice(2) + ".ts", root).href, ctx);
      return next(specifier, ctx);
    },
  });
  t.after(() => hooks.deregister());
  const { createAppAuth } = await import("../auth/server.ts");
  const auth = createAppAuth({ database: db, includeNextCookies: false });
  const management =
    await import("../../app/api/account/agent-access/route.ts");
  const endpoint = await import("../../app/api/classic-mcp/route.ts");
  const { authorizeWorkspaceMcp } = await import("../product-mcp/grants.ts");
  const PASSWORD = "OnlyColdLocalFixtures45!";
  const clientAddress = "fd00::" + randomUUID().slice(0, 4);
  async function account() {
    const id = randomUUID(),
      email = id + "@example.test";
    users.push(id);
    await db.query(
      'insert into public."user"(id,name,email,"emailVerified") values($1,$2,$3,true)',
      [id, "Fictional sender", email],
    );
    await db.query(
      'insert into account(id,"accountId","providerId","userId",password) values($1,$2,\'credential\',$2,$3)',
      [randomUUID(), id, await (await auth.$context).password.hash(PASSWORD)],
    );
    const response = await auth.handler(
      new Request(site + "/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: site,
          "x-forwarded-for": clientAddress,
        },
        body: JSON.stringify({ email, password: PASSWORD }),
      }),
    );
    assert.equal(response.status, 200);
    const cookie = response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    assert.ok(cookie);
    return { id, cookie, email };
  }
  async function manage(
    actor: { id: string; cookie: string },
    body?: Record<string, unknown>,
    origin = site,
  ) {
    const r = new Request(site + "/api/account/agent-access", {
      method: body ? "POST" : "GET",
      headers: {
        cookie: actor.cookie,
        origin,
        "content-type": "application/json",
        "x-forwarded-for": clientAddress,
      },
      ...(body
        ? { body: JSON.stringify({ expectedAccount: actor.id, ...body }) }
        : {}),
    });
    return body ? management.POST(r) : management.GET(r);
  }
  async function grant(
    actor: { id: string; cookie: string },
    scopes: string[],
  ) {
    const body = {
      action: "create",
      id: randomUUID(),
      name: "Local SDK test",
      scopes,
      minutes: 15,
    };
    const res = await manage(actor, body);
    assert.equal(res.status, 200, res.ok ? "issued" : await res.text());
    const data = await res.json();
    assert.equal(data.grant.id, body.id);
    return { id: body.id, token: String(data.token), body };
  }
  async function connector(token: string) {
    const c = new Client({ name: "classic-account-test", version: "1" });
    const url = new URL(site + "/api/classic-mcp");
    await c.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: "Bearer " + token } },
        fetch: async (input, init) => endpoint.POST(new Request(input, init)),
      }),
    );
    t.after(() => c.close());
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const result = await c.callTool({
        name: "classic_" + tool,
        arguments: args,
      });
      if (result.isError)
        throw new Error((result.content as { text: string }[])[0]!.text);
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    return { call, c };
  }
  const a = await account(),
    b = await account();
  const sender = await grant(a, [
    "classic:read",
    "classic:prepare",
    "classic:send",
  ]);
  const readOnly = await grant(b, ["classic:read"]);
  const owner = await connector(sender.token),
    other = await connector(readOnly.token);
  const requestId = () => randomUUID();

  await t.test(
    "the owner issues a separate token once and other accounts cannot administer or use it",
    async () => {
      assert.equal((await manage(a, sender.body)).status, 409);
      assert.equal(
        (
          await manage(
            a,
            { action: "revoke", id: sender.id },
            "https://unrelated.example",
          )
        ).status,
        404,
      );
      assert.equal(
        (await manage(b, { action: "revoke", id: sender.id })).status,
        404,
      );
      const listed = await (await manage(a)).json();
      assert.deepEqual(Object.keys(listed.grants[0]).sort(), [
        "expiresAt",
        "id",
        "name",
        "scopes",
      ]);
      const stored = (
        await db.query(
          "select token_hash,session_id,user_id from classic_account_mcp_grants where id=$1",
          [sender.id],
        )
      ).rows[0];
      assert.equal(stored.token_hash, hashOpaqueToken(sender.token));
      assert.equal(stored.user_id, a.id);
      assert.ok(
        (await owner.c.listTools()).tools.every((tool) =>
          tool.name.startsWith("classic_"),
        ),
      );
      const names = (await owner.c.listTools()).tools.map((tool) => tool.name);
      assert.ok(
        names.includes("classic_send_envelope") &&
          !names.some((n) => /admin|grant|sign_as/.test(n)),
      );
      await assert.rejects(
        other.call("save_contact", {
          requestId: requestId(),
          name: "Lee",
          email: "lee@example.test",
        }),
        /classic:prepare/,
      );
      await assert.rejects(
        authorizeWorkspaceMcp(
          new Request(site + "/api/mcp", {
            method: "POST",
            headers: { authorization: "Bearer " + sender.token },
          }),
          "workspace:read",
        ),
      );
      const wrong = await connector("sdoc_mcp_" + "a".repeat(43));
      await assert.rejects(wrong.call("list_templates"), /account token/);
      assert.deepEqual(
        classicMcpInstallation({ ...env, DUAL_WORKSPACE_NETWORK: "mainnet" }),
        { origin: site, network: "mainnet" },
      );
      assert.equal(
        classicMcpInstallation({
          ...env,
          DUAL_WORKSPACE_NETWORK: "another-network",
        }),
        null,
      );
      assert.equal(
        (
          await db.query(
            "select network from classic_account_mcp_grants where id=$1",
            [sender.id],
          )
        ).rows[0]?.network,
        "sandbox",
      );
    },
  );

  await t.test(
    "SDK calls save a contact and template, prepare and send exactly one envelope, and read the report and audit",
    async () => {
      const contact = {
        requestId: requestId(),
        name: "Casey Example",
        email: "casey@example.test",
        organization: "Fictional Studio",
      };
      const saved = await owner.call("save_contact", contact);
      assert.deepEqual(await owner.call("save_contact", contact), saved);
      await assert.rejects(
        owner.call("save_contact", { ...contact, name: "Other name" }),
        /different details/,
      );
      assert.equal(
        (await owner.call("list_contacts")).contacts[0].id,
        saved.contact.id,
      );
      assert.equal((await other.call("list_contacts")).contacts.length, 0);
      const pdf = await PDFDocument.create();
      pdf.addPage([300, 400]);
      const source = await createDraftEnvelope(a.id, {
        title: "Fixture master",
        sourcePdf: { body: await pdf.save(), filename: "fixture.pdf" },
      });
      const signer = await replaceDraftEnvelopeSigners(
        a.id,
        source.envelope.id,
        { signers: [{ name: contact.name, email: contact.email }] },
        db,
      );
      await replaceDraftEnvelopeFields(
        a.id,
        source.envelope.id,
        {
          fields: [
            {
              signerId: signer.signers[0]!.id,
              page: 1,
              type: "signature",
              required: true,
              x: 0.1,
              y: 0.1,
              width: 0.3,
              height: 0.05,
            },
          ],
        },
        db,
      );
      const { template } = await owner.call("save_template", {
        requestId: requestId(),
        envelopeId: source.envelope.id,
        name: "Fixture template",
        roleNames: ["Customer"],
      });
      assert.equal(
        (await owner.call("get_template", { templateId: template.id })).roles[0]
          .name,
        "Customer",
      );
      await assert.rejects(
        other.call("get_template", { templateId: template.id }),
        /not found/,
      );
      const prep = {
        requestId: requestId(),
        templateId: template.id,
        title: "Fictional test agreement",
        signers: [{ name: contact.name, email: contact.email }],
      };
      const draft = await owner.call("prepare_envelope", prep);
      assert.deepEqual(await owner.call("prepare_envelope", prep), draft);
      const envelopeId = draft.envelopeId;
      assert.equal(
        (await owner.call("get_envelope", { envelopeId })).status,
        "draft",
      );
      await assert.rejects(
        other.call("get_envelope", { envelopeId }),
        /not found/,
      );
      await assert.rejects(
        other.call("get_envelope_audit", { envelopeId }),
        /not found/,
      );
      const original = await owner.call("review_envelope", { envelopeId });
      assert.equal(original.signers[0].email, contact.email);
      await replaceDraftEnvelopeFields(
        a.id,
        envelopeId,
        {
          fields: [
            {
              signerId: original.signers[0].id,
              page: 1,
              type: "signature",
              required: true,
              x: 0.2,
              y: 0.3,
              width: 0.3,
              height: 0.05,
            },
          ],
        },
        db,
      );
      await assert.rejects(
        owner.call("send_envelope", {
          requestId: requestId(),
          envelopeId,
          reviewSha256: original.reviewSha256,
          permittedUseConfirmed: true,
        }),
        /draft changed/,
      );
      const review = await owner.call("review_envelope", { envelopeId });
      assert.notEqual(original.reviewSha256, review.reviewSha256);
      const mailBefore = await readdir(env.EMAIL_CAPTURE_DIR).catch(
        () => [] as string[],
      );
      const send = {
        requestId: requestId(),
        envelopeId,
        reviewSha256: review.reviewSha256,
        permittedUseConfirmed: true,
      };
      const sent = await owner.call("send_envelope", send);
      assert.equal(sent.status, "sent");
      const firstMail = await readdir(env.EMAIL_CAPTURE_DIR);
      const newMail = firstMail.filter((file) => !mailBefore.includes(file));
      assert.equal(newMail.length, 1);
      const captured = JSON.parse(
        await readFile(path.join(env.EMAIL_CAPTURE_DIR, newMail[0]!), "utf8"),
      );
      assert.ok([captured.to].flat().includes(contact.email));
      assert.deepEqual(await owner.call("send_envelope", send), sent);
      assert.deepEqual(await readdir(env.EMAIL_CAPTURE_DIR), firstMail);
      assert.equal(
        (await owner.call("list_envelopes", { status: "waiting" })).envelopes[0]
          .id,
        envelopeId,
      );
      assert.equal((await owner.call("get_report")).counts.waiting, 1);
      assert.equal(
        (await owner.call("get_envelope_audit", { envelopeId })).chain.ok,
        true,
      );
      assert.equal((await other.call("get_report")).counts.all, 0);
    },
  );

  await t.test(
    "verification, second-factor policy, idle limits, expiry, revocation and logout stop a grant",
    async () => {
      await db.query(
        'update public."user" set "emailVerified"=false where id=$1',
        [a.id],
      );
      await assert.rejects(owner.call("list_templates"), /account token/);
      await db.query(
        'update public."user" set "emailVerified"=true where id=$1',
        [a.id],
      );
      await saveSettings({ requireTwoFactor: true }, db);
      await assert.rejects(owner.call("list_templates"), /account token/);
      await saveSettings(
        { requireTwoFactor: false, sessionIdleMinutes: 5 },
        db,
      );
      await db.query(
        'update public.session set last_active_at=extract(epoch from now())::bigint-301 where "userId"=$1',
        [a.id],
      );
      await assert.rejects(owner.call("list_templates"), /account token/);
      await db.query(
        'update public.session set last_active_at=extract(epoch from now())::bigint where "userId"=$1',
        [a.id],
      );
      await db.query(
        "update classic_account_mcp_grants set created_at=created_at-900001, expires_at=created_at-1 where id=$1",
        [sender.id],
      );
      await assert.rejects(owner.call("list_templates"), /account token/);
      const fresh = await grant(a, ["classic:read"]);
      assert.equal(
        (await manage(a, { action: "revoke", id: fresh.id })).status,
        200,
      );
      await assert.rejects(
        (await connector(fresh.token)).call("list_templates"),
        /account token/,
      );
      const logout = await auth.handler(
        new Request(site + "/api/auth/sign-out", {
          method: "POST",
          headers: {
            cookie: b.cookie,
            origin: site,
            "content-type": "application/json",
          },
          body: "{}",
        }),
      );
      assert.equal(logout.status, 200);
      await assert.rejects(other.call("list_templates"), /account token/);
      assert.equal(
        (
          await db.query(
            "select 1 from classic_account_mcp_grants where id=$1",
            [readOnly.id],
          )
        ).rowCount,
        0,
      );
    },
  );
});
