import { workspaceNetwork } from "../dual-workspace/protocol.ts";
import { authorizeMainnetOperation, mainnetOperationDigest } from "./mainnet-authority.ts";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  emailSchema,
  envelopeTitleSchema,
  nameSchema,
} from "../schemas/common.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  readFacts,
  assertManifestUnchanged,
  verifiedSourceSha256,
} from "./agreement.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { deriveInvitationToken } from "./crypto.ts";
import {
  digest,
  proveEvent,
  publishEvent,
  readEvent,
  type IntegrationScope,
} from "./delegation-native.ts";
import { singleRoleTemplateDigest } from "./intake.ts";
import { intakeDraftDigest } from "./intake-origin.ts";
import { TenantError } from "./protocol.ts";
import { recheckStage } from "./record.ts";
import { approvalClearSql, readOwnTenantAgreement } from "./store.ts";
import { createTenantDraftFromTemplate } from "./templates.ts";

import { approvedOrigin } from "./integration-browser.ts";
import { resolveAppUrl } from "../utils/env.ts";
const schema = "signudoc-template-integration-v1";
export const unavailable = () =>
  new TenantError("not_found", "This integration is unavailable.", 404);
const invalid = () =>
  new TenantError(
    "invalid_request",
    "Check the template, application origin and request details.",
    400,
  );
const conflict = () =>
  new TenantError(
    "conflict",
    "This request is already in use. Retry the same operation.",
    409,
  );
const uuid = z.uuid();
const secret = () => randomBytes(32).toString("base64url");
type Grant = {
  id: string;
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  template_id: string;
  template_sha256: string;
  origin: string;
  credential_sha256: string;
  request_key: string;
  expires_at: number;
  created_at: number;
  revoke_requested: boolean;
};
type Draft = {
  grant_id: string;
  envelope_id: string;
  request_sha256: string;
  draft_sha256: string;
};
const scope = (g: Grant): IntegrationScope => ({
  schema,
  scope: "draft_and_embed_one_guest",
  grant_id: g.id,
  organization_id: g.organization_id,
  workspace_sha256: digest(g.workspace_id),
  template_sha256: g.template_sha256,
  origin_sha256: digest(g.origin),
  credential_sha256: g.credential_sha256,
  expires_at: g.expires_at,
});
const bearer = (c: TenantContext, id: string) =>
  "sdi_" +
  createHmac("sha256", c.key.key)
    .update("signudoc/template-integration/credential/v1|" + id)
    .digest("base64url");
