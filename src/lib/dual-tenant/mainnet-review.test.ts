import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgreementFacts } from "../dual-human/agreement.ts";
import {
  invitationSenderConfigured,
  mainnetDeliveryConfigured,
  mainnetPilotOrganizationAllowed,
  mainnetReviewDigest,
  mainnetSigningWorkspaceUrl,
  mainnetSingleAgreementAllowed,
  mainnetSupportsDraft,
} from "./mainnet-review.ts";

const facts: AgreementFacts = {
  envelope: {
    completedAt: null,
    id: "draft-a",
    pageCount: 1,
    part11: false,
    sentAt: null,
    signatureLevel: "simple",
    signedPdfKey: null,
    signedPdfSha256: null,
    sourcePdfFilename: "brief.pdf",
    sourcePdfHash: "1".repeat(64),
    sourcePdfKey: "documents/brief",
    sourcePdfSizeBytes: 200,
    status: "draft",
    title: "Brief",
    userId: "owner",
  },
  copyRecipients: 0,
  fields: [
    {
      checked: null,
      groupId: null,
      height: 16,
      id: "field-a",
      imageKey: null,
      inputMethod: null,
      label: null,
      options: null,
      page: 1,
      required: true,
      signerId: "guest-a",
      submittedAt: null,
      type: "signature",
      value: null,
      width: 80,
      x: 12,
      y: 26,
    },
  ],
  pages: [{ heightPt: 792, pageNumber: 1, widthPt: 612 }],
  signers: [
    {
      consentedAt: null,
      email: "alba@example.test",
      hasAccessCode: false,
      id: "guest-a",
      name: "Alba",
      requireEmailCode: true,
      signedAt: null,
      signOrder: 1,
      status: "pending",
    },
  ],
};
const scope = {
  workspaceId: "workspace-a",
  organizationId: "org-a",
  recordVersion: 2,
  routing: "ordered" as const,
  approval: null,
};

test("the reviewed digest binds the precise draft, recipient, document bytes, field placement and recorded policies", () => {
  const digest = mainnetReviewDigest(facts, scope);
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(
    mainnetReviewDigest(
      {
        signers: facts.signers,
        pages: facts.pages,
        fields: facts.fields,
        envelope: facts.envelope,
        copyRecipients: 0,
      },
      { ...scope, routingDecision: null },
    ),
    digest,
  );
  const modified: AgreementFacts[] = [
    { ...facts, envelope: { ...facts.envelope, title: "Changed title" } },
    {
      ...facts,
      envelope: { ...facts.envelope, sourcePdfHash: "2".repeat(64) },
    },
    {
      ...facts,
      envelope: { ...facts.envelope, sourcePdfFilename: "replaced.pdf" },
    },
    {
      ...facts,
      signers: [{ ...facts.signers[0]!, email: "other@example.test" }],
    },
    { ...facts, signers: [{ ...facts.signers[0]!, signOrder: 2 }] },
    { ...facts, fields: [{ ...facts.fields[0]!, x: 20 }] },
  ];
  for (const changed of modified)
    assert.notEqual(mainnetReviewDigest(changed, scope), digest);
  for (const changed of [
    { ...scope, workspaceId: "workspace-b" },
    { ...scope, organizationId: "org-b" },
    { ...scope, recordVersion: 1 },
    { ...scope, predecessor: "record-a" },
    { ...scope, correction: "corrected-a" },
    { ...scope, routing: "parallel" as const },
    {
      ...scope,
      approval: { policy: "owner-v1" as const, templateSha256: "a".repeat(64) },
    },
    {
      ...scope,
      routingDecision: { threshold: 100, value: 50, template_id: "template-a" },
    },
  ])
    assert.notEqual(mainnetReviewDigest(facts, changed), digest);
});

