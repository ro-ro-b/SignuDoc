import assert from "node:assert/strict";
import test from "node:test";

import type { DbPool } from "../db/connection.ts";
import type { WorkspaceConfig } from "../dual-workspace/config.ts";
import { WorkspaceAccess } from "../dual-workspace/console.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import type { WorkspaceSession } from "../dual-workspace/session.ts";
import { runAgreementAction } from "./actions.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import { tenantContextFrom } from "./context.ts";
import { REQUIRED_SENDER_PERMISSIONS } from "./protocol.ts";

const organizationId = "a".repeat(24);
const otherOrganizationId = "b".repeat(24);
const walletId = "owner-wallet";
const address = `0x${"c".repeat(40)}`;
const envelopeId = "9ae666b3-c4a8-4951-b2ef-91076c983e04";
const review = "a".repeat(64);
const meta = { ipAddress: null, userAgent: null };
const ownerMember = {
  id: "owner-membership",
  wallet_id: walletId,
  invite_status: "accepted",
  role_name: "owner",
};
const account = {
  id: walletId,
  email_verified: true,
  activated: true,
  disabled: false,
  account: { address, controller: { custody: "custodial" } },
};
const organization = { id: organizationId, name: "Example" };
const permissions = [
  ...new Set(REQUIRED_SENDER_PERMISSIONS.map(([resource]) => resource)),
].map((resource) => ({
  resource,
  crud: { create: true, read: true, update: true, delete: true },
}));
const role = { name: "owner", permissions };
const scopedToken = (id: string) =>
  `fake.${Buffer.from(JSON.stringify({ org_id: id })).toString("base64url")}.fixture`;

function harness(
  overrides: {
    account?: typeof account;
    organization?: object;
    role?: typeof role;
    token?: string;
    network?: WorkspaceNetwork;
  } = {},
) {
  const requests: string[] = [];
  const orgPath = `/organizations/${organizationId}`;
  const identityReads = ["/wallets/me", orgPath, `${orgPath}/myrole`];
  const readReplies = new Map([
    [identityReads[0]!, overrides.account ?? account],
    [identityReads[1]!, overrides.organization ?? organization],
    [identityReads[2]!, overrides.role ?? role],
    [`${orgPath}/balance`, { amount: "0" }],
  ]);
  const config: WorkspaceConfig = {
    bases: {
      identity: "https://identity.example.test",
      mainnet: "https://mainnet.example.test",
      sandbox: "https://sandbox.example.test",
      network: overrides.network ?? "mainnet",
    },
    consoleUrlTemplate: "",
    fqdnSuffix: "example.test",
    key: Buffer.alloc(32),
    keyId: "fixture",
    secureCookies: true,
    standIn: true,
  };
  const accessToken = overrides.token ?? scopedToken(organizationId);
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    requests.push(`${init?.method} ${path}`);
    assert.equal(init?.method, "GET");
    assert.equal(
      new Headers(init.headers).get("authorization"),
      `Bearer ${accessToken}`,
    );
    assert.ok(
      readReplies.has(path),
      "Expected only scoped identity or balance reads",
    );
    return Response.json(readReplies.get(path));
  };
  const database = {
    async query(sql: string) {
      assert.match(sql.trim(), /^select\b/i);
      if (/to_regclass\('public.dual_tenant_agreement_kickoffs'\)/.test(sql))
        return { rows: [] };
      if (/to_regclass|information_schema/.test(sql))
        return { rows: [{ present: true }] };
      if (/FROM envelopes WHERE id/.test(sql))
        return { rows: [{ status: "draft", recordVersion: 2 }] };
      if (/FROM dual_tenant_agreements|from public.app_settings/.test(sql))
        return { rows: [] };
      assert.fail("Unexpected database access");
    },
  } as unknown as DbPool;
  const context = tenantContextFrom(config, {
    database,
    email: () => assert.fail("Unexpected email access"),
    storage: () => assert.fail("Unexpected storage access"),
    transport: { bases: config.bases, fetch: fetcher },
  });
  context.workspace.transport.fetch = fetcher;
  const session: WorkspaceSession = {
    row: {
      accessExpiresAt: 100_000,
      accessOrgId: organizationId,
      createdAt: 0,
      expiresAt: 100_000,
      id: "session",
      keyId: "fixture",
      lastSeenAt: 0,
      refreshLeaseId: null,
      refreshLeaseUntil: null,
      role: "owner",
      sealed: Buffer.alloc(0),
      stage: "active",
      version: 1,
      walletId,
      workspaceId: "workspace",
    },
    secrets: {
      accessToken,
      creationConsentAt: null,
      email: "owner@example.test",
      memberChoices: null,
      organizationName: null,
      ownedElsewhere: null,
      refreshToken: null,
      walletAddress: address,
    },
  };
  const presence: SenderPresence = {
    access: new WorkspaceAccess(context.workspace, session, organizationId),
    session,
    workspace: {
      activatedAt: 1,
      createdAt: 0,
      dispatchedAt: null,
      fqdn: "workspace.example.test",
      id: "workspace",
      lastProblem: null,
      organizationId,
      organizationName: "Example",
      status: "active",
      updatedAt: 1,
      walletAddress: address,
      walletId,
    },
  };
  return {
    context,
    presence,
    requests,
    identityReads: identityReads.map((path) => `GET ${path}`),
    start: (digest?: string) =>
      runAgreementAction(
        context,
        presence,
        envelopeId,
        {
          action: "record",
          mainnetReviewSha256: digest,
          kickoff: { confirm: true, expiresInDays: 14 },
        },
        meta,
      ),
    send: () =>
      runAgreementAction(
        context,
        presence,
        envelopeId,
        {
          action: "send",
          confirm: true,
          expiresInDays: 14,
        },
        meta,
      ),
  };
}

