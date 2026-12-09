import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TENANT_STAGES,
  TENANT_V2_POLICY,
  TENANT_V2_SNAPSHOT_SCHEMA,
  type TenantStage,
} from "../dual-tenant/protocol.ts";
import { buildTenantSnapshot } from "../dual-tenant/snapshot.ts";
import type { TenantWrite } from "../dual-tenant/store.ts";
import { agreementProgressOf, type AgreementJournal } from "./agreements.ts";

const source = "1".repeat(64);
const manifest = "2".repeat(64);
const final = "3".repeat(64);
const agreement: AgreementJournal = {
  businessRef: "SDT-0123456789AB",
  organizationId: "a".repeat(24),
  manifest: Buffer.from("{}"),
  manifestSha256: manifest,
  sourceSha256: source,
  objectId: "b".repeat(24),
  policy: "legacy",
  signerCount: null,
  released: true,
  releaseProblem: null,
};
const now = 1_000_000_000;
const draft: Parameters<typeof agreementProgressOf>[0] = {
  agreement: null,
  approval: null,
  network: "sandbox",
  role: "owner",
  lifecycle: undefined,
  now,
  guests: [],
  writes: [],
  envelope: {
    id: "f1e456c1-9f35-47c7-a2cc-da18885cc5e9",
    title: "Quote amendment",
    completedAt: null,
    expiresAt: null,
    sentAt: null,
    signedPdfKey: null,
    signedPdfSha256: null,
    status: "draft",
  },
};

const writeOf = (
  stage: TenantStage,
  options: Partial<TenantWrite> = {},
): TenantWrite => ({
  attempt: 1,
  confirmedAt: now,
  credential: "session",
  dataHash: null,
  dispatch: "accepted",
  dispatchedAt: now,
  envelopeId: draft.envelope.id,
  facts: { action_id: `action-${stage}` },
  httpStatus: 200,
  lastProblem: null,
  nonce: 1,
  objectId: agreement.objectId,
  requestSha256: "4".repeat(64),
  resultId: `action-${stage}`,
  settled: "confirmed",
  snapshot: buildTenantSnapshot(agreement, stage, {
    source_sha256: source,
    manifest_sha256: manifest,
    first_sha256: "5".repeat(64),
    second_sha256: "6".repeat(64),
    final_sha256: final,
  }),
  step: stage,
  ...options,
});

test("draft next action follows the signed-in role and the selected network", () => {
  assert.deepEqual(agreementProgressOf(draft).next, {
    who: "workspace",
    label: "Start agreement on Dual",
  });
  const mainnet = { ...draft, network: "mainnet" as const };
  assert.deepEqual(agreementProgressOf(mainnet).next, {
    who: "workspace",
    label: "Review Mainnet fees",
  });
  const member = agreementProgressOf({ ...draft, role: "member" });
  assert.equal(member.next?.who, "others");
  assert.deepEqual(member.agreementHashes, []);
  assert.equal(member.href, `/workspace/agreements/${draft.envelope.id}`);
});

