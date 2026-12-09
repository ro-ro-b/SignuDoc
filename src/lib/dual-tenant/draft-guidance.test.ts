import assert from "node:assert/strict";
import test from "node:test";
import { draftGuidance, firstInvitationGuests } from "./draft-guidance.ts";

const sandboxDraft = {
  mainnet: false,
  replacement: false,
  automaticInvitations: true,
  approvalRequired: false,
  guests: [{ name: "Riley" }, { name: "Jo" }],
};

test("a Sandbox draft reviews the document and fields before combined kickoff", () => {
  const steps = draftGuidance(sandboxDraft);
  const [review, fields, record] = steps;
  assert.deepEqual(steps.map(({ step }) => step), ["review", "fields", "record"]);
  assert.match(review!.detail, /guest email addresses and signing order/);
  assert.match(fields!.detail, /each guest has at least one Signature field/);
  assert.equal(record!.title, "Start and send");
  assert.match(record!.detail, /locks the fields.*Sandbox test balance/);
});

test("draft guidance distinguishes known fields, missing fields and a partial response", () => {
  const fields = (guests: Parameters<typeof draftGuidance>[0]["guests"]) =>
    draftGuidance({ ...sandboxDraft, guests })[1]!.detail;
  assert.match(fields([{ name: "Riley", hasSignatureField: true }, { name: "Jo", hasSignatureField: true }]), /Both guests have a Signature field.*Check where each guest signs/);
  assert.match(fields([{ name: "Riley", hasSignatureField: false }, { name: "Jo" }]), /Add a Signature field for Riley/);
  assert.match(fields([{ name: "Riley", hasSignatureField: false }, { name: "Jo", hasSignatureField: false }]), /Riley and Jo/);
  assert.doesNotMatch(fields([{ name: "Riley", hasSignatureField: true }, { name: "Jo" }]), /Both guests have/);
});

test("a Mainnet replacement keeps its fields and leads into its bound fee review", () => {
  const [, fields, record, separateSend] = draftGuidance({
    ...sandboxDraft,
    mainnet: true,
    replacement: true,
    approvalRequired: true,
    routing: "mixed:1,1",
  });
  assert.match(fields!.detail, /original field layout.*locked/);
  assert.doesNotMatch(fields!.detail, /Edit fields/);
  assert.equal(record!.title, "Review Mainnet fees and invitations");
  assert.match(record!.detail, /real funds.*Mainnet balance/);
  assert.equal(separateSend, undefined);
});

test("guidance retains the deliberate send for older agreement versions", () => {
  const [, , record, send] = draftGuidance({ ...sandboxDraft, automaticInvitations: false });
  assert.equal(record!.title, "Start the agreement");
  assert.equal(send!.title, "Send invitations");
  assert.match(send!.detail, /Once the record is confirmed.*select Send.*first guest.*previous signature is confirmed/);
});

test("kickoff shows only the guests whose turns start first", () => {
  const guests = ["Riley", "Jo", "Sam"];
  assert.deepEqual(firstInvitationGuests(guests, "ordered"), ["Riley"]);
  assert.deepEqual(firstInvitationGuests(guests, "parallel"), guests);
  assert.deepEqual(firstInvitationGuests(guests, "mixed:1,1,2"), ["Riley", "Jo"]);
  assert.deepEqual(firstInvitationGuests(guests, "mixed:1,2,2"), ["Riley"]);
  assert.deepEqual(firstInvitationGuests(["Riley"]), ["Riley"]);
});