async function locked<T>(
  c: TenantContext,
  id: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const db = await c.database.connect();
  let held = false;
  try {
    held =
      (
        await queryOne<{ ok: boolean }>(
          db,
          "select pg_try_advisory_lock(hashtextextended($1,0)) as ok",
          ["integration:" + id],
        )
      )?.ok === true;
    if (!held) throw conflict();
    return await run(db);
  } finally {
    let discard = false;
    try {
      if (held)
        await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
          "integration:" + id,
        ]);
    } catch {
      discard = true;
    } finally {
      db.release(discard);
    }
  }
}
async function grantRow(db: DbExecutor, id: string) {
  if (!uuid.safeParse(id).success) throw unavailable();
  const row = await queryOne<Grant>(
    db,
    `select g.* from dual_integration_grants g join dual_workspaces w on w.id=g.workspace_id
    and w.status='active' and w.organization_id=g.organization_id and lower(w.wallet_address)=g.owner_address where g.id=$1`,
    [id],
  );
  if (!row) throw unavailable();
  return row;
}
async function templateDigest(
  db: DbExecutor,
  workspace: string,
  template: string,
  lock = false,
) {
  const supported = await queryOne(
    db,
    `select 1 from dual_tenant_agreement_templates where id=$1 and workspace_id=$2
    and not named_approval_required`,
    [template, workspace],
  );
  if (!supported) throw unavailable();
  return singleRoleTemplateDigest(db, workspace, template, lock);
}
async function journal(db: DbExecutor, g: Grant) {
  const e = await readEvent(db, g.id, "grant", schema);
  if (
    !e?.receipt ||
    e.actor !== g.owner_address ||
    digest(e.snapshot) !==
      digest({
        ...scope(g),
        event: "grant",
        grant_object_id: "",
        grant_action_id: "",
      })
  )
    throw unavailable();
  return e;
}
async function eligible(c: TenantContext, db: DbExecutor, g: Grant) {
  if (
    g.revoke_requested ||
    g.expires_at <= c.now() ||
    !approvedOrigin(g.origin) ||
    hashOpaqueToken(bearer(c, g.id)) !== g.credential_sha256 ||
    (await templateDigest(db, g.workspace_id, g.template_id)) !==
      g.template_sha256
  )
    throw unavailable();
}
async function active(c: TenantContext, db: DbExecutor, g: Grant) {
  await eligible(c, db, g);
  const e = await journal(db, g);
  await proveEvent(c, e, e.receipt!);
  if (c.now() >= g.expires_at) throw unavailable();
  return e.receipt!;
}
export async function manageIntegration(
  c: TenantContext,
  p: SenderPresence,
  input: unknown,
) {
  const data = z
    .discriminatedUnion("action", [
      z
        .object({
          action: z.literal("grant"),
          confirm: z.literal(true),
          reviewDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          templateId: z.string().min(1).max(100),
          origin: z.string(),
          minutes: z.number().int().min(5).max(1440),
          requestKey: uuid,
        })
        .strict(),
      z
        .object({
          action: z.literal("revoke"),
          id: uuid,
          confirm: z.literal(true),
          reviewDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        })
        .strict(),
    ])
    .safeParse(input);
  if (!data.success) throw invalid();
  const v = data.data,
    actor = await proveSender(c, p);
  let id: string;
  if (v.action === "grant") {
    const site = resolveAppUrl();
    if (!site || !approvedOrigin(v.origin) || v.origin === new URL(site).origin)
      throw invalid();
    const hash = await templateDigest(c.database, p.workspace.id, v.templateId);
    const proposed = randomUUID(),
      now = c.now();
    await c.database.query(
      `insert into dual_integration_grants(id,workspace_id,organization_id,owner_address,template_id,template_sha256,origin,credential_sha256,request_key,created_at,expires_at)
      values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict(workspace_id,request_key) do nothing`,
      [
        proposed,
        p.workspace.id,
        actor.organizationId,
        actor.address,
        v.templateId,
        hash,
        v.origin,
        hashOpaqueToken(bearer(c, proposed)),
        v.requestKey,
        now,
        now + 60000 * v.minutes,
      ],
    );
    const g = (await queryOne<Grant>(
      c.database,
      "select * from dual_integration_grants where workspace_id=$1 and request_key=$2",
      [p.workspace.id, v.requestKey],
    ))!;
    if (
      g.template_id !== v.templateId ||
      g.origin !== v.origin ||
      g.expires_at - g.created_at !== v.minutes * 60000
    )
      throw conflict();
    id = g.id;
  } else {
    id = v.id;
  }
  return locked(c, id, async (db) => {
    const g = await grantRow(db, id);
    if (
      g.workspace_id !== p.workspace.id ||
      g.owner_address !== actor.address ||
      g.organization_id !== actor.organizationId
    )
      throw unavailable();
    if (workspaceNetwork(c.transport.bases) === "mainnet") {
      const operation = `embedded-signing:${v.action}`;
      const authority = {
        workspaceId: g.workspace_id, organizationId: actor.organizationId,
        ownerAddress: actor.address, walletId: actor.walletId,
      };
      const intent = scope(g);
      const digest = mainnetOperationDigest(authority, operation, intent);
      if (!v.reviewDigest) {
        return { feeReview: { digest, action: v.action, origin: g.origin, templateId: g.template_id, expiresAt: g.expires_at } };
      }
      c = await authorizeMainnetOperation(c, authority, operation, intent, { presence: p, digest: v.reviewDigest });
    }
    if (v.action === "revoke") {
      const grant = await journal(db, g);
      await db.query(
        "update dual_integration_grants set revoke_requested=true where id=$1",
        [id],
      );
      const r = await readEvent(db, id, "revoke", schema);
      if (r?.nonce == null) await proveEvent(c, grant, grant.receipt!);
      return {
        id,
        receipt: await publishEvent(c, db, p, {
          actor: actor.address,
          scope: scope(g),
          kind: "revoke",
          grant,
        }),
      };
    }
    await eligible(c, db, g);
    await publishEvent(c, db, p, {
      actor: actor.address,
      scope: scope(g),
      kind: "grant",
      beforeDispatch: () => eligible(c, db, g),
    });
    return {
      id,
      receipt: await active(c, db, g),
      credential: bearer(c, id),
      expiresAt: g.expires_at,
    };
  });
}
export async function withCredential<T>(
  c: TenantContext,
  credential: string,
  origin: string | null,
  run: (db: DbExecutor, g: Grant) => Promise<T>,
) {
  if (!/^sdi_[A-Za-z0-9_-]{43}$/.test(credential)) throw unavailable();
  const r = await queryOne<{ id: string }>(
    c.database,
    "select id from dual_integration_grants where credential_sha256=$1",
    [hashOpaqueToken(credential)],
  );
  if (!r) throw unavailable();
  return locked(c, r.id, async (db) => {
    const g = await grantRow(db, r.id);
    if (origin !== null && origin !== g.origin) throw unavailable();
    await active(c, db, g);
    return run(db, g);
  });
}
export async function integrationDraft(
  c: TenantContext,
  db: DbExecutor,
  g: Grant,
  input: unknown,
) {
  const p = z
    .object({
      requestKey: uuid,
      title: envelopeTitleSchema,
      name: nameSchema,
      email: emailSchema,
    })
    .strict()
    .safeParse(input);
  if (!p.success) throw invalid();
  const v = p.data,
    hash = digest(v);
  const previous = await queryOne<Draft>(
    db,
    "select * from dual_integration_drafts where grant_id=$1 and request_key=$2",
    [g.id, v.requestKey],
  );
  if (previous) {
    if (previous.request_sha256 !== hash) throw conflict();
    return { envelopeId: previous.envelope_id };
  }
  const cap = await queryOne<{ n: number }>(
    db,
    "select count(*)::int as n from dual_integration_drafts where grant_id=$1",
    [g.id],
  );
  if (!cap || cap.n >= 100) throw unavailable();
  const receipt = (await journal(db, g)).receipt!;
  const origin = {
    policy_object: receipt.objectId,
    policy_action: receipt.actionId,
    template_sha256: g.template_sha256,
  };
  const made = await createTenantDraftFromTemplate(
    c,
    { workspace: { id: g.workspace_id } },
    g.template_id,
    { title: v.title, guests: [v] },
    {
      linkSource: async (tx, envelopeId) => {
        if (
          (await templateDigest(tx, g.workspace_id, g.template_id, true)) !==
            g.template_sha256 ||
          g.expires_at <= c.now()
        )
          throw unavailable();
        const fingerprint = await intakeDraftDigest(
          tx,
          await readFacts(tx, envelopeId),
        );
        await tx.query(
          "insert into dual_integration_drafts(grant_id,request_key,request_sha256,envelope_id,draft_sha256,origin) values($1,$2,$3,$4,$5,$6)",
          [g.id, v.requestKey, hash, envelopeId, fingerprint, origin],
        );
      },
    },
  );
  return { envelopeId: made.envelopeId };
}
async function invitation(
  c: TenantContext,
  db: DbExecutor,
  g: Grant,
  id: string,
) {
  const d = await queryOne<Draft>(
    db,
    "select * from dual_integration_drafts where grant_id=$1 and envelope_id=$2",
    [g.id, id],
  );
  const a = d && (await readOwnTenantAgreement(db, g.workspace_id, id));
  if (
    !d ||
    !a?.objectId ||
    !a.templateId ||
    a.ownerAddress !== g.owner_address ||
    a.organizationId !== g.organization_id
  )
    throw unavailable();
  const facts = await readFacts(db, id);
  const policy = (await journal(db, g)).receipt!;
  if (
    facts.integrationOrigin?.policy_object !== policy.objectId ||
    facts.integrationOrigin.policy_action !== policy.actionId ||
    facts.integrationOrigin.template_sha256 !== g.template_sha256
  )
    throw unavailable();
  if (
    facts.signers.length !== 1 ||
    !facts.signers[0]?.requireEmailCode ||
    facts.envelope.signatureLevel !== "simple" ||
    (await intakeDraftDigest(db, facts)) !== d.draft_sha256 ||
    (await verifiedSourceSha256(c.storage(), facts)) !== a.sourceSha256
  )
    throw unavailable();
  assertManifestUnchanged(a, facts);
  if (!(await recheckStage(c, a, "issued", db)).ok) throw unavailable();
  const i = await queryOne<{
    token_nonce: string;
    token_sha256: string;
    signer_id: string;
  }>(
    db,
    `select i.token_nonce,i.token_sha256,i.signer_id
    from dual_tenant_invitations i join envelopes e on e.id=i.envelope_id join signers s on s.envelope_id=e.id and s.id=i.signer_id
    where e.id=$1 and e.workspace_id=$2 and e.status='sent' and e.tenant_record_version=2 and i.position=1 and i.state='sent' and i.message_id is not null
      and s.sign_order=1 and s.status='notified' and s.signed_at is null and s.require_email_code and s.signing_token_hash=i.token_sha256
      and s.signing_token_expires_at>$3 and (e.expires_at is null or e.expires_at>$3) and not dual_tenant_withdrawal_held(e.id)
      and ${approvalClearSql("e.id")}`,
    [id, g.workspace_id, Math.floor(c.now() / 1000)],
  );
  if (!i) throw unavailable();
  const token = deriveInvitationToken(c.key, {
    envelopeId: id,
    position: 1,
    signerId: i.signer_id,
    nonce: i.token_nonce,
  });
  if (hashOpaqueToken(token) !== i.token_sha256) throw unavailable();
  return {
    token,
    hash: i.token_sha256,
    agreement: {
      organizationId: a.organizationId,
      objectId: a.objectId,
      templateId: a.templateId,
      manifestSha256: a.manifestSha256,
    },
  };
}
export async function createLaunch(
  c: TenantContext,
  db: DbExecutor,
  g: Grant,
  input: unknown,
  mode: "launch" | "preflight" = "launch",
) {
  const p = z.object({ envelopeId: uuid }).strict().safeParse(input);
  if (!p.success) throw invalid();
  const id = p.data.envelopeId,
    i = await invitation(c, db, g, id),
    now = c.now();
  if (g.expires_at <= now) throw unavailable();
  if (mode === "preflight") return { agreement: i.agreement };
  const ticket = secret();
  await db.query(
    "delete from dual_integration_tickets where envelope_id=$1 and greatest(expires_at,coalesce(session_expires_at,0))<=$2",
    [id, now],
  );
  const count = await queryOne<{ n: number }>(
    db,
    "select count(*)::int as n from dual_integration_tickets where envelope_id=$1",
    [id],
  );
  if (!count || count.n >= 10) throw unavailable();
  const expiresAt = Math.min(now + 2 * 60000, g.expires_at);
  await db.query(
    "insert into dual_integration_tickets(id,envelope_id,invitation_sha256,ticket_sha256,expires_at) values($1,$2,$3,$4,$5)",
    [randomUUID(), id, i.hash, hashOpaqueToken(ticket), expiresAt],
  );
  return {
    agreement: i.agreement,
    launchPath: "/embed/start/" + ticket,
    method: "POST",
    origin: g.origin,
    expiresAt,
  };
}
type Ticket = {
  id: string;
  grant_id: string;
  envelope_id: string;
  invitation_sha256: string;
  session_id: string | null;
  expires_at: number;
  session_expires_at: number | null;
  email_verified: boolean;
  origin: string;
};
const ticketQuery = `select t.*,d.grant_id,g.origin from dual_integration_tickets t join dual_integration_drafts d using(envelope_id)
  join dual_integration_grants g on g.id=d.grant_id where not g.revoke_requested and g.expires_at>$2 and `;
