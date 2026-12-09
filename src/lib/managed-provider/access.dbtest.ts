import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument, StandardFonts } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import {
  tenantContextFrom,
  type TenantContext,
} from "../dual-tenant/context.ts";
import { createTenantDraft } from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { saveTenantTemplate } from "../dual-tenant/templates.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { joinWithInvitation } from "../dual-workspace/members.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import { inviteTeammate } from "../dual-workspace/team.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";
import { DEFAULT_PROVIDER_SCOPES } from "./protocol.ts";
import {
  approveInvitation,
  createInvitation,
  declineInvitation,
  endRelationship,
  listLiveGrants,
  narrowRelationship,
  previewInvitation,
  readProviderRelationship,
  requireLiveGrant,
  resolveProviderActor,
  resolveProviderConsoleAccess,
  revokeRelationship,
  saveProviderProfile,
  withdrawInvitation,
} from "./relations.ts";
import {
  cancelHandoff,
  createPackage,
  dismissHandoff,
  listClientTemplates,
  listProviderHandoffs,
  mapPackage,
  prepareHandoff,
  readClientProviders,
  readProviderClientDetail,
  startHandoff,
  updatePackage,
} from "./services.ts";

// Managed providers against a real Postgres and the in-memory Dual
// stand-in. One provider works for two independently owned client
// workspaces; an unrelated provider, an unlisted workspace and the clients
// themselves try every way in that they should not have. Every business,
// person and PDF is fictional; nothing reaches a network and no email is
// sent. Run with `npm run test:db`.

const SECRET = "managed-provider-dbtest-secret-0123456789";
let database: pg.Pool;
let workDir: string;
let storageService: StorageService;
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
const createdWorkspaces: string[] = [];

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
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-managed-provider-"));
  setEnv({
    APP_URL: "http://localhost:3100",
    DUAL_WORKSPACE_SECRET: SECRET,
    DUAL_WORKSPACE_STAND_IN_URL: undefined,
    EMAIL_CAPTURE_DIR: path.join(workDir, "outbox"),
    EMAIL_DRIVER: "capture",
    HOSTED_MODE: undefined,
    SIGNUDOC_MANAGED_PROVIDERS: undefined,
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: path.join(workDir, "storage"),
    VERCEL: undefined,
  });
  storageService = createStorageService();
});

after(async () => {
  // Envelopes keep a workspace from being deleted by other suites' cleanup,
  // so this suite's own go first, with everything that points at them.
  if (createdWorkspaces.length) {
    await database.query(
      `delete from public.managed_provider_handoffs
        where client_workspace_id = any($1) or provider_workspace_id = any($1)`,
      [createdWorkspaces],
    );
    await database.query(
      `delete from public.managed_provider_package_mappings where client_workspace_id = any($1)`,
      [createdWorkspaces],
    );
    await database.query(
      `delete from public.dual_tenant_agreement_templates where workspace_id = any($1)`,
      [createdWorkspaces],
    );
    await database.query(
      `delete from public.envelopes where workspace_id = any($1)`,
      [createdWorkspaces],
    );
    await database.query(
      `delete from public.dual_workspaces where id = any($1)`,
      [createdWorkspaces],
    );
  }

  await database.end();

  for (const [name, value] of envBefore) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  await rm(workDir, { force: true, recursive: true });
});

function harness() {
  let clock = Date.parse("2026-11-30T09:00:00Z");
  const standIn = new DualStandIn({ now: () => clock });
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
    sleep: (ms) =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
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
      transport: { bases: standIn.bases, fetch: standIn.fetch, sleep: noWait },
      workspace,
    });

  return {
    advance(ms: number) {
      clock += ms;
    },
    standIn,
    tenant,
    workspace,
  };
}

type Harness = ReturnType<typeof harness>;
type Owner = {
  email: string;
  organizationId: string;
  token: string;
  workspaceId: string;
};

async function signUp(h: Harness, name: string): Promise<Owner> {
  const email = `${name.toLowerCase().replace(/\W+/g, "-")}+${randomUUID().slice(0, 8)}@example.test`;
  const started = await startSignup(h.workspace, null, {
    consent: true,
    email,
    organizationName: name,
  });
  const token = started.session!.token;

  await confirmEmail(h.workspace, token, {
    code: h.standIn.latestCode(email, "confirm"),
  });

  const created = await createOrganization(h.workspace, token, {
    confirm: true,
    organizationName: name,
  });

  assert.ok(created.view.step === "active");

  const row = await database.query<{ id: string }>(
    "select id from public.dual_workspaces where organization_id = $1",
    [created.view.organization.id],
  );
  const workspaceId = row.rows[0]!.id;

  createdWorkspaces.push(workspaceId);

  return {
    email,
    organizationId: created.view.organization.id,
    token,
    workspaceId,
  };
}

