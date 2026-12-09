import assert from "node:assert/strict";
import test from "node:test";
import {
  parseActionLogs,
  parseObjectHistory,
  parsePublicObject,
  parsePublicTemplate,
  parseTemplate,
} from "../dual-tenant/contract.ts";
import { tenantDataHash } from "../dual-tenant/snapshot.ts";
import {
  normalizeInput,
  privatePilotNativeInput,
  privatePilotProof,
  snapshot,
  templateDefinition,
  validateReadback,
  validateTemplate,
  verifyPrivatePilotProof,
  verifyReceipt,
} from "./native.ts";
const h = (char: string) => char.repeat(64);
const input = {
  runId: "run-accepted-1",
  buyerKeySha256: h("a"),
  sellerKeySha256: h("b"),
  termsSha256: h("c"),
  deliverySha256: h("d"),
  finalAcceptanceEventHash: h("e"),
};
const issuer = "0x" + "1".repeat(40),
  receipt = {
    objectId: "a".repeat(24),
    templateId: "b".repeat(24),
    actionId: "c".repeat(24),
    stateHash: "0x" + h("f"),
    changeId: "d".repeat(24),
    nonce: 42,
  };
function evidence(receiptInput = input) {
  const custom = snapshot(receiptInput),
    definition = templateDefinition(receiptInput);
  return {
    object: parsePublicObject({
      id: receipt.objectId,
      owner: issuer,
      template_id: receipt.templateId,
      custom,
      metadata: definition.object.metadata,
      nonce: 1,
      state_hash: receipt.stateHash,
    }),
    template: parsePublicTemplate({
      ...definition,
      id: receipt.templateId,
      factory: { max_supply: 1, minted_count: 1 },
    }),
    action: parseActionLogs({
      action_logs: [
        {
          id: receipt.actionId,
          status: "completed",
          name: "mint",
          account: issuer,
          nonce: "42",
          params: {
            data_hash: tenantDataHash(custom),
            template_id: receipt.templateId,
            num: "1",
          },
          affected_objects: [
            {
              id: receipt.objectId,
              template_id: receipt.templateId,
              next_state_hash: receipt.stateHash,
              state_change_id: receipt.changeId,
            },
          ],
        },
      ],
    })[0]!,
    history: parseObjectHistory({
      state_changes: [
        {
          id: receipt.changeId,
          action_id: receipt.actionId,
          action_name: "mint",
          object_id: receipt.objectId,
          current_owner: issuer,
          prev_nonce: 0,
          next_nonce: 1,
          next_state_hash: receipt.stateHash,
          prev_state_hash: "0x" + h("0"),
        },
      ],
    }),
  };
}
test("accepts real parser shapes and a nonzero owner nonce with public-only template fields", () => {
  const read = evidence();
  assert.equal(read.template.publicCustom, null);
  assert.equal(read.template.owner, null);
  validateReadback(input, issuer, receipt, read);
});
test("normalization validates named fields regardless of insertion order and rejects extras", () => {
  assert.deepEqual(
    normalizeInput({ ...input, jobId: "catalogue-100" }),
    normalizeInput({
      finalAcceptanceEventHash: input.finalAcceptanceEventHash,
      deliverySha256: input.deliverySha256,
      termsSha256: input.termsSha256,
      sellerKeySha256: input.sellerKeySha256,
      buyerKeySha256: input.buyerKeySha256,
      runId: input.runId,
    }),
  );
  assert.throws(() => normalizeInput({ ...input, buyerKeySha256: "" }));
  assert.throws(() =>
    normalizeInput({ ...input, runId: "private document text" }),
  );
  assert.throws(() =>
    normalizeInput({ ...input, plainText: "secret" } as typeof input),
  );
  assert.equal(
    normalizeInput({ ...input, jobId: "museum-attribution" }).jobId,
    "museum-attribution",
  );
  const frozen = normalizeInput(input);
  input.runId = "changed";
  assert.equal(frozen.runId, "run-accepted-1");
  input.runId = "run-accepted-1";
});
test("rejects changed nonce, extra public facts, history, and mutated template policy", () => {
  const cases = [
    (r: ReturnType<typeof evidence>) => {
      r.action.nonce = 0;
    },
    (r: ReturnType<typeof evidence>) => {
      r.object.custom!.buyer_name = "plaintext";
    },
    (r: ReturnType<typeof evidence>) => {
      r.history.more = true;
    },
    (r: ReturnType<typeof evidence>) => {
      r.template.rawActions.push({ name: "update" });
    },
    (r: ReturnType<typeof evidence>) => {
      r.action.params.to = issuer;
    },
    (r: ReturnType<typeof evidence>) => {
      r.history.changes[0]!.currentOwner = "0x" + "2".repeat(40);
    },
  ];
  for (const mutate of cases) {
    const read = evidence();
    mutate(read);
    assert.throws(() => validateReadback(input, issuer, receipt, read));
  }
});
test("private template preflight rejects widened public access and pre-existing supply", () => {
  const template = parseTemplate({
    ...templateDefinition(input),
    id: receipt.templateId,
    owner: issuer,
    factory: { max_supply: 1, minted_count: 0 },
  });
  validateTemplate(input, issuer, template, true, 0);
  assert.throws(() =>
    validateTemplate(
      input,
      issuer,
      { ...template, publicCustom: [...template.publicCustom!, "plaintext"] },
      true,
      0,
    ),
  );
  assert.throws(() =>
    validateTemplate(input, issuer, { ...template, mintedCount: 1 }, true, 0),
  );
});
test("reader verifies all four independent public reads", async () => {
  const read = evidence(),
    calls: string[] = [];
  await verifyReceipt(input, issuer, receipt, {
    object: async () => (calls.push("object"), read.object),
    template: async () => (calls.push("template"), read.template),
    action: async () => (calls.push("action"), read.action),
    history: async () => (calls.push("history"), read.history),
  });
  assert.deepEqual(calls.sort(), ["action", "history", "object", "template"]);
});
test("new non-workflow receipts expose only a salted fingerprint and holders can verify them", async () => {
  const salt = h("9");
  const privateInput = privatePilotNativeInput(input, issuer.toUpperCase(), salt);
  assert.deepEqual(snapshot(privateInput), { fingerprint: privateInput.fingerprint });
  assert.deepEqual(templateDefinition(privateInput).public_access.custom, ["fingerprint"]);
  assert.ok(!templateDefinition(privateInput).name.includes(input.runId));
  const read = evidence(privateInput);
  const proof = privatePilotProof(input, issuer, salt, receipt);
  await verifyPrivatePilotProof(proof, issuer, {
    object: async () => read.object,
    template: async () => read.template,
    action: async () => read.action,
    history: async () => read.history,
  });
  await assert.rejects(
    verifyPrivatePilotProof({ ...proof, salt: h("8") }, issuer, {
      object: async () => read.object,
      template: async () => read.template,
      action: async () => read.action,
      history: async () => read.history,
    }),
  );
  await assert.rejects(
    verifyPrivatePilotProof({ ...proof, unrelated: "must not be ignored" } as typeof proof, issuer, {
      object: async () => read.object,
      template: async () => read.template,
      action: async () => read.action,
      history: async () => read.history,
    }),
    /invalid private pilot proof/,
  );
});