test("a saved draft stays current until recording begins; only matched issuance is recorded on Dual", () => {
  const getStep = (
    record: ReturnType<typeof agreementProgressOf>,
    id: string,
  ) => {
    const stage = record.steps.find((step) => step.id === id);
    assert.ok(stage);
    return stage;
  };
  for (const role of ["owner", "member"] as const) {
    for (const network of ["sandbox", "mainnet"] as const) {
      const fresh = agreementProgressOf({ ...draft, role, network });
      assert.equal(fresh.stage, "Draft");
      assert.equal(getStep(fresh, "draft").state, "current");
      assert.equal(getStep(fresh, "issued").state, "pending");
      assert.equal(getStep(fresh, "issued").title, "Record on Dual");
      assert.deepEqual(
        fresh.steps.filter((s) => s.state === "current").map((s) => s.id),
        ["draft"],
      );
    }
  }
  const setup = agreementProgressOf({
    ...draft,
    agreement: { ...agreement, objectId: null },
  });
  assert.equal(getStep(setup, "draft").state, "complete");
  assert.equal(getStep(setup, "issued").state, "current");
  assert.equal(getStep(setup, "issued").title, "Record on Dual");
  const waiting = agreementProgressOf({
    ...draft,
    agreement,
    writes: [writeOf("issued", { settled: null, dispatch: "accepted" })],
  });
  assert.equal(getStep(waiting, "issued").state, "current");
  assert.equal(getStep(waiting, "issued").title, "Awaiting Dual confirmation");
  const held = agreementProgressOf({
    ...draft,
    agreement,
    writes: [writeOf("issued", { objectId: "c".repeat(24) })],
  });
  assert.equal(getStep(held, "issued").state, "attention");
  assert.equal(getStep(held, "issued").title, "Record on Dual");
  const confirmed = agreementProgressOf({
    ...draft,
    agreement,
    writes: [writeOf("issued")],
  });
  assert.equal(getStep(confirmed, "issued").state, "complete");
  assert.equal(getStep(confirmed, "issued").title, "Recorded on Dual");
  assert.equal(confirmed.next?.label, "Send invitations");
});

test("a reviewed kickoff waits on SignuDoc while legacy and held drafts keep their owner action", () => {
  const kickoff = { state: "pending" as const };
  const started = { ...draft, agreement, kickoff };
  const waiting = agreementProgressOf(started);
  assert.equal(waiting.stage, "Recording on Dual");
  assert.equal(waiting.next?.who, "system");
  assert.equal(
    waiting.refs.some((r) => r.kind === "object"),
    false,
  );

  const confirmed = { ...started, writes: [writeOf("issued")] };
  for (const role of ["owner", "member"] as const) {
    const ready = agreementProgressOf({ ...confirmed, role });
    assert.equal(ready.stage, "Preparing invitations");
    assert.equal(ready.next?.who, "system");
    assert.equal(
      ready.steps.find((s) => s.id === "send")?.title,
      "Send invitations",
    );
    const held = agreementProgressOf({
      ...confirmed,
      role,
      kickoff: { state: "needs_owner", requiresOwnerClosure: true },
    });
    assert.equal(held.next?.who, role === "owner" ? "workspace" : "others");
    assert.equal(held.steps.find((s) => s.id === "send")?.state, "attention");
  }
  const legacy = agreementProgressOf({ ...confirmed, kickoff: undefined });
  assert.equal(legacy.stage, "Ready to send");
  assert.equal(legacy.next?.who, "workspace");
  const mismatched = agreementProgressOf({
    ...started,
    writes: [writeOf("issued", { objectId: "c".repeat(24) })],
  });
  assert.equal(mismatched.stage, "Agreement evidence held");
});

test("an unconfirmed or foreign issued action never leaks a named object or result ID", () => {
  for (const write of [
    writeOf("issued", { settled: null, dispatch: "uncertain" }),
    writeOf("issued", { objectId: "d".repeat(24) }),
    writeOf("issued", { facts: { action_id: "different-action" } }),
  ]) {
    const result = agreementProgressOf({
      ...draft,
      writes: [write],
      agreement,
    });
    assert.equal(
      result.refs.some(({ kind }) => kind === "object" || kind === "action"),
      false,
    );
    assert.equal(
      result.steps.find(({ id }) => id === "issued")?.refs.length,
      0,
    );
    assert.equal(result.next?.who, "workspace");
  }
});

test("the record exposes the exact final digest and confirmed legacy action chain", () => {
  const result = agreementProgressOf({
    ...draft,
    agreement,
    writes: TENANT_STAGES.map((stage) => writeOf(stage)),
    envelope: {
      ...draft.envelope,
      status: "completed",
      completedAt: now,
      signedPdfKey: "private/path",
      signedPdfSha256: final,
    },
  });
  assert.equal(result.stage, "Signed and sealed");
  assert.deepEqual(result.agreementHashes, [final]);
  assert.equal(result.next, null);
  assert.deepEqual(
    result.refs.map(({ value }) => value),
    [
      agreement.businessRef,
      agreement.objectId,
      "action-issued",
      final,
      "action-completed",
    ],
  );
  assert.equal(JSON.stringify(result).includes("private/path"), false);
});

