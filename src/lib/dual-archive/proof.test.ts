import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import type { TenantTransport } from "../dual-tenant/client.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  ARCHIVE_SCHEMA,
  archiveActionHash,
  archiveAnchor,
  archiveCopyCommitment,
  archiveDigest,
  archiveTemplate,
  proveArchiveReceipt,
  type ArchiveReceipt,
  type ArchiveSnapshot,
} from "./proof.ts";
import {
  archiveStorageConfirmationBytes,
  type ArchiveStorageTarget,
} from "./storage-terms.ts";

const objectId = "1".repeat(24);
const templateId = "2".repeat(24);
const owner = "0x" + "c".repeat(40);
const copies = {
  dualStorageId: "3".repeat(24),
  dualIpfsId: "4".repeat(24),
  ipfsPath: "/ipfs/bafybeia" + "a".repeat(51) + "/asset.json",
};
const initial: ArchiveSnapshot = {
  schema: ARCHIVE_SCHEMA,
  organization_id: "5".repeat(24),
  agreement_object_id: "6".repeat(24),
  completion_action_id: "agreement-completed",
  sealed_pdf_sha256: archiveDigest("PDF"),
  asset_sha256: archiveDigest("asset"),
  ciphertext_sha256: archiveDigest("ciphertext"),
  storage_receipt_sha256: archiveDigest(canonicalJson(copies)),
  revision: 1,
  retained_until: 1_800_000_000_000,
};
const second = {
  ...initial,
  revision: 2,
  retained_until: initial.retained_until + 86400000,
};
const target: ArchiveStorageTarget = {
  organizationId: initial.organization_id,
  archiveObjectId: objectId,
  previousActionId: "archive-2",
  revision: 3,
  ipfsPath: copies.ipfsPath,
  assetSha256: initial.asset_sha256,
  retainedUntil: second.retained_until + 86400000,
};
const confirmations = ["operator-a", "operator-b"].map((operatorId) => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const body = {
    schema: "signudoc-archive-storage-confirmation-v1" as const,
    operatorId,
    confirmedAt: second.retained_until,
    target,
  };
  return {
    ...body,
    signature: sign(
      null,
      archiveStorageConfirmationBytes(body),
      privateKey,
    ).toString("base64url"),
  };
});
const renewed = {
  ...second,
  revision: target.revision,
  retained_until: target.retainedUntil,
  storage_receipt_sha256: archiveCopyCommitment(copies, confirmations),
};

const stateHash = (revision: number) =>
  "0x" + archiveDigest("state-" + revision);
const changeId = (revision: number) => String(revision).repeat(24);
function receipt(snapshot: ArchiveSnapshot): ArchiveReceipt {
  const revision = snapshot.revision;
  return {
    templateId,
    objectId,
    actionId: "archive-" + revision,
    nonce: 100 + revision,
    stateHash: stateHash(revision),
    previousStateHash: revision > 1 ? stateHash(revision - 1) : null,
    stateChangeId: changeId(revision),
    feeWei: "2",
    snapshot,
  };
}

// Simulate the public HTTP responses, exercising the production transport and
// parsers for the archive's template, object, action logs and three state changes.
function readback(current = renewed, opaqueNames = false) {
  const first = { ...initial, ...(current.network && { network: current.network }) };
  const snapshots = [first, { ...first, revision: second.revision, retained_until: second.retained_until }, current];
  const template = archiveTemplate(
    archiveAnchor(first),
    opaqueNames ? initial.asset_sha256 : undefined,
  );
  const objectMetadata: Record<string, unknown> = {
    ...template.object.metadata,
  };
  const history = snapshots
    .map((snapshot) => {
      const r = receipt(snapshot);
      return {
        action_id: r.actionId as string | null,
        action_name: snapshot.revision === 1 ? "mint" : "update",
        current_owner: owner,
        id: r.stateChangeId,
        next_nonce: snapshot.revision,
        next_state_hash: r.stateHash as string | null,
        object_id: objectId,
        prev_nonce: snapshot.revision - 1,
        prev_state_hash: r.previousStateHash,
      };
    })
    .reverse();
  const actions = snapshots.map((snapshot) => {
    const r = receipt(snapshot);
    return {
      account: owner,
      affected_objects: [
        {
          id: objectId,
          template_id: templateId,
          state_change_id: r.stateChangeId,
          prev_state_hash: r.previousStateHash,
          next_state_hash: r.stateHash,
        },
      ],
      id: r.actionId,
      name: snapshot.revision === 1 ? "mint" : "update",
      nonce: r.nonce,
      params: {
        data_hash: archiveActionHash(snapshot),
        ...(snapshot.revision === 1
          ? { template_id: templateId, num: 1 }
          : { id: objectId }),
      },
      status: "completed",
      total_fee_wei: r.feeWei,
    };
  });
  const queriedActions: string[] = [];
  const transport: TenantTransport = {
    bases: {
      sandbox: "http://127.0.0.1:8100",
      identity: "http://127.0.0.1:8101",
      mainnet: "http://127.0.0.1:8102",
      network: current.network,
    },
    fetch: async (input, options) => {
      assert.equal(options?.method, "GET");
      const url = new URL(
        input instanceof Request ? input.url : input.toString(),
      );
      assert.equal(url.origin, current.network === "mainnet" ? transport.bases.mainnet : transport.bases.sandbox);
      switch (url.pathname) {
        case "/public/objects/" + objectId:
          return Response.json({
            id: objectId,
            custom: current,
            metadata: objectMetadata,
            owner,
            template_id: templateId,
            nonce: current.revision,
            state_hash: stateHash(current.revision),
          });
        case "/public/templates/" + templateId:
          return Response.json({
            ...template,
            id: templateId,
            factory: { max_supply: 1, minted_count: 1 },
          });
        case "/public/objects/" + objectId + "/state-changes":
          return Response.json({ state_changes: history });
        case "/public/action-logs": {
          const id = url.searchParams.get("id")!;
          queriedActions.push(id);
          return Response.json({
            action_logs: actions.filter((action) => action.id === id),
          });
        }
        default:
          throw new Error("Unexpected public readback request");
      }
    },
  };
  return {
    transport,
    actions,
    history,
    queriedActions,
    template,
    objectMetadata,
  };
}

