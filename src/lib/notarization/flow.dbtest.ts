import type { Policy } from "./settings.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { PDFDocument } from "pdf-lib";
import type pg from "pg";
import { openTestDatabase } from "../db/test-database.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { claimFaucet } from "../dual-workspace/faucet.ts";
import {
  startSignup,
  confirmEmail,
  createOrganization,
} from "../dual-workspace/flow.ts";
import {
  DualStandIn,
  FAUCET_GRANT_BASE_UNITS,
} from "../dual-workspace/stand-in.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { manageFairfax } from "./flow.ts";
import { sha, type Provider } from "./case.ts";
import type { FairfaxBinding } from "./fairfax.ts";
let database: pg.Pool;
before(async () => {
  database = await openTestDatabase();
});
after(async () => {
  await database?.end();
});
async function setup() {
  const now = Date.now(),
    stand = new DualStandIn({ now: () => now }),
    key = deriveWorkspaceKey("dedicated:fairfax-qa-unit-test-fixture-secret");
  const config = {
    bases: stand.bases,
    consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
    fqdnSuffix: "signudoc.test",
    key: key.key,
    keyId: key.keyId,
    secureCookies: true,
    standIn: true,
  };
  const transport = {
    bases: stand.bases,
    fetch: stand.fetch,
    sleep: async () => {},
  };
  const workspace = {
    config,
    database,
    now: () => now,
    sleep: async () => {},
    transport,
  };
  const c = tenantContextFrom(config, {
    database,
    workspace,
    transport,
    now: () => now,
    sleep: async () => {},
    settleDelaysMs: [0, 0, 0],
  });
  const email = `fairfax-${randomUUID()}@example.test`,
    name = "Fixture Fairfax QA";
  const signup = await startSignup(workspace, null, {
    consent: true,
    email,
    organizationName: name,
  });
  const token = signup.session!.token;
  await confirmEmail(workspace, token, {
    code: stand.latestCode(email, "confirm"),
  });
  const active = await createOrganization(workspace, token, {
    confirm: true,
    organizationName: name,
  });
  assert.ok(active.view.step === "active");
  await claimFaucet(workspace, token, {
    confirm: true,
    organizationId: active.view.organization.id,
    amount: FAUCET_GRANT_BASE_UNITS,
  });
  const presence = await senderPresence(c, token);
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("PRIVATE QA fixture document");
  const bytes = Buffer.from(await pdf.save());
  const policy: Policy = {
    caseId: randomUUID(),
    workspaceId: presence.workspace.id,
    organizationId: "or_fixture",
    sourceSha256: sha(bytes),
    signerEmail: "qa-signer@example.invalid",
    notaryName: "QA Fixture",
    notaryRegistration: "QA 1234",
    act: "jurat",
  };
  const binding: FairfaxBinding = {
    transactionId: "ot_" + randomUUID().replaceAll("-", ""),
    organizationId: policy.organizationId,
    externalId: policy.caseId,
    documentId: "do_fixture",
    trackingId: null,
    signerEmail: policy.signerEmail,
    signerId: "oc_fixture",
    sourceSha256: policy.sourceSha256,
    notaryName: policy.notaryName,
    notaryRegistration: policy.notaryRegistration,
    act: policy.act,
  };
  const finalSha = sha("Independently received test bytes");
  let sends = 0,
    accountOK = true,
    uncertain = false,
    verified = true;
  const facts: string[] = [];
  const provider: Provider = {
    async account() {
      if (!accountOK) throw Error();
    },
    async send(wire) {
      sends++;
      const claim = await database.query(
        "select c.request_sha256,c.attempted_at,a.receipt from dual_fairfax_cases c join dual_fairfax_actions a on a.grant_id=c.id and a.kind='grant' where c.id=$1",
        [policy.caseId],
      );
      assert.equal(claim.rows[0].request_sha256, sha(wire));
      assert.ok(claim.rows[0].receipt.objectId);
      assert.ok(claim.rows[0].attempted_at);
      assert.deepEqual(JSON.parse(wire), {
        draft: false,
        external_id: policy.caseId,
        payer: "sender",
        suppress_email: false,
        require_new_signer_verification: true,
        signers: [{ email: policy.signerEmail }],
        documents: [
          { resource: bytes.toString("base64"), requirement: "notarization" },
        ],
      });
      if (uncertain) throw Error();
      return binding.transactionId;
    },
    async bind(_, id) {
      assert.equal(id, binding.transactionId);
      return binding;
    },
    async verify(b, phase, sum) {
      assert.deepEqual(b, binding);
      assert.equal(sum, phase === "completed" ? finalSha : policy.sourceSha256);
      if (!verified) throw Error();
      facts.push(phase);
      return {
        provider: "Proof Fairfax",
        phase,
        organizationId: b.organizationId,
        transactionId: b.transactionId,
        documentId: b.documentId,
        ...(phase === "completed" ? { meetingId: "me_fixture" } : {}),
        pdfSha256: sum,
        byteLength: bytes.length,
      };
    },
  };
  const run = (input?: Parameters<typeof manageFairfax>[4]) =>
    manageFairfax(c, presence, policy, provider, input);
  const review = await run();
  assert.equal(review.state, "review");
  const auth = {
    action: "authorize" as const,
    review: review.review,
    pdf: bytes.toString("base64"),
    confirm: true as const,
  };
  const dispatch = { ...auth, action: "send" as const };
  return {
    c,
    presence,
    policy,
    provider,
    run,
    auth,
    dispatch,
    binding,
    finalSha,
    facts,
    sends: () => sends,
    uncertain: () => {
      uncertain = true;
    },
    account: (ok: boolean) => {
      accountOK = ok;
    },
    verified: (ok: boolean) => {
      verified = ok;
    },
  };
}
test("granted owner sends one exact request and proves separate provider and Dual completion; replay and stale review are refused or read-only", async () => {
  const f = await setup();
  await assert.rejects(() => f.run(f.dispatch));
  await assert.rejects(() => f.run({ ...f.auth, review: "0".repeat(64) }));
  assert.equal(f.sends(), 0);
  const grant = await f.run(f.auth);
  assert.equal(grant.state, "authorized");
  assert.ok(grant.authorized?.objectId);
  f.account(false);
  await assert.rejects(() => f.run(f.dispatch));
  assert.equal(f.sends(), 0);
  f.account(true);
  const settled = await Promise.allSettled([
    f.run(f.dispatch),
    f.run(f.dispatch),
  ]);
  assert.ok(
    settled.some((r) => r.status === "fulfilled" && r.value.state === "sent"),
  );
  assert.equal(f.sends(), 1);
  await f.run(f.dispatch);
  assert.equal(f.sends(), 1);
  f.verified(false);
  await assert.rejects(() =>
    f.run({ action: "complete", finalSha256: f.finalSha, confirm: true }),
  );
  let actions = await database.query(
    "select * from dual_fairfax_actions where grant_id=$1",
    [f.policy.caseId],
  );
  assert.equal(actions.rowCount, 1);
  f.verified(true);
  const done = await f.run({
    action: "complete",
    finalSha256: f.finalSha,
    confirm: true,
  });
  assert.equal(done.state, "completed");
  assert.equal(done.evidence?.pdfSha256, f.finalSha);
  assert.ok(done.completion?.objectId);
  assert.notEqual(done.authorized?.objectId, done.completion!.objectId);
  const again = await f.run({
    action: "complete",
    finalSha256: f.finalSha,
    confirm: true,
  });
  assert.deepEqual(again.completion, done.completion);
  assert.deepEqual((await f.run()).completion, done.completion);
  actions = await database.query(
    "select * from dual_fairfax_actions where grant_id=$1 order by kind",
    [f.policy.caseId],
  );
  assert.equal(actions.rowCount, 2);
  assert.equal(
    actions.rows[0].snapshot.grant_object_id,
    done.authorized?.objectId,
  );
  assert.ok(!JSON.stringify(actions.rows).includes(f.policy.signerEmail));
  assert.equal(f.sends(), 1);
});
test("lost create response blocks every second POST; a different transaction, wrong source, tampered binding or cross-workspace owner cannot certify completion", async () => {
  const f = await setup();
  await f.run(f.auth);
  f.uncertain();
  await assert.rejects(() => f.run(f.dispatch), /outcome is unknown/);
  assert.equal((await f.run(f.dispatch)).state, "reconcile");
  assert.equal(f.sends(), 1);
  await assert.rejects(() =>
    f.run({ action: "reconcile", transactionId: "ot_other" }),
  );
  f.verified(false);
  await assert.rejects(() =>
    f.run({ action: "reconcile", transactionId: f.binding.transactionId }),
  );
  f.verified(true);
  assert.equal(
    (
      await f.run({
        action: "reconcile",
        transactionId: f.binding.transactionId,
      })
    ).state,
    "sent",
  );
  assert.equal(f.sends(), 1);
  await assert.rejects(() =>
    manageFairfax(
      f.c,
      f.presence,
      { ...f.policy, workspaceId: "other" },
      f.provider,
    ),
  );
  await assert.rejects(() =>
    manageFairfax(
      f.c,
      f.presence,
      { ...f.policy, signerEmail: "other@example.invalid" },
      f.provider,
    ),
  );
  await database.query(
    "update dual_fairfax_cases set document_id='do_other' where id=$1",
    [f.policy.caseId],
  );
  await assert.rejects(
    () => f.run({ action: "complete", finalSha256: f.finalSha, confirm: true }),
    /binding/,
  );
});