/** A teammate of `owner`'s workspace, joined through Dual's (stand-in) invitation. */
async function teammate(
  h: Harness,
  owner: Owner,
  label: string,
): Promise<string> {
  const email = `${label}+${randomUUID().slice(0, 8)}@example.test`;
  const invited = await inviteTeammate(h.workspace, owner.token, {
    consent: true,
    email,
  });

  assert.equal(invited.state, "sent");

  const joined = await joinWithInvitation(h.workspace, null, {
    confirm: true,
    link: h.standIn.latestCode(email, "invite"),
  });

  assert.ok(joined.view.step === "active");

  return joined.session!.token;
}

async function samplePdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  pdf
    .addPage([612, 792])
    .drawText("A fictional quote variation for tiling work. QT-1042.", {
      font,
      x: 72,
      y: 720,
    });

  return pdf.save();
}

/** A one-role template of the client's own, saved from a draft as the client's owner would. */
async function clientTemplate(h: Harness, client: Owner, name: string) {
  const presence = await senderPresence(h.tenant(), client.token);
  const { envelopeId } = await createTenantDraft(h.tenant(), presence, {
    filename: "quote-variation.pdf",
    guests: [
      {
        email: `source+${randomUUID().slice(0, 8)}@example.test`,
        name: "Sample Customer",
      },
    ],
    pdf: await samplePdf(),
    recordVersion: 2,
    title: `${name} source`,
  });
  const saved = await saveTenantTemplate(h.tenant(), presence, envelopeId, {
    name,
    roleNames: ["Customer"],
  });

  return saved.id;
}

const ALL_SCOPES = [...DEFAULT_PROVIDER_SCOPES, "billing:usage"];

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (error: unknown) => {
    const actual =
      error instanceof WorkspaceError || error instanceof TenantError
        ? error.code
        : String(error);

    assert.equal(actual, code);
    return true;
  });
}

async function events(kind: string, providerWorkspaceId: string) {
  return (
    await database.query<{
      actor_role: string;
      actor_side: string;
      actor_wallet_id: string;
      actor_workspace_id: string;
      client_workspace_id: string | null;
    }>(
      `select actor_side, actor_workspace_id, actor_wallet_id, actor_role, client_workspace_id
         from public.managed_provider_events
        where kind = $1 and provider_workspace_id = $2 order by id`,
      [kind, providerWorkspaceId],
    )
  ).rows;
}

async function walletOf(workspaceId: string) {
  return (
    await database.query<{ wallet_id: string }>(
      "select wallet_id from public.dual_workspaces where id = $1",
      [workspaceId],
    )
  ).rows[0]!.wallet_id;
}

async function connect(
  h: Harness,
  provider: Owner,
  client: Owner,
  input: {
    collaborators: "owner" | "team";
    requested: string[];
    scopes: string[];
  },
) {
  const { code } = await createInvitation(h.workspace, provider.token, {
    action: "create",
    clientLabel: "Fictional client",
    collaborators: input.collaborators,
    scopes: input.requested,
  });

  return approveInvitation(h.workspace, client.token, {
    action: "approve",
    code,
    collaborators: input.collaborators,
    confirm: true,
    scopes: input.scopes,
  });
}