test("hashes are withheld for conflicting evidence and source-only legacy records", () => {
  const input = {
    ...draft,
    agreement,
    writes: TENANT_STAGES.map((stage) => writeOf(stage)),
    envelope: {
      ...draft.envelope,
      status: "completed" as const,
      completedAt: now,
      signedPdfKey: "private/path",
      signedPdfSha256: source,
    },
  };
  const conflict = agreementProgressOf(input);
  assert.equal(conflict.stage, "Agreement evidence held");
  assert.deepEqual(conflict.agreementHashes, []);
  assert.equal(
    conflict.refs.some(
      ({ value }) => value === source || value === "action-completed",
    ),
    false,
  );
  const old = agreementProgressOf({
    ...input,
    agreement: null,
    writes: [],
    envelope: { ...input.envelope, signedPdfSha256: null },
  });
  assert.equal(old.stage, "Signed and sealed");
  assert.deepEqual(old.agreementHashes, []);
});

test("queued, notified, stale and expired invitations have different next actors", () => {
  const sent = {
    ...draft,
    envelope: { ...draft.envelope, status: "sent" as const },
  };
  const active = { status: "notified", signedAt: null, leasedAt: null };
  const queued = agreementProgressOf({
    ...sent,
    guests: [{ ...active, invitation: "pending" }],
  });
  assert.equal(queued.stage, "Invitation queued");
  assert.equal(queued.next?.who, "system");
  const notified = agreementProgressOf({
    ...sent,
    guests: [{ ...active, invitation: "sent" }],
  });
  assert.equal(notified.stage, "Out for signature");
  assert.equal(notified.next?.who, "others");
  const stale = agreementProgressOf({
    ...sent,
    role: "member",
    guests: [{ ...active, invitation: "leased", leasedAt: 1 }],
  });
  assert.equal(stale.stage, "Invitation delivery unconfirmed");
  assert.equal(stale.next?.who, "others");
  const expired = agreementProgressOf({
    ...sent,
    envelope: { ...sent.envelope, expiresAt: now / 1000 - 1 },
  });
  assert.equal(expired.stage, "Expired");
  assert.equal(expired.next, null);
});

test("a v2 close publishes only the confirmed closure for the exact issued object", () => {
  const issued = writeOf("issued");
  const input: Parameters<typeof agreementProgressOf>[0] = {
    ...draft,
    agreement: { ...agreement, policy: TENANT_V2_POLICY, signerCount: 1 },
    writes: [
      {
        ...issued,
        snapshot: {
          ...issued.snapshot!,
          schema: TENANT_V2_SNAPSHOT_SCHEMA,
          signer_count: "1",
          signed_count: "0",
          evidence_sha256: "",
          previous_evidence_sha256: "",
        },
      },
    ],
    lifecycle: {
      batchState: null,
      withdrawalState: null,
      correctionPending: false,
      withdrawalObjectId: null,
      withdrawalActionId: null,
      withdrawalAgreementId: null,
      withdrawalDecision: null,
      closurePolicy: true,
      closureConfirmed: true,
      closureKind: "declined",
      closureChecking: true,
      closureObjectId: "c".repeat(24),
      closureActionId: "verified-closure",
      closureAgreementId: agreement.objectId,
      closureDecision: "declined",
    },
    envelope: { ...draft.envelope, status: "declined" },
  };
  const closed = agreementProgressOf(input);
  assert.equal(closed.stage, "Closed");
  assert.equal(closed.next, null);
  assert.equal(
    closed.refs.find(({ label }) => label === "Closure action")?.value,
    "verified-closure",
  );
  const unbound = agreementProgressOf({
    ...input,
    lifecycle: { ...input.lifecycle!, closureAgreementId: "d".repeat(24) },
  });
  assert.equal(unbound.stage, "Declined");
  assert.equal(
    unbound.refs.some(({ value }) => value === "verified-closure"),
    false,
  );
});