test("Sandbox archive display names are opaque and their proofs still verify across renewal", async () => {
  const { transport, template, objectMetadata } = readback(renewed, true);
  assert.match(template.name, /^receipt-[0-9a-f]{32}$/);
  assert.deepEqual(template.object.metadata, { name: "Receipt" });
  assert.deepEqual(objectMetadata, { name: "Receipt" });
  assert.notEqual(
    template.name,
    archiveTemplate(archiveAnchor(initial), archiveDigest("other asset")).name,
  );
  assert.deepEqual(
    await proveArchiveReceipt(transport, owner, receipt(initial), true),
    renewed,
  );

  Object.assign(objectMetadata, { description: "Agreement" });
  await assert.rejects(
    proveArchiveReceipt(transport, owner, receipt(initial), true),
    /does not match/,
  );
  Reflect.deleteProperty(objectMetadata, "description");
  template.name = "receipt-" + "0".repeat(32);
  await assert.rejects(
    proveArchiveReceipt(transport, owner, receipt(initial), true),
    /does not match/,
  );
});

test("Mainnet archives use opaque names and retain legacy proof verification", async () => {
  const mint = { ...initial, network: "mainnet" as const };
  const latest = { ...renewed, network: "mainnet" as const };
  const opaque = readback(latest, true);
  assert.match(opaque.template.name, /^receipt-[0-9a-f]{32}$/);
  assert.deepEqual(opaque.template.object.metadata, { name: "Receipt" });
  assert.deepEqual(opaque.objectMetadata, { name: "Receipt" });
  assert.deepEqual(await proveArchiveReceipt(opaque.transport, owner, receipt(mint), true), latest);
  await assert.rejects(proveArchiveReceipt(opaque.transport, owner, receipt(initial), true), /different network/);

  const legacy = readback(latest);
  assert.match(legacy.template.name, /^sd-archive-[0-9a-f]{32}$/);
  assert.deepEqual(await proveArchiveReceipt(legacy.transport, owner, receipt(mint), true), latest);
});

test("old mint and renewal receipts recover through a later operator-confirmed term", async () => {
  assert.equal(archiveCopyCommitment(copies), initial.storage_receipt_sha256);
  assert.notEqual(
    renewed.storage_receipt_sha256,
    initial.storage_receipt_sha256,
  );
  assert.equal(
    archiveCopyCommitment(copies, [...confirmations].reverse()),
    renewed.storage_receipt_sha256,
  );
  for (const snapshot of [initial, second]) {
    const original = receipt(snapshot);
    const saved = structuredClone(original);
    const { transport, queriedActions } = readback();
    assert.deepEqual(
      await proveArchiveReceipt(transport, owner, original, true),
      renewed,
    );
    assert.deepEqual(queriedActions, [original.actionId, "archive-3"]);
    assert.deepEqual(original, saved);
    await assert.rejects(
      proveArchiveReceipt(transport, owner, original, false),
      /does not match/,
    );
  }
});

test("a later signed action with a different ciphertext commitment invalidates the original recovery receipt", async () => {
  const { transport } = readback({
    ...renewed,
    ciphertext_sha256: archiveDigest("different ciphertext"),
  });
  await assert.rejects(
    proveArchiveReceipt(transport, owner, receipt(initial), true),
    /does not match/,
  );
});

test("old receipts reject broken links, missing intermediate evidence and a contradictory latest action", async () => {
  const corruptions: Array<(fixture: ReturnType<typeof readback>) => void> = [
    ({ history }) => {
      history[0].prev_state_hash = stateHash(9);
    },
    ({ history }) => {
      history[0].prev_state_hash = null;
      history[1].next_state_hash = null;
    },
    ({ history }) => {
      history[1].action_id = null;
    },
    ({ actions }) => {
      actions[2].affected_objects[0].prev_state_hash = stateHash(9);
    },
  ];
  for (const corrupt of corruptions) {
    const fixture = readback();
    corrupt(fixture);
    await assert.rejects(
      proveArchiveReceipt(fixture.transport, owner, receipt(initial), true),
      /does not match/,
    );
  }
});

test("a historical unmarked Sandbox receipt cannot trigger Mainnet lookups", async () => {
  let reads = 0;
  await assert.rejects(
    proveArchiveReceipt(
      {
        bases: {
          identity: "https://api.dual.network",
          sandbox: "https://api-sandbox.dual.network",
          network: "mainnet",
        },
        fetch: async () => {
          reads++;
          throw new Error("unexpected");
        },
      },
      owner,
      receipt(initial),
    ),
    /different network/,
  );
  assert.equal(reads, 0);
});