test("a provider works for two independently owned clients only through grants their owners approve, and loses each at once on revocation", async () => {
  const h = harness();
  const provider = await signUp(h, "Harbour Ops");
  const unrelated = await signUp(h, "Ironbark Services");
  const unlisted = await signUp(h, "Wattle Admin");
  const fernhill = await signUp(h, "Fernhill Tiling");
  const saltbush = await signUp(h, "Saltbush Glazing");
  const mailBefore = outbox.length;

  setEnv({
    SIGNUDOC_MANAGED_PROVIDERS: `${provider.organizationId},${unrelated.organizationId}`,
  });

  // A business admin by itself sees no other tenant: an unlisted workspace
  // has no console and cannot set one up; a listed one has none until set up.
  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, unlisted.token),
    null,
  );
  await rejectsWith(
    saveProviderProfile(h.workspace, unlisted.token, {
      displayName: "Wattle Admin",
    }),
    "not_found",
  );
  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, provider.token),
    null,
  );
  await rejectsWith(
    createInvitation(h.workspace, provider.token, {
      action: "create",
      clientLabel: "Too soon",
      collaborators: "owner",
      scopes: [],
    }),
    "wrong_step",
  );

  await saveProviderProfile(h.workspace, provider.token, {
    displayName: "Harbour Ops",
    supportContact: "help@harbour-ops.example",
  });
  await saveProviderProfile(h.workspace, unrelated.token, {
    displayName: "Ironbark Services",
  });

  const empty = await resolveProviderConsoleAccess(h.workspace, provider.token);

  assert.ok(empty);
  assert.deepEqual(empty.clients, []);
  assert.equal(empty.providerWorkspaceId, provider.workspaceId);
  assert.equal(empty.network, "sandbox");

  // A one-time code; only its hash is stored, and nothing is emailed.
  const fernhillCode = await createInvitation(h.workspace, provider.token, {
    action: "create",
    clientLabel: "Fernhill, quotes",
    collaborators: "team",
    scopes: ALL_SCOPES,
  });
  const stored = await database.query(
    "select * from public.managed_provider_invitations where id = $1",
    [fernhillCode.invitation.id],
  );

  assert.equal(
    JSON.stringify(stored.rows).includes(fernhillCode.code.replace(/-/g, "")),
    false,
  );
  assert.equal(JSON.stringify(stored.rows).includes(fernhillCode.code), false);

  // The code is no use to the provider itself, to anyone mistyping it, or
  // as anything but the client's owner's own decision.
  await rejectsWith(
    previewInvitation(h.workspace, provider.token, fernhillCode.code),
    "invalid_request",
  );
  await rejectsWith(
    previewInvitation(h.workspace, fernhill.token, "ABCDE-FGHJK-LMNPQ-RSTUV"),
    "not_found",
  );
  await rejectsWith(
    previewInvitation(h.workspace, fernhill.token, "not a code"),
    "invalid_request",
  );
  await rejectsWith(
    approveInvitation(h.workspace, fernhill.token, {
      action: "approve",
      code: fernhillCode.code,
      collaborators: "team",
      scopes: ALL_SCOPES,
    }),
    "invalid_request",
  );

  const preview = await previewInvitation(
    h.workspace,
    fernhill.token,
    fernhillCode.code,
  );

  assert.equal(preview.provider.displayName, "Harbour Ops");
  assert.equal(preview.provider.organizationId, provider.organizationId);
  assert.deepEqual(preview.requestedScopes, ALL_SCOPES);

  const fernhillGrant = await approveInvitation(h.workspace, fernhill.token, {
    action: "approve",
    code: fernhillCode.code,
    collaborators: "team",
    confirm: true,
    scopes: ALL_SCOPES,
  });

  // Used once.
  await rejectsWith(
    approveInvitation(h.workspace, fernhill.token, {
      action: "approve",
      code: fernhillCode.code,
      collaborators: "team",
      confirm: true,
      scopes: ALL_SCOPES,
    }),
    "not_found",
  );

  // The second client allows less than was asked, and cannot widen it.
  const saltbushCode = await createInvitation(h.workspace, provider.token, {
    action: "create",
    clientLabel: "Saltbush",
    collaborators: "owner",
    scopes: ["templates:read", "operations:metadata", "billing:usage"],
  });

  await rejectsWith(
    approveInvitation(h.workspace, saltbush.token, {
      action: "approve",
      code: saltbushCode.code,
      collaborators: "owner",
      confirm: true,
      scopes: ["handoffs:prepare"],
    }),
    "invalid_request",
  );
  await rejectsWith(
    approveInvitation(h.workspace, saltbush.token, {
      action: "approve",
      code: saltbushCode.code,
      collaborators: "team",
      confirm: true,
      scopes: ["operations:metadata"],
    }),
    "invalid_request",
  );

  const saltbushGrant = await approveInvitation(h.workspace, saltbush.token, {
    action: "approve",
    code: saltbushCode.code,
    collaborators: "owner",
    confirm: true,
    scopes: ["operations:metadata"],
  });

  // The projection carries the independent permissions and acceptance time
  // for each verified client identity.
  const access = await resolveProviderConsoleAccess(
    h.workspace,
    provider.token,
  );

  assert.ok(access);
  assert.deepEqual(
    access.clients.map((client) => client.workspaceId).sort(),
    [fernhill.workspaceId, saltbush.workspaceId].sort(),
  );
  const fernhillAccess = {
    acceptedAt: h.workspace.now(),
    billingGranted: true,
    grantId: fernhillGrant.relationshipId,
    name: "Fernhill Tiling",
    operationsGranted: true,
    organizationId: fernhill.organizationId,
    workspaceId: fernhill.workspaceId,
  };

  assert.deepEqual(
    access.clients.find((client) => client.workspaceId === fernhill.workspaceId),
    fernhillAccess,
  );
  assert.deepEqual(
    access.clients.find(
      (client) => client.workspaceId === saltbush.workspaceId,
    ),
    {
      acceptedAt: h.workspace.now(),
      billingGranted: false,
      grantId: saltbushGrant.relationshipId,
      name: "Saltbush Glazing",
      operationsGranted: true,
      organizationId: saltbush.organizationId,
      workspaceId: saltbush.workspaceId,
    },
  );

  // Each client keeps its own ownership: nothing about either workspace changed.
  for (const client of [fernhill, saltbush]) {
    const row = await database.query<{
      organization_id: string;
      wallet_id: string;
    }>(
      "select organization_id, wallet_id from public.dual_workspaces where id = $1",
      [client.workspaceId],
    );

    assert.equal(row.rows[0]!.organization_id, client.organizationId);
    assert.notEqual(
      row.rows[0]!.wallet_id,
      await walletOf(provider.workspaceId),
    );
  }

  // The unrelated provider, the unlisted admin and the clients themselves
  // see nothing of these grants, however they name them.
  const unrelatedAccess = await resolveProviderConsoleAccess(
    h.workspace,
    unrelated.token,
  );

  assert.ok(unrelatedAccess);
  assert.deepEqual(unrelatedAccess.clients, []);

  const unrelatedActor = await resolveProviderActor(
    h.workspace,
    unrelated.token,
  );

  for (const id of [
    fernhillGrant.relationshipId,
    saltbushGrant.relationshipId,
  ]) {
    await rejectsWith(
      requireLiveGrant(database, unrelatedActor, id),
      "not_found",
    );
    await rejectsWith(
      readProviderRelationship(database, unrelatedActor, id),
      "not_found",
    );
    await rejectsWith(
      readProviderClientDetail(database, unrelatedActor, id, Date.now()),
      "not_found",
    );
    await rejectsWith(
      listClientTemplates(database, unrelatedActor, id),
      "not_found",
    );
  }

  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, unlisted.token),
    null,
  );
  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, fernhill.token),
    null,
  );
  await rejectsWith(
    revokeRelationship(
      h.workspace,
      unrelated.token,
      fernhillGrant.relationshipId,
      { confirm: true },
    ),
    "not_found",
  );
  await rejectsWith(
    revokeRelationship(
      h.workspace,
      saltbush.token,
      fernhillGrant.relationshipId,
      { confirm: true },
    ),
    "not_found",
  );

  // A package, mapped to the first client's own template.
  const templateId = await clientTemplate(h, fernhill, "Quote variation");
  const providerActor = await resolveProviderActor(h.workspace, provider.token);
  const templates = await listClientTemplates(
    database,
    providerActor,
    fernhillGrant.relationshipId,
  );

  assert.deepEqual(
    templates.map((template) => [
      template.name,
      template.roleNames,
      template.unusable,
    ]),
    [["Quote variation", ["Customer"], null]],
  );
  // The second client did not allow its templates to be seen.
  await rejectsWith(
    listClientTemplates(database, providerActor, saltbushGrant.relationshipId),
    "forbidden",
  );

  const pkg = await createPackage(h.workspace, provider.token, {
    action: "create",
    approval: "none",
    brandLabel: "Prepared by Harbour Ops",
    kind: "quote_variation",
    name: "Quote variation",
    reminder: {
      expireAfterDays: 10,
      followUpAfterDays: 3,
      signingPeriodDays: 14,
    },
    signingRoles: [{ label: "Customer" }],
    titlePrefix: "Quote variation",
  });

  await mapPackage(h.workspace, provider.token, pkg.id, {
    action: "map",
    relationshipId: fernhillGrant.relationshipId,
    templateId,
  });
  await rejectsWith(
    mapPackage(h.workspace, provider.token, pkg.id, {
      action: "map",
      relationshipId: saltbushGrant.relationshipId,
      templateId,
    }),
    "forbidden",
  );
  // Another provider can neither use this package nor reach this client.
  await rejectsWith(
    mapPackage(h.workspace, unrelated.token, pkg.id, {
      action: "map",
      relationshipId: fernhillGrant.relationshipId,
      templateId,
    }),
    "not_found",
  );
  await rejectsWith(
    prepareHandoff(h.workspace, unrelated.token, pkg.id, {
      action: "prepare",
      reference: "QT-1",
      relationshipId: fernhillGrant.relationshipId,
    }),
    "not_found",
  );
  // A package needing approval does not fit a template that has none.
  await rejectsWith(
    updatePackage(h.workspace, provider.token, pkg.id, {
      action: "update",
      approval: "required",
      brandLabel: "Prepared by Harbour Ops",
      kind: "quote_variation",
      name: "Quote variation",
      reminder: {
        expireAfterDays: 10,
        followUpAfterDays: 3,
        signingPeriodDays: 14,
      },
      signingRoles: [{ label: "Customer" }, { label: "Site manager" }],
      titlePrefix: "Quote variation",
    }).then(() =>
      prepareHandoff(h.workspace, provider.token, pkg.id, {
        action: "prepare",
        reference: "QT-1042",
        relationshipId: fernhillGrant.relationshipId,
      }),
    ),
    "invalid_request",
  );
  await updatePackage(h.workspace, provider.token, pkg.id, {
    action: "update",
    approval: "none",
    brandLabel: "Prepared by Harbour Ops",
    kind: "quote_variation",
    name: "Quote variation",
    reminder: {
      expireAfterDays: 10,
      followUpAfterDays: 3,
      signingPeriodDays: 14,
    },
    signingRoles: [{ label: "Customer" }],
    titlePrefix: "Quote variation",
  });

  const { handoffId } = await prepareHandoff(
    h.workspace,
    provider.token,
    pkg.id,
    {
      action: "prepare",
      note: "Revised tiling scope for the ensuite.",
      reference: "QT-1042",
      relationshipId: fernhillGrant.relationshipId,
    },
  );

  // The client sees who prepared what; the provider and client actors are
  // recorded separately.
  const clientView = await readClientProviders(h.workspace, fernhill.token);

  assert.equal(clientView.canManage, true);
  assert.deepEqual(
    clientView.providers.map((row) => [
      row.displayName,
      row.status,
      row.scopes,
    ]),
    [["Harbour Ops", "active", ALL_SCOPES]],
  );
  assert.deepEqual(
    clientView.handoffs.map((row) => [
      row.title,
      row.display,
      row.roleNames,
      row.templateName,
    ]),
    [["Quote variation · QT-1042", "waiting", ["Customer"], "Quote variation"]],
  );
  assert.equal(
    (await readClientProviders(h.workspace, saltbush.token)).handoffs.length,
    0,
  );

  const [approved] = await events("grant_approved", provider.workspaceId);
  const [prepared] = await events("handoff_prepared", provider.workspaceId);

  assert.equal(approved!.actor_side, "client");
  assert.equal(approved!.actor_workspace_id, fernhill.workspaceId);
  assert.equal(approved!.actor_wallet_id, await walletOf(fernhill.workspaceId));
  assert.equal(prepared!.actor_side, "provider");
  assert.equal(prepared!.actor_workspace_id, provider.workspaceId);
  assert.equal(prepared!.actor_wallet_id, await walletOf(provider.workspaceId));
  assert.equal(prepared!.client_workspace_id, fernhill.workspaceId);

  // The provider cannot start it: its own owner presence is its own
  // workspace, never the client's.
  const providerPresence = await senderPresence(h.tenant(), provider.token);

  await rejectsWith(
    startHandoff(h.tenant(), providerPresence, handoffId, {
      action: "start",
      confirm: true,
      guests: [{ email: "customer@example.test", name: "Robin Customer" }],
    }),
    "not_found",
  );

  // The client's owner starts it, in their own session, from their own template.
  const clientPresence = await senderPresence(h.tenant(), fernhill.token);
  const started = await startHandoff(h.tenant(), clientPresence, handoffId, {
    action: "start",
    confirm: true,
    guests: [{ email: "customer@example.test", name: "Robin Customer" }],
  });
  const envelope = await database.query<{
    status: string;
    title: string;
    user_id: string | null;
    workspace_id: string;
  }>(
    "select workspace_id, user_id, status, title from public.envelopes where id = $1",
    [started.envelopeId],
  );

  assert.equal(envelope.rows[0]!.workspace_id, fernhill.workspaceId);
  assert.equal(envelope.rows[0]!.user_id, null);
  assert.equal(envelope.rows[0]!.status, "draft");
  assert.equal(envelope.rows[0]!.title, "Quote variation · QT-1042");
  assert.equal(
    started.redirectPath,
    `/workspace/agreements/${started.envelopeId}`,
  );
  await rejectsWith(
    startHandoff(h.tenant(), clientPresence, handoffId, {
      action: "start",
      confirm: true,
      guests: [],
    }),
    "conflict",
  );

  const [startedEvent] = await events("handoff_started", provider.workspaceId);

  assert.equal(startedEvent!.actor_side, "client");
  assert.equal(startedEvent!.actor_workspace_id, fernhill.workspaceId);

  // The provider sees the draft's status, never its id, guests or document.
  const providerHandoffs = await listProviderHandoffs(
    database,
    providerActor,
    Date.now(),
  );

  assert.deepEqual(
    providerHandoffs.map((row) => [row.title, row.display]),
    [["Quote variation · QT-1042", "draft"]],
  );
  assert.equal(
    JSON.stringify(providerHandoffs).includes(started.envelopeId),
    false,
  );
  assert.equal(
    JSON.stringify(providerHandoffs).includes("customer@example.test"),
    false,
  );

  // A second draft waits; then the client revokes.
  const waiting = await prepareHandoff(h.workspace, provider.token, pkg.id, {
    action: "prepare",
    reference: "QT-1043",
    relationshipId: fernhillGrant.relationshipId,
  });

  await narrowRelationship(
    h.workspace,
    fernhill.token,
    fernhillGrant.relationshipId,
    {
      action: "narrow",
      collaborators: "team",
      scopes: DEFAULT_PROVIDER_SCOPES,
    },
  );
  const narrowed = await resolveProviderConsoleAccess(
    h.workspace,
    provider.token,
  );

  assert.deepEqual(
    narrowed?.clients.find(
      (client) => client.workspaceId === fernhill.workspaceId,
    ),
    { ...fernhillAccess, billingGranted: false },
  );
  await rejectsWith(
    requireLiveGrant(
      database,
      providerActor,
      fernhillGrant.relationshipId,
      "billing:usage",
    ),
    "forbidden",
  );
  await rejectsWith(
    narrowRelationship(
      h.workspace,
      fernhill.token,
      fernhillGrant.relationshipId,
      { action: "narrow", collaborators: "team", scopes: ALL_SCOPES },
    ),
    "invalid_request",
  );

  await rejectsWith(
    revokeRelationship(
      h.workspace,
      fernhill.token,
      fernhillGrant.relationshipId,
      {},
    ),
    "invalid_request",
  );
  await revokeRelationship(
    h.workspace,
    fernhill.token,
    fernhillGrant.relationshipId,
    { confirm: true },
  );

  const afterRevoke = await resolveProviderConsoleAccess(
    h.workspace,
    provider.token,
  );

  assert.ok(afterRevoke);
  assert.deepEqual(
    afterRevoke.clients.map((client) => client.workspaceId),
    [saltbush.workspaceId],
  );
  await rejectsWith(
    requireLiveGrant(database, providerActor, fernhillGrant.relationshipId),
    "not_found",
  );
  await rejectsWith(
    listClientTemplates(database, providerActor, fernhillGrant.relationshipId),
    "not_found",
  );
  await rejectsWith(
    prepareHandoff(h.workspace, provider.token, pkg.id, {
      action: "prepare",
      reference: "QT-1044",
      relationshipId: fernhillGrant.relationshipId,
    }),
    "not_found",
  );
  await rejectsWith(
    cancelHandoff(h.workspace, provider.token, waiting.handoffId),
    "not_found",
  );

  const revokedDetail = await readProviderClientDetail(
    database,
    providerActor,
    fernhillGrant.relationshipId,
    Date.now(),
  );

  assert.equal(revokedDetail.grant.status, "revoked");
  assert.equal(revokedDetail.grant.live, false);
  assert.equal(revokedDetail.templates, null);
  assert.deepEqual(revokedDetail.handoffs, []);
  assert.deepEqual(
    await listProviderHandoffs(database, providerActor, Date.now()),
    [],
  );

  // What was waiting was withdrawn, and cannot be started.
  await rejectsWith(
    startHandoff(h.tenant(), clientPresence, waiting.handoffId, {
      action: "start",
      confirm: true,
      guests: [{ email: "customer@example.test", name: "Robin Customer" }],
    }),
    "conflict",
  );

  // Revoked for good; the client's history keeps it.
  await rejectsWith(
    revokeRelationship(
      h.workspace,
      fernhill.token,
      fernhillGrant.relationshipId,
      { confirm: true },
    ),
    "not_found",
  );
  assert.deepEqual(
    (await readClientProviders(h.workspace, fernhill.token)).providers.map(
      (row) => row.status,
    ),
    ["revoked"],
  );

  // The second client narrows to nothing: gone from operations at once.
  await narrowRelationship(
    h.workspace,
    saltbush.token,
    saltbushGrant.relationshipId,
    {
      action: "narrow",
      collaborators: "owner",
      scopes: [],
    },
  );
  await rejectsWith(
    narrowRelationship(
      h.workspace,
      saltbush.token,
      saltbushGrant.relationshipId,
      {
        action: "narrow",
        collaborators: "owner",
        scopes: ["operations:metadata"],
      },
    ),
    "invalid_request",
  );
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.clients,
    [],
  );

  // The provider ends the other relationship from its side.
  await endRelationship(
    h.workspace,
    provider.token,
    saltbushGrant.relationshipId,
    { confirm: true },
  );
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.grants,
    [],
  );

  // The client can reconnect and grant billing without operations status.
  const again = await connect(h, provider, fernhill, {
    collaborators: "owner",
    requested: ["operations:metadata", "billing:usage"],
    scopes: ["billing:usage"],
  });

  assert.notEqual(again.relationshipId, fernhillGrant.relationshipId);
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.clients,
    [
      {
        acceptedAt: h.workspace.now(),
        billingGranted: true,
        grantId: again.relationshipId,
        name: "Fernhill Tiling",
        operationsGranted: false,
        organizationId: fernhill.organizationId,
        workspaceId: fernhill.workspaceId,
      },
    ],
  );

  // Not one email was sent by any of this.
  assert.equal(outbox.length, mailBefore);
});