test("delivery needs an explicit opt-in and a configured recipient-capable provider", async () => {
  const on = { SIGNUDOC_MAINNET_DELIVERY: "on" };
  const agent = {
    EMAIL_DRIVER: "agentmail",
    AGENTMAIL_API_KEY: "fixture-key",
    AGENTMAIL_INBOX_ID: "fixture@example.test",
  };
  const resend = { EMAIL_DRIVER: "resend", RESEND_API_KEY: "fixture-key" };
  const noSender = async () => ({ senderAddress: null });
  assert.equal(await invitationSenderConfigured(agent, noSender), true);
  assert.equal(
    await invitationSenderConfigured({ EMAIL_DRIVER: "capture" }, noSender),
    false,
  );
  for (const env of [
    agent,
    { ...on, EMAIL_DRIVER: "capture" },
    { ...on, EMAIL_DRIVER: "unknown" },
    { ...on, ...agent, AGENTMAIL_INBOX_ID: "" },
    { ...on, ...agent, AGENTMAIL_API_KEY: "" },
    { ...on, ...resend, RESEND_FROM_EMAIL: "Example <onboarding@resend.dev>" },
    { ...on, ...resend, RESEND_FROM_EMAIL: "invalid" },
    { ...on, ...resend },
    {
      ...on,
      ...resend,
      RESEND_API_KEY: "",
      RESEND_FROM_EMAIL: "sender@example.test",
    },
  ])
    assert.equal(await mainnetDeliveryConfigured(env, noSender), false);
  assert.equal(
    await mainnetDeliveryConfigured({ ...on, ...agent }, noSender),
    true,
  );
  assert.equal(
    await mainnetDeliveryConfigured(
      { ...on, ...resend, RESEND_FROM_EMAIL: "Sender <sender@example.test>" },
      noSender,
    ),
    true,
  );
  assert.equal(
    await mainnetDeliveryConfigured({ ...on, ...resend }, async () => ({
      senderAddress: "sender@example.test",
    })),
    true,
  );
  assert.equal(
    await mainnetDeliveryConfigured({ ...on, ...resend }, async () => {
      throw new Error("settings unavailable");
    }),
    false,
  );
});

test("the pilot restriction compares the exact organization and the deployment link carries no draft or session data", () => {
  assert.equal(mainnetPilotOrganizationAllowed("org-a", {}), true);
  assert.equal(
    mainnetPilotOrganizationAllowed("org-a", {
      SIGNUDOC_MAINNET_PILOT_ORG_ID: "org-a",
    }),
    true,
  );
  assert.equal(
    mainnetPilotOrganizationAllowed("org-b", {
      SIGNUDOC_MAINNET_PILOT_ORG_ID: "org-a",
      SIGNUDOC_MAINNET_PUBLIC_WORKSPACES: "1",
    }),
    false,
  );
  assert.equal(
    mainnetSigningWorkspaceUrl(
      "https://pilot.example.test/deep-path?draft=private#details",
    ),
    "https://pilot.example.test/workspace/switch",
  );
  for (const url of [
    undefined,
    "/workspace",
    "http://pilot.example.test",
    "https://user:pass@pilot.example.test",
    "javascript:void(0)",
  ])
    assert.equal(mainnetSigningWorkspaceUrl(url), null);
});


test("the single-agreement permission requires a complete exact organization, envelope and review digest", () => {
  const org = "1".repeat(24);
  const envelope = "11111111-2222-4333-8444-555555555555";
  const digest = "a".repeat(64);
  const exact = `${org}:${envelope}:${digest}`;
  const env = { SIGNUDOC_MAINNET_SINGLE_AGREEMENT: exact };
  assert.equal(mainnetSingleAgreementAllowed(org, envelope, digest, env), true);
  assert.equal(mainnetSingleAgreementAllowed("2".repeat(24), envelope, digest, env), false);
  assert.equal(mainnetSingleAgreementAllowed(org, "22222222-2222-4333-8444-555555555555", digest, env), false);
  assert.equal(mainnetSingleAgreementAllowed(org, envelope, "b".repeat(64), env), false);
  assert.equal(mainnetSingleAgreementAllowed(org, envelope, undefined, env), false);
  for (const configured of [undefined, org, `${org}:${envelope}`, `${exact}:`, `${exact},${exact}`]) {
    assert.equal(mainnetSingleAgreementAllowed(org, envelope, digest, {
      SIGNUDOC_MAINNET_SINGLE_AGREEMENT: configured,
    }), false);
  }
});

test("Mainnet supports private routing and approval policies without importing demo identities or test settlement", () => {
  for (const routing of ["ordered", "parallel", "mixed:1,1,2"] as const) {
    assert.equal(mainnetSupportsDraft(facts, { ...scope, routing, approval: { policy: "owner-v1", templateSha256: "a".repeat(64) } }, true), true);
  }
  assert.equal(mainnetSupportsDraft(facts, { ...scope, recordVersion: 1 }, false), false);
  assert.equal(mainnetSupportsDraft({ ...facts, envelope: { ...facts.envelope, signatureLevel: "advanced", signatureProvider: "sk-smart-id-demo" } }, scope, false), false);
});