export async function redeemLaunch(
  c: TenantContext,
  ticket: string,
  origin: string | null,
) {
  if (!/^[\w-]{43}$/.test(ticket)) throw unavailable();
  const t = await queryOne<Ticket>(
    c.database,
    ticketQuery +
      "t.ticket_sha256=$1 and t.session_id is null and t.expires_at>$2",
    [hashOpaqueToken(ticket), c.now()],
  );
  if (!t || origin !== t.origin) throw unavailable();
  return locked(c, t.grant_id, async (db) => {
    const g = await grantRow(db, t.grant_id);
    await active(c, db, g);
    const i = await invitation(c, db, g, t.envelope_id);
    if (i.hash !== t.invitation_sha256) throw unavailable();
    const now = c.now(),
      id = randomUUID(),
      key = secret(),
      expires = Math.min(g.expires_at, now + 15 * 60000);
    if (expires <= now) throw unavailable();
    const r = await db.query(
      "update dual_integration_tickets set session_id=$2,session_sha256=$3,session_expires_at=$4 where id=$1 and session_id is null and expires_at>$5",
      [t.id, id, hashOpaqueToken(key), expires, now],
    );
    if (r.rowCount !== 1) throw unavailable();
    return { id, key, maxAge: Math.floor((expires - now) / 1000) };
  });
}
export async function browserTicket(
  c: TenantContext,
  id: string,
  key: string | null,
  db: DbExecutor = c.database,
) {
  if (!uuid.safeParse(id).success || !key || !/^[-\w]{43}$/.test(key))
    throw unavailable();
  const t = await queryOne<Ticket>(
    db,
    ticketQuery +
      "t.session_id=$1 and t.session_sha256=$3 and t.session_expires_at>$2",
    [id, c.now(), hashOpaqueToken(key)],
  );
  if (!t || !approvedOrigin(t.origin)) throw unavailable();
  return t;
}
export async function withBrowser<T>(
  c: TenantContext,
  id: string,
  key: string | null,
  run: (db: DbExecutor, token: string, t: Ticket) => Promise<T>,
) {
  const initial = await browserTicket(c, id, key);
  return locked(c, initial.grant_id, async (db) => {
    const t = await browserTicket(c, id, key, db),
      g = await grantRow(db, t.grant_id);
    await active(c, db, g);
    const i = await invitation(c, db, g, t.envelope_id);
    if (
      i.hash !== t.invitation_sha256 ||
      t.session_expires_at! <= c.now() ||
      g.expires_at <= c.now()
    )
      throw unavailable();
    return run(db, i.token, t);
  });
}
export async function proveBrowserGrant(c: TenantContext, id: string) {
  return active(c, c.database, await grantRow(c.database, id));
}