test("provider teammates work only for clients that allowed the team, and client teammates cannot approve or revoke", async () => {
  const h = harness();
  const provider = await signUp(h, "Coastline Admin Co");
  const teamClient = await signUp(h, "Banksia Roofing");
  const ownerOnlyClient = await signUp(h, "Mallee Electrical");

  setEnv({ SIGNUDOC_MANAGED_PROVIDERS: provider.organizationId });

  const providerMember = await teammate(h, provider, "provider-staff");

  // Before the owner sets the provider up, a teammate has no console at all.
  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, providerMember),
    null,
  );
  await rejectsWith(
    saveProviderProfile(h.workspace, providerMember, {
      displayName: "Staff attempt",
    }),
    "forbidden",
  );

  await saveProviderProfile(h.workspace, provider.token, {
    displayName: "Coastline Admin",
  });

  const team = await connect(h, provider, teamClient, {
    collaborators: "team",
    requested: ALL_SCOPES,
    scopes: ALL_SCOPES,
  });
  const ownerOnly = await connect(h, provider, ownerOnlyClient, {
    collaborators: "team",
    requested: ALL_SCOPES,
    scopes: ALL_SCOPES,
  });

  // The second client narrowed the provider to its owner only.
  await narrowRelationship(
    h.workspace,
    ownerOnlyClient.token,
    ownerOnly.relationshipId,
    {
      action: "narrow",
      collaborators: "owner",
      scopes: ALL_SCOPES,
    },
  );

  const memberAccess = await resolveProviderConsoleAccess(
    h.workspace,
    providerMember,
  );

  assert.ok(memberAccess);
  assert.equal(memberAccess.actor.role, "member");
  assert.deepEqual(
    memberAccess.clients.map((client) => client.workspaceId),
    [teamClient.workspaceId],
  );

  const ownerAccess = await resolveProviderConsoleAccess(
    h.workspace,
    provider.token,
  );

  assert.deepEqual(
    ownerAccess!.clients.map((client) => client.workspaceId).sort(),
    [teamClient.workspaceId, ownerOnlyClient.workspaceId].sort(),
  );

  const memberActor = await resolveProviderActor(h.workspace, providerMember);

  await rejectsWith(
    requireLiveGrant(database, memberActor, ownerOnly.relationshipId),
    "not_found",
  );

  // Owner-only provider actions stay with the provider's owner.
  await rejectsWith(
    createInvitation(h.workspace, providerMember, {
      action: "create",
      clientLabel: "Staff attempt",
      collaborators: "team",
      scopes: [],
    }),
    "forbidden",
  );
  await rejectsWith(
    createPackage(h.workspace, providerMember, {
      action: "create",
      approval: "none",
      brandLabel: "Staff",
      kind: "agreement",
      name: "Staff package",
      reminder: {
        expireAfterDays: 5,
        followUpAfterDays: 2,
        signingPeriodDays: 7,
      },
      signingRoles: [{ label: "Customer" }],
      titlePrefix: "Agreement",
    }),
    "forbidden",
  );
  await rejectsWith(
    endRelationship(h.workspace, providerMember, team.relationshipId, {
      confirm: true,
    }),
    "forbidden",
  );

  // A teammate can prepare for the client that allowed the team, once the
  // owner has mapped a package, and is recorded as a team member.
  const templateId = await clientTemplate(
    h,
    teamClient,
    "Roof repair variation",
  );
  const pkg = await createPackage(h.workspace, provider.token, {
    action: "create",
    approval: "none",
    brandLabel: "Prepared by Coastline Admin",
    kind: "quote_variation",
    name: "Roof variation",
    reminder: {
      expireAfterDays: 7,
      followUpAfterDays: 2,
      signingPeriodDays: 7,
    },
    signingRoles: [{ label: "Home owner" }],
    titlePrefix: "Roof variation",
  });

  await mapPackage(h.workspace, provider.token, pkg.id, {
    action: "map",
    relationshipId: team.relationshipId,
    templateId,
  });

  const prepared = await prepareHandoff(h.workspace, providerMember, pkg.id, {
    action: "prepare",
    reference: "RV-7",
    relationshipId: team.relationshipId,
  });
  const recorded = await events("handoff_prepared", provider.workspaceId);

  assert.equal(recorded.at(-1)!.actor_role, "member");
  assert.equal(recorded.at(-1)!.actor_side, "provider");
  assert.notEqual(
    recorded.at(-1)!.actor_wallet_id,
    await walletOf(provider.workspaceId),
  );
  await rejectsWith(
    prepareHandoff(h.workspace, providerMember, pkg.id, {
      action: "prepare",
      reference: "RV-8",
      relationshipId: ownerOnly.relationshipId,
    }),
    "not_found",
  );

  // On the client's side, a teammate can look but not decide.
  const clientMember = await teammate(h, teamClient, "client-staff");
  const memberView = await readClientProviders(h.workspace, clientMember);

  assert.equal(memberView.canManage, false);
  assert.equal(memberView.providers.length, 1);
  await rejectsWith(
    revokeRelationship(h.workspace, clientMember, team.relationshipId, {
      confirm: true,
    }),
    "forbidden",
  );

  const extraCode = await createInvitation(h.workspace, provider.token, {
    action: "create",
    clientLabel: "Extra",
    collaborators: "owner",
    scopes: [],
  });

  await rejectsWith(
    previewInvitation(h.workspace, clientMember, extraCode.code),
    "forbidden",
  );
  await rejectsWith(
    approveInvitation(h.workspace, clientMember, {
      action: "approve",
      code: extraCode.code,
      collaborators: "owner",
      confirm: true,
      scopes: [],
    }),
    "forbidden",
  );
  await rejectsWith(
    dismissHandoff(
      h.tenant(),
      await senderPresence(h.tenant(), provider.token),
      prepared.handoffId,
    ),
    "not_found",
  );
  // An already connected client cannot approve a second live grant.
  await rejectsWith(
    approveInvitation(h.workspace, teamClient.token, {
      action: "approve",
      code: extraCode.code,
      collaborators: "owner",
      confirm: true,
      scopes: [],
    }),
    "invalid_request",
  );
  await declineInvitation(h.workspace, teamClient.token, extraCode.code);
  await rejectsWith(
    previewInvitation(h.workspace, teamClient.token, extraCode.code),
    "not_found",
  );

  // The client's owner withdrawing team access ends the teammate's reach at once.
  await narrowRelationship(h.workspace, teamClient.token, team.relationshipId, {
    action: "narrow",
    collaborators: "owner",
    scopes: ALL_SCOPES,
  });
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, providerMember))!.clients,
    [],
  );
  await rejectsWith(
    cancelHandoff(h.workspace, providerMember, prepared.handoffId),
    "not_found",
  );
});

