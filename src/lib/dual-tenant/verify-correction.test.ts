import assert from "node:assert/strict";
import test from "node:test";

import { checkCorrection } from "../../../public/verify/tenant/correction-check.js";
import {
  canonicalJson,
  dataHash,
} from "../../../public/verify/tenant/record-check.js";

async function fixture(version: number) {
  const oldId = "1".repeat(24),
    withdrawnId = "2".repeat(24),
    owner = "0x" + "a".repeat(40);
  const organization = "3".repeat(24),
    source = "b".repeat(64),
    template = "4".repeat(24);
  const issued = {
    schema: `signudoc-tenant-agreement-v${version}`,
    organization_id: organization,
    stage: "issued",
    business_ref: "SDT-OLD000000001",
    source_sha256: source,
    manifest_sha256: "c".repeat(64),
    final_sha256: "",
    ...(version === 1
      ? { first_sha256: "", second_sha256: "" }
      : {
          signer_count: "2",
          signed_count: "0",
          previous_evidence_sha256: "",
          evidence_sha256: "",
        }),
  };
  const withdrawal = {
    schema: "signudoc-withdrawal-v1",
    business_ref: issued.business_ref,
    organization_id: organization,
    owner_address: owner,
    agreement_object_id: oldId,
    source_sha256: source,
    manifest_sha256: issued.manifest_sha256,
    confirmed_step: "issued",
    confirmed_action_id: "issue",
    confirmed_data_hash: await dataHash(issued),
    withdrawal: "withdrawn",
  };
  const mint = async (id: string, action: string, custom: object) => {
    const state = "0x" + "e".repeat(64);
    return {
      item: {
        id,
        owner,
        template_id: template,
        nonce: 1,
        state_hash: state,
        custom,
      },
      event: {
        id: action,
        status: "completed",
        name: "mint",
        account: owner,
        nonce: 8,
        params: {
          data_hash: await dataHash(custom),
          num: 1,
          template_id: template,
        },
        affected_objects: [
          {
            id,
            template_id: template,
            state_change_id: action + "-change",
            next_state_hash: state,
          },
        ],
      },
      change: {
        id: action + "-change",
        object_id: id,
        action_id: action,
        current_owner: owner,
        action_name: "mint",
        prev_nonce: 0,
        next_nonce: 1,
        next_state_hash: state,
      },
    };
  };
  const old = await mint(oldId, "issue", issued),
    withdrawn = await mint(withdrawnId, "withdraw", withdrawal);
  const record = {
    record_schema: "signudoc-tenant-record-v2",
    owner,
    organization_id: organization,
    business_ref: "SDT-NEW000000001",
    object_id: "5".repeat(24),
    stages: [
      {
        action_id: "replacement",
        snapshot: {
          source_sha256: source,
          correction: `v1:${oldId}:issue:${withdrawnId}:withdraw`,
        },
      },
    ],
  };
  const history = { state_changes: [old.change], next: "" };
  const read = async (path: string, query?: { id?: string }) => {
    const current =
      path.includes(withdrawnId) || query?.id === "withdraw" ? withdrawn : old;
    const json = path.includes("action-logs")
      ? { action_logs: [current.event] }
      : path.includes("state-changes")
        ? current === old
          ? history
          : { state_changes: [current.change] }
        : current.item;
    return { status: 200, json };
  };
  return {
    verify: () => checkCorrection({ read, record, canonicalJson, dataHash }),
    old,
    withdrawn,
    history,
    withdrawal,
  };
}

test("verifies v1 and v2 originals and their separate withdrawal mints", async () => {
  for (const version of [1, 2])
    assert.equal((await (await fixture(version)).verify()).status, "pass");
});

test("rejects extra history, a different state event, and a settled withdrawal for another issuance", async () => {
  const extra = await fixture(1);
  extra.history.next = "cursor";
  assert.equal((await extra.verify()).status, "fail");
  const mismatch = await fixture(2);
  mismatch.withdrawn.event.affected_objects[0]!.state_change_id = "elsewhere";
  assert.equal((await mismatch.verify()).status, "fail");
  const other = await fixture(2);
  other.withdrawal.confirmed_action_id = "another-issue";
  other.withdrawn.event.params.data_hash = await dataHash(other.withdrawal);
  assert.equal((await other.verify()).status, "fail");
});

test("an unlisted original state event remains pending", async () => {
  const pending = await fixture(2);
  pending.history.state_changes.length = 0;
  assert.equal((await pending.verify()).status, "behind");
});