test("the reviewed Mainnet agreement recognizes a scoped legacy owner before record and send", async (t) => {
  // Pin the exact draft's fee review and a fixture sender. No transport can send mail.
  for (const [name, value] of Object.entries({
    SIGNUDOC_MAINNET_PILOT_ORG_ID: otherOrganizationId,
    SIGNUDOC_MAINNET_SINGLE_AGREEMENT: `${organizationId}:${envelopeId}:${review}`,
    SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_API_KEY: "fixture",
    SIGNUDOC_SINGLE_AGREEMENT_AGENTMAIL_INBOX_ID: "fixture@example.test",
  })) {
    const prior = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
  }

  const noReview = harness();
  await assert.rejects(noReview.start(), /review and approve.*Mainnet/i);
  await assert.rejects(noReview.start("e".repeat(64)), /pilot organization/i);
  assert.deepEqual(noReview.requests, []);

  const owner = harness({
    organization: { ...organization, members: [ownerMember] },
  });
  await assert.rejects(owner.start(review), /positive Mainnet balance/i);
  assert.deepEqual(owner.requests, [
    ...owner.identityReads,
    `GET /organizations/${organizationId}/balance`,
  ]);

  // The scoped role is sufficient when the provider omits the entire roster.
  const legacyWithoutRoster = harness({ token: "opaque-fixture-access-token" });
  await assert.rejects(
    legacyWithoutRoster.send(),
    /Record this agreement on Dual before sending/i,
  );
  assert.deepEqual(
    legacyWithoutRoster.requests,
    legacyWithoutRoster.identityReads,
  );

  const denials = [
    [
      "named nonowner",
      { role: { ...role, name: "member" } },
      /does not own this organization/i,
    ],
    [
      "explicit different owner",
      {
        organization: {
          ...organization,
          owner_id: "another-wallet",
          members: [ownerMember],
        },
      },
      /does not own this organization/i,
    ],
    [
      "conflicting accepted owners",
      {
        organization: {
          ...organization,
          members: [
            ownerMember,
            { ...ownerMember, id: "other-member", wallet_id: "other-wallet" },
          ],
        },
      },
      /does not own this organization/i,
    ],
    [
      "a roster listing this wallet as a member",
      {
        organization: {
          ...organization,
          members: [{ ...ownerMember, role_name: "member" }],
        },
      },
      /does not own this organization/i,
    ],
    [
      "wrong organization readback",
      { organization: { ...organization, id: otherOrganizationId } },
      /different organization/i,
    ],
    [
      "wrong token scope",
      { token: scopedToken(otherOrganizationId) },
      /different organization/i,
    ],
    [
      "another wallet",
      { account: { ...account, id: "another-wallet" } },
      /own account/i,
    ],
    [
      "another address",
      {
        account: {
          ...account,
          account: { ...account.account, address: `0x${"d".repeat(40)}` },
        },
      },
      /address is not the one/i,
    ],
    [
      "disabled account",
      { account: { ...account, disabled: true } },
      /disabled/i,
    ],
    [
      "unverified account",
      { account: { ...account, email_verified: false } },
      /not confirmed/i,
    ],
    [
      "inactive account",
      { account: { ...account, activated: false } },
      /does not own this organization/i,
    ],
    [
      "non-custodial account",
      {
        account: {
          ...account,
          account: {
            ...account.account,
            controller: { custody: "self-custodial" },
          },
        },
      },
      /not custodial/i,
    ],
    [
      "incomplete owner permissions",
      {
        role: {
          ...role,
          permissions: permissions.filter(
            ({ resource }) => resource !== "templates",
          ),
        },
      },
      /role does not allow templates.create/i,
    ],
  ] as const;
  for (const [description, overrides, refusal] of denials) {
    await t.test(description, async () => {
      const denied = harness(overrides);
      await assert.rejects(denied.start(review), refusal);
      assert.deepEqual(
        denied.requests,
        "token" in overrides ? [] : denied.identityReads,
      );
    });
  }
});

test("Sandbox and other uses still require an explicit organization owner ID", async () => {
  const sandbox = harness({ network: "sandbox" });
  await assert.rejects(sandbox.send(), /does not own this organization/i);
  const mainnet = harness();
  await assert.rejects(
    proveSender(mainnet.context, mainnet.presence),
    /does not own this organization/i,
  );
  const explicitOwner = harness({
    network: "sandbox",
    organization: { ...organization, owner_id: walletId },
  });
  await assert.rejects(
    explicitOwner.send(),
    /Record this agreement on Dual before sending/i,
  );
});