test("stale, wrong-network, expired and delisted grants are absent, whatever id is named", async () => {
  const h = harness();
  const provider = await signUp(h, "Riverbend Bookkeeping");
  const client = await signUp(h, "Quandong Plumbing");

  setEnv({ SIGNUDOC_MANAGED_PROVIDERS: provider.organizationId });
  await saveProviderProfile(h.workspace, provider.token, {
    displayName: "Riverbend",
  });

  // An invitation past its week no longer works, and can be withdrawn only while open.
  const late = await createInvitation(h.workspace, provider.token, {
    action: "create",
    clientLabel: "Late",
    collaborators: "owner",
    scopes: ["operations:metadata"],
  });

  // Made eight days ago (moving the clock instead would end the sessions too).
  await database.query(
    `update public.managed_provider_invitations
        set created_at = created_at - $2::bigint, expires_at = expires_at - $2::bigint
      where id = $1`,
    [late.invitation.id, 8 * 24 * 60 * 60 * 1000],
  );
  await rejectsWith(
    previewInvitation(h.workspace, client.token, late.code),
    "not_found",
  );
  await withdrawInvitation(h.workspace, provider.token, late.invitation.id);
  await rejectsWith(
    withdrawInvitation(h.workspace, provider.token, late.invitation.id),
    "not_found",
  );

  const grant = await connect(h, provider, client, {
    collaborators: "owner",
    requested: ["operations:metadata"],
    scopes: ["operations:metadata"],
  });
  const actor = await resolveProviderActor(h.workspace, provider.token);

  assert.equal((await listLiveGrants(database, actor)).length, 1);

  // Read on another network, nothing of it exists.
  const mainnet: WorkspaceContext = {
    ...h.workspace,
    transport: {
      ...h.workspace.transport,
      bases: { ...h.workspace.transport.bases, network: "mainnet" },
    },
  };
  const mainnetActor = { ...actor, network: "mainnet" as const };

  assert.deepEqual(await listLiveGrants(database, mainnetActor), []);
  await rejectsWith(
    requireLiveGrant(database, mainnetActor, grant.relationshipId),
    "not_found",
  );
  assert.equal(
    await resolveProviderConsoleAccess(mainnet, provider.token),
    null,
  );

  // A grant whose row says another network is not read on this one.
  await database.query(
    "update public.managed_provider_relationships set network = 'mainnet' where id = $1",
    [grant.relationshipId],
  );
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.clients,
    [],
  );
  await database.query(
    "update public.managed_provider_relationships set network = 'sandbox' where id = $1",
    [grant.relationshipId],
  );

  // A grant no longer bound to the client's owner and organization it was
  // approved by is stale, and absent.
  await database.query(
    "update public.managed_provider_relationships set client_organization_id = $2 where id = $1",
    [grant.relationshipId, "f".repeat(24)],
  );
  await rejectsWith(
    requireLiveGrant(database, actor, grant.relationshipId),
    "not_found",
  );
  assert.equal(
    (await readProviderRelationship(database, actor, grant.relationshipId))
      .live,
    false,
  );
  assert.deepEqual(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.clients,
    [],
  );
  await database.query(
    "update public.managed_provider_relationships set client_organization_id = $2 where id = $1",
    [grant.relationshipId, client.organizationId],
  );
  assert.equal(
    (await resolveProviderConsoleAccess(h.workspace, provider.token))!.clients
      .length,
    1,
  );

  // Ids that are not this provider's, or not ids at all.
  for (const id of [
    randomUUID(),
    "not-a-uuid",
    "",
    null,
    `${grant.relationshipId}'`,
  ]) {
    await rejectsWith(requireLiveGrant(database, actor, id), "not_found");
  }

  // Delisted by the operator: the console is gone at once, while the
  // client keeps its history and can still revoke.
  setEnv({ SIGNUDOC_MANAGED_PROVIDERS: "" });
  assert.equal(
    await resolveProviderConsoleAccess(h.workspace, provider.token),
    null,
  );
  await revokeRelationship(h.workspace, client.token, grant.relationshipId, {
    confirm: true,
  });
  assert.deepEqual(
    (await readClientProviders(h.workspace, client.token)).providers.map(
      (row) => row.status,
    ),
    ["revoked"],
  );
});
