import assert from "node:assert/strict";
import test from "node:test";

import {
  draftPath,
  exactDraftRequest,
  pickupReady,
  savedChoice,
  trackedDraftFromStorage,
  type DraftGallery,
  type DraftRequest,
} from "./workspace-agent-draft-request-state.ts";

const target = {
  expectedWorkspace: "workspace-1",
  templateId: "template-1",
  grantId: "grant-1",
  requestId: "request-1",
};

const envelopeId = "18872a61-91d9-49a8-8bda-62e834c02648";
const reviewPath = `/workspace/agreements/${envelopeId}`;
const draft: DraftRequest = {
  templateId: target.templateId,
  grantId: target.grantId,
  requestId: target.requestId,
  templateName: "Fictional agreement",
  grantName: "Draft agent",
  title: "Sample agreement",
  createdAt: 10,
  status: "fulfilled",
  envelopeId,
  redirectPath: reviewPath,
};
const repeat = {
  templateId: target.templateId,
  grantId: target.grantId,
  templateSha256: "a".repeat(64),
  title: draft.title,
  guests: [{ name: "Fictional signer", email: "signer@example.test" }],
};
const gallery: DraftGallery = {
  workspaceId: target.expectedWorkspace,
  requests: [draft],
  grants: [{ id: target.grantId, name: draft.grantName, expiresAt: 30 }],
  pickups: [
    {
      templateId: target.templateId,
      grantId: target.grantId,
      pickupReadyUntil: 20,
    },
  ],
  savedChoices: [repeat],
};

test("review follows only the exact workspace, request, template and connection", () => {
  assert.equal(draftPath(exactDraftRequest(gallery, target)), reviewPath);
  for (const field of Object.keys(target) as (keyof typeof target)[]) {
    assert.equal(
      exactDraftRequest(gallery, { ...target, [field]: "other" }),
      null,
    );
  }
  assert.equal(draftPath({ ...draft, status: "pending" }), null);
  assert.equal(draftPath({ ...draft, status: "failed" }), null);
  assert.equal(
    draftPath({ ...draft, redirectPath: "/workspace/agreements/other" }),
    null,
  );
  assert.equal(
    draftPath({
      ...draft,
      envelopeId: "..",
      redirectPath: "/workspace/agreements/..",
    }),
    null,
  );
});

test("quick request requires complete saved recipients and template-scoped pickup", () => {
  const template = { id: target.templateId, roleNames: ["Buyer"] };
  assert.equal(savedChoice(gallery, template), repeat);
  assert.equal(savedChoice(gallery, { ...template, id: "other" }), undefined);
  assert.equal(
    savedChoice(gallery, { ...template, roleNames: ["Buyer", "Seller"] }),
    undefined,
  );
  assert.equal(
    savedChoice(gallery, { ...template, conditionalThreshold: 100 }),
    undefined,
  );
  const conditional = { ...repeat, routingValue: 0 };
  assert.equal(
    savedChoice(
      { ...gallery, savedChoices: [conditional] },
      { ...template, conditionalThreshold: 100 },
    ),
    conditional,
  );
  assert.equal(savedChoice({ ...gallery, grants: [] }, template), undefined);
  assert.equal(pickupReady(gallery, template.id, target.grantId, 19), true);
  assert.equal(pickupReady(gallery, template.id, target.grantId, 20), false);
  assert.equal(pickupReady(gallery, "other", target.grantId, 19), false);
  assert.equal(pickupReady(gallery, template.id, "other", 19), false);
});

test("browser recovery uses a workspace-scoped marker with identifiers only", () => {
  assert.deepEqual(
    trackedDraftFromStorage(
      JSON.stringify({ ...target, guests: repeat.guests }),
    ),
    target,
  );
  assert.equal(trackedDraftFromStorage("invalid"), null);
  assert.equal(
    trackedDraftFromStorage(JSON.stringify({ ...target, grantId: "" })),
    null,
  );
});
