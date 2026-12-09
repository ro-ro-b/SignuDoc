import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { sealedTestDocument } from "../services/sealed-test-document.ts";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";

import {
  checkAgainstDual,
  dataHash as browserDataHash,
  OWNER_RULE_REPAIR,
  OWNER_UPDATE_POLICY,
  OWNER_UPDATE_POLICY_V2,
  RECORD_SCHEMA,
  RECORD_SCHEMA_V2,
  recordProblems,
  SNAPSHOT_KEYS_V2,
  SNAPSHOT_SCHEMA,
  SNAPSHOT_SCHEMA_V2,
  STAGES,
  stagesFor,
} from "../../../public/verify/tenant/record-check.js";
import { createMlDsaSealIdentity } from "../services/ml-dsa-certificate.ts";
import { saveSealedPdf } from "../services/pdf-seal.ts";
import { mountVerifierPage } from "./verifier-page-test-support.ts";
import { tenantDataHash } from "./snapshot.ts";

// The browser verifier (public/verify/tenant/record-check.js) and the second
// version of the public record: one to ten guests in turn, owner-update-v2.
// Every record here is built by this file alone, digests included, so the
// verifier is checked against the contract rather than against itself. No
// database, no network: Dual is a fake that records every path asked for.
// Run with `npm test`.

const hex = (character: string) => character.repeat(64);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const stateHash = (label: string) => `0x${sha(label)}`;
const refFor = (label: string) => `SDT-${sha(label).toUpperCase().slice(0, 12)}`;
const evidenceOf = (signature: number) => sha(`evidence ${String(signature)}`);

const ORIGIN = "https://api-sandbox.dual.network";
const ORG = "a".repeat(24);
const OWNER = `0x${"b".repeat(40)}`;
const OBJECT = "c".repeat(24);
const TEMPLATE = "d".repeat(24);
const STRANGER = `0x${"9".repeat(40)}`;
const FINAL = hex("5");
const OTHER_FILE = hex("8");
const SEAL = hex("7");
const NO_STATE = `0x${"0".repeat(64)}`;

const MINT = { access: { type: "private" }, name: "mint" };
const OWNER_RULE = [MINT, { name: "update" }];
const BOTH_PRIVATE = [MINT, { access: { type: "private" }, name: "update" }];

type Snapshot = Record<string, string>;
type Stage = {
  action_id: string;
  data_hash: string;
  next_state_hash: string | null;
  nonce: number;
  prev_state_hash: string | null;
  snapshot: Snapshot;
  stage: string;
  state_change_id: string;
};
type Published = {
  object_id: string;
  owner: string;
  stages: Stage[];
  template_id: string;
  [key: string]: unknown;
};

/** 0x + SHA-256 of {"custom": …} with the snapshot's keys sorted: written out here, not borrowed. */
function commit(snapshot: Snapshot): string {
  const sorted = Object.fromEntries(
    Object.entries(snapshot).sort(([left], [right]) => (left < right ? -1 : 1)),
  );

  return `0x${sha(JSON.stringify({ custom: sorted }))}`;
}

function rehash(record: Published) {
  for (const stage of record.stages) {
    stage.data_hash = commit(stage.snapshot);
  }
}

/** issued, signed_1 … signed_N, completed, exactly as the v2 contract has them. */
function v2Snapshots(count: number, ref: string): Snapshot[] {
  const base = (stage: string, signed: number) => ({
    schema: SNAPSHOT_SCHEMA_V2,
    business_ref: ref,
    stage,
    organization_id: ORG,
    source_sha256: hex("1"),
    manifest_sha256: hex("2"),
    signer_count: String(count),
    signed_count: String(signed),
  });
  const signings = Array.from({ length: count }, (_, at) => ({
    ...base(`signed_${String(at + 1)}`, at + 1),
    evidence_sha256: evidenceOf(at + 1),
    previous_evidence_sha256: at === 0 ? "" : evidenceOf(at),
    final_sha256: "",
  }));
  const last = signings[signings.length - 1]!;

  return [
    {
      ...base("issued", 0),
      evidence_sha256: "",
      previous_evidence_sha256: "",
      final_sha256: "",
    },
    ...signings,
    {
      ...base("completed", count),
      evidence_sha256: last.evidence_sha256,
      previous_evidence_sha256: last.previous_evidence_sha256,
      final_sha256: FINAL,
    },
  ];
}

function receipts(snapshots: Snapshot[], mintActionId?: string): Stage[] {
  return snapshots.map((snapshot, index) => ({
    stage: snapshot.stage!,
    action_id:
      index === 0 && mintActionId ? mintActionId : `action-${String(index)}`,
    // The account's numbers rise, not necessarily one by one.
    nonce: 20 + index * 3,
    data_hash: commit(snapshot),
    prev_state_hash: index === 0 ? null : stateHash(`state ${String(index)}`),
    next_state_hash: stateHash(`state ${String(index + 1)}`),
    state_change_id: `change-${String(index)}`,
    snapshot,
  }));
}

function v2Record(count: number): Published {
  const ref = refFor(`v2 ${String(count)}`);

  return {
    record_schema: RECORD_SCHEMA_V2,
    network: "dual-sandbox",
    dual_origin: ORIGIN,
    snapshot_schema: SNAPSHOT_SCHEMA_V2,
    policy: OWNER_UPDATE_POLICY_V2,
    signer_count: count,
    business_ref: ref,
    organization_id: ORG,
    owner: OWNER,
    template_id: TEMPLATE,
    template_sha256: hex("6"),
    object_id: OBJECT,
    final_sha256: FINAL,
    stages: receipts(v2Snapshots(count, ref)),
    seal: { certificate_sha256: SEAL },
    completed_on: "2026-11-18",
    provenance: "Published by the SignuDoc installation that sealed the PDF.",
  };
}

/** A v1 record (nine-field snapshots, four stages), as the release before publishes it. */
function v1Record(
  pins: Partial<Record<keyof typeof OWNER_RULE_REPAIR, string>> = {},
  policy?: string,
): Published {
  const ref = pins.business_ref ?? refFor("v1");
  const organizationId = pins.organization_id ?? ORG;
  const digests: Array<[string, string]> = [
    ["source_sha256", hex("1")],
    ["manifest_sha256", hex("2")],
    ["first_sha256", hex("3")],
    ["second_sha256", hex("4")],
    ["final_sha256", FINAL],
  ];
  const snapshots = STAGES.map((stage, index) => ({
    schema: SNAPSHOT_SCHEMA,
    business_ref: ref,
    stage,
    organization_id: organizationId,
    ...Object.fromEntries(
      digests.map(([key, value], at) => [key, at < index + 2 ? value : ""]),
    ),
  }));

  return {
    record_schema: RECORD_SCHEMA,
    network: "dual-sandbox",
    dual_origin: ORIGIN,
    snapshot_schema: SNAPSHOT_SCHEMA,
    ...(policy ? { policy } : {}),
    business_ref: ref,
    organization_id: organizationId,
    owner: pins.owner ?? OWNER,
    template_id: pins.template_id ?? TEMPLATE,
    template_sha256: hex("6"),
    object_id: pins.object_id ?? OBJECT,
    final_sha256: FINAL,
    stages: receipts(snapshots, pins.mint_action_id),
    seal: { certificate_sha256: SEAL },
  };
}

type HistoryRow = {
  action_id: string | null;
  action_name: string;
  current_owner: string;
  id: string | null;
  next_nonce: number | string;
  next_state_hash: string | null;
  object_id: string;
  prev_nonce: number | string;
  prev_state_hash: string;
};

/** The object's history as Dual lists it: one change per action, the owner in mixed case. */
function historyRows(record: Published): HistoryRow[] {
  return record.stages.map((stage, index) => ({
    action_id: stage.action_id,
    action_name: index === 0 ? "mint" : "update",
    current_owner: record.owner.toUpperCase().replace("0X", "0x"),
    id: stage.state_change_id,
    next_nonce: index + 1,
    next_state_hash: stage.next_state_hash,
    object_id: record.object_id,
    prev_nonce: index,
    prev_state_hash: stage.prev_state_hash ?? NO_STATE,
  }));
}

/**
 * The template's object as Dual's public route shows it (owner and
 * public_access left out): every snapshot key empty, and the app's metadata.
 */
function templateObject(record: Published) {
  return {
    custom: Object.fromEntries(
      Object.keys(record.stages[0]!.snapshot).map((key) => [key, ""]),
    ),
    metadata: {
      category: "signudoc-agreement",
      description:
        "One agreement's signing record, kept by SignuDoc: digests and Dual identifiers only. No names, email addresses or document contents.",
      name: `SignuDoc agreement ${String(record.business_ref)}`,
    },
  };
}

type DualChanges = {
  account?: string;
  actions?: unknown[];
  affected?: Partial<Record<number, Record<string, unknown>>>;
  custom?: unknown;
  factory?: Record<string, unknown>;
  history?: unknown;
  historyStatus?: number;
  logs?: Partial<Record<number, Record<string, unknown>>>;
  object?: Record<string, unknown>;
  objectNonce?: unknown;
  offline?: "all" | "history";
  owner?: string;
  stateHash?: unknown;
  template?: Record<string, unknown>;
};

/** Dual Sandbox's public routes, answering for `record` unless changed. */
function fakeDual(record: Published, changes: DualChanges = {}, origin = ORIGIN) {
  const paths: string[] = [];
  const limits: Array<string | null> = [];
  const last = record.stages[record.stages.length - 1]!;
  const getJson = async (href: string) => {
    const url = new URL(href);

    assert.equal(url.origin, origin);
    assert.ok(url.searchParams.get("_cb"), "always fresh");
    paths.push(url.pathname);

    const history = url.pathname === `/public/objects/${record.object_id}/state-changes`;

    if (changes.offline === "all" || (changes.offline === "history" && history)) {
      throw new TypeError("offline");
    }

    if (url.pathname === `/public/objects/${record.object_id}`) {
      return {
        json: {
          custom: "custom" in changes ? changes.custom : last.snapshot,
          id: record.object_id,
          nonce: "objectNonce" in changes ? changes.objectNonce : record.stages.length,
          owner: changes.owner ?? record.owner,
          state_hash: "stateHash" in changes ? changes.stateHash : last.next_state_hash,
          template_id: record.template_id,
          ...changes.object,
        },
        status: 200,
      };
    }

    if (history) {
      limits.push(url.searchParams.get("limit"));

      return {
        json: "history" in changes ? changes.history : { state_changes: historyRows(record) },
        status: changes.historyStatus ?? 200,
      };
    }

    if (url.pathname === `/public/templates/${record.template_id}`) {
      return {
        json: {
          actions: changes.actions ?? OWNER_RULE,
          factory: changes.factory ?? { max_supply: 1, minted_count: 1 },
          id: record.template_id,
          name: `signudoc-agreement-${String(record.business_ref).toLowerCase()}`,
          object: templateObject(record),
          ...changes.template,
        },
        status: 200,
      };
    }

    if (url.pathname === "/public/action-logs") {
      assert.equal(url.searchParams.get("limit"), "1");

      const index = record.stages.findIndex(
        (stage) => stage.action_id === url.searchParams.get("id"),
      );
      const stage = record.stages[index]!;

      return {
        json: {
          action_logs: [
            {
              account: changes.account ?? record.owner,
              affected_objects: [
                {
                  id: record.object_id,
                  next_state_hash: stage.next_state_hash,
                  prev_state_hash: stage.prev_state_hash,
                  state_change_id: stage.state_change_id,
                  ...changes.affected?.[index],
                },
              ],
              id: stage.action_id,
              name: index === 0 ? "mint" : "update",
              nonce: stage.nonce,
              params: { data_hash: stage.data_hash },
              status: "completed",
              ...changes.logs?.[index],
            },
          ],
        },
        status: 200,
      };
    }

    return { json: null, status: 404 };
  };

  return { getJson, limits, paths };
}

/** Checks `options.record` (the published one unless given) against a Dual that shows `published`. */
async function verify(
  published: Published,
  changes: DualChanges = {},
  options: { fileSha256?: string; record?: unknown; sealHolds?: boolean } = {},
) {
  const dual = fakeDual(published, changes);
  const result = await checkAgainstDual({
    fileSha256: options.fileSha256 ?? FINAL,
    getJson: dual.getJson,
    record: "record" in options ? options.record : published,
    sealHolds: options.sealHolds ?? true,
  });

  return { ...result, limits: dual.limits, paths: dual.paths };
}

const statusOf = (
  result: { checks: Array<{ id: string; status: string }> },
  id: string,
) => result.checks.find((item) => item.id === id)?.status;

const statuses = (result: { checks: Array<{ id: string; status: string }> }) =>
  result.checks.map((item) => [item.id, item.status]);

const ALL_PASS = [
  ["record", "pass"],
  ["file", "pass"],
  ["object", "pass"],
  ["template", "pass"],
  ["actions", "pass"],
  ["history", "pass"],
];

const stageAt = (record: Published, index: number) => record.stages[index]!;
const snapshotAt = (record: Published, index: number) => stageAt(record, index).snapshot;

// ---------------------------------------------------------------- valid

test("a v2 record of one, three or ten guests verifies, reading Dual's whole history with room for one more change", async () => {
  for (const count of [1, 3, 10]) {
    const record = v2Record(count);
    const stages = stagesFor(count);

    assert.deepEqual(stages, [
      "issued",
      ...Array.from({ length: count }, (_, at) => `signed_${String(at + 1)}`),
      "completed",
    ]);
    assert.deepEqual(recordProblems(record), [], `count ${String(count)}`);

    // Exactly the eleven fields, and the app, the browser and this file
    // agree on every stage's digest.
    for (const stage of record.stages) {
      assert.deepEqual(Object.keys(stage.snapshot), [...SNAPSHOT_KEYS_V2]);
      assert.equal(tenantDataHash(stage.snapshot), stage.data_hash);
      assert.equal(await browserDataHash(stage.snapshot), stage.data_hash);
    }

    const result = await verify(record);

    assert.equal(result.outcome, "pass", JSON.stringify(result.checks));
    assert.deepEqual(statuses(result), ALL_PASS);
    // The object, its template, each of its N + 2 actions, and its history,
    // read with a limit of N + 3 (never more than 13).
    assert.equal(result.paths.length, count + 5);
    assert.deepEqual(result.limits, [String(count + 3)]);
    assert.ok(Number(result.limits[0]) <= 13);
  }

  // Every count from one to ten.
  for (let count = 1; count <= 10; count += 1) {
    assert.equal((await verify(v2Record(count))).outcome, "pass", `count ${String(count)}`);
  }

  // What the checks say counts the actions.
  const ten = await verify(v2Record(10));

  assert.match(ten.checks.find((item) => item.id === "actions")!.title, /twelve actions/);
  assert.match(ten.checks.find((item) => item.id === "history")!.detail, /nonces 1 to 12/);
  assert.match(ten.checks.find((item) => item.id === "record")!.detail, /10 guests\.$/);
});

test("a v2 record does not rely on Dual's listing order or its spelling of numbers and hashes", async () => {
  const record = v2Record(3);
  const rows = historyRows(record);

  for (const changes of [
    { history: { state_changes: [...rows].reverse() } },
    {
      history: {
        state_changes: rows.map((row) => ({
          ...row,
          next_nonce: String(row.next_nonce),
          prev_nonce: String(row.prev_nonce),
        })),
      },
    },
    { actions: [{ name: "update" }, MINT] },
    { objectNonce: "5" },
    { stateHash: stageAt(record, 4).next_state_hash!.slice(2).toUpperCase() },
    { logs: { 2: { nonce: String(stageAt(record, 2).nonce) } } },
  ] satisfies DualChanges[]) {
    const result = await verify(record, changes);

    assert.equal(result.outcome, "pass", JSON.stringify(changes));
  }
});

// ---------------------------------------------------------------- refused before Dual

type Mutation = [label: string, change: (record: Published) => void];

// The record on its own: version, policy, count, identifiers, stages.
const RECORD_MUTATIONS: Mutation[] = [
  ["no count", (record) => delete record.signer_count],
  ["count zero", (record) => (record.signer_count = 0)],
  ["count eleven", (record) => (record.signer_count = 11)],
  ["count as text", (record) => (record.signer_count = "3")],
  ["count not whole", (record) => (record.signer_count = 2.5)],
  ["count one fewer", (record) => (record.signer_count = 2)],
  ["count one more", (record) => (record.signer_count = 4)],
  ["policy of v1", (record) => (record.policy = OWNER_UPDATE_POLICY)],
  ["no policy", (record) => delete record.policy],
  ["unknown policy", (record) => (record.policy = "owner-update-v3")],
  ["snapshot schema of v1", (record) => (record.snapshot_schema = SNAPSHOT_SCHEMA)],
  ["unknown record schema", (record) => (record.record_schema = "signudoc-tenant-record-v3")],
  ["record schema of v1", (record) => (record.record_schema = RECORD_SCHEMA)],
  ["a stage missing", (record) => record.stages.splice(2, 1)],
  ["a stage more", (record) => record.stages.splice(2, 0, structuredClone(stageAt(record, 2)))],
  [
    "two stages swapped",
    (record) => {
      [record.stages[1], record.stages[2]] = [stageAt(record, 2), stageAt(record, 1)];
    },
  ],
  ["a v1 stage name", (record) => (stageAt(record, 1).stage = "first_signed")],
  ["the same action twice", (record) => (stageAt(record, 2).action_id = stageAt(record, 1).action_id)],
  ["action numbers not rising", (record) => (stageAt(record, 3).nonce = stageAt(record, 2).nonce)],
  ["no action number", (record) => delete (stageAt(record, 3) as Partial<Stage>).nonce],
  ["an action id Dual does not issue", (record) => (stageAt(record, 1).action_id = "action 1")],
  ["a digest in capitals", (record) => (stageAt(record, 2).data_hash = `0x${stageAt(record, 2).data_hash.slice(2).toUpperCase()}`)],
  ["a digest without 0x", (record) => (stageAt(record, 2).data_hash = stageAt(record, 2).data_hash.slice(2))],
  ["a reference this site does not issue", (record) => (record.business_ref = "SDT-SHORT")],
  ["an organization that is not a Dual id", (record) => (record.organization_id = "organization")],
  ["an owner that is not an address", (record) => (record.owner = OWNER.toUpperCase())],
  ["an owner that is not text", (record) => (record.owner = [OWNER] as unknown as string)],
  ["the template is the object", (record) => (record.template_id = record.object_id)],
  ["no seal fingerprint", (record) => delete record.seal],
  ["no template digest", (record) => delete record.template_sha256],
  // Nothing beyond the agreed fields: no name, address or setting.
  ["the record naming its guests", (record) => (record.guests = [{ email: "guest@example.com" }])],
  [
    "a stage naming its guest",
    (record) => ((stageAt(record, 2) as Stage & { guest_email?: string }).guest_email = "guest@example.com"),
  ],
  ["a seal stating more", (record) => (record.seal = { certificate_sha256: SEAL, subject: "CN=someone" })],
  ["a final digest not the completed one", (record) => (record.final_sha256 = OTHER_FILE)],
  // The chain of states each stage names.
  ["a state change not named", (record) => (stageAt(record, 2).state_change_id = "")],
  ["the same state change twice", (record) => (stageAt(record, 3).state_change_id = stageAt(record, 2).state_change_id)],
  ["a resulting state not named", (record) => (stageAt(record, 4).next_state_hash = null)],
  ["the mint not from nothing", (record) => (stageAt(record, 0).prev_state_hash = stateHash("elsewhere"))],
  ["a stage not from the one before", (record) => (stageAt(record, 3).prev_state_hash = stateHash("elsewhere"))],
];

// The snapshots, each digest recomputed so only the snapshot rule can catch it.
const SNAPSHOT_MUTATIONS: Mutation[] = [
  ["a field more, a guest's email", (record) => (snapshotAt(record, 2).guest_email = "guest@example.com")],
  ["a field missing", (record) => delete snapshotAt(record, 2).previous_evidence_sha256],
  ["a field that is not text", (record) => ((snapshotAt(record, 1) as Record<string, unknown>).signer_count = 3)],
  ["a snapshot of v1", (record) => (snapshotAt(record, 0).schema = SNAPSHOT_SCHEMA)],
  ["another agreement", (record) => (snapshotAt(record, 3).business_ref = refFor("another"))],
  ["another organization", (record) => (snapshotAt(record, 4).organization_id = "e".repeat(24))],
  ["another stage named", (record) => (snapshotAt(record, 2).stage = "signed_3")],
  ["a count that is not canonical", (record) => (snapshotAt(record, 1).signer_count = "03")],
  ["a count changed at the end", (record) => (snapshotAt(record, 4).signer_count = "4")],
  ["issued counting a signature", (record) => (snapshotAt(record, 0).signed_count = "1")],
  ["a signature counted twice", (record) => (snapshotAt(record, 2).signed_count = "1")],
  ["completed counting fewer", (record) => (snapshotAt(record, 4).signed_count = "2")],
  ["the document changed", (record) => (snapshotAt(record, 2).source_sha256 = hex("9"))],
  ["the manifest changed at the end", (record) => (snapshotAt(record, 4).manifest_sha256 = hex("9"))],
  ["issued with evidence", (record) => (snapshotAt(record, 0).evidence_sha256 = evidenceOf(1))],
  ["issued with a final digest", (record) => (snapshotAt(record, 0).final_sha256 = FINAL)],
  ["the first signature naming one before it", (record) => (snapshotAt(record, 1).previous_evidence_sha256 = evidenceOf(0))],
  ["a signature naming another before it", (record) => (snapshotAt(record, 2).previous_evidence_sha256 = evidenceOf(9))],
  ["a signature without evidence", (record) => (snapshotAt(record, 3).evidence_sha256 = "")],
  [
    "evidence in capitals",
    (record) => {
      for (const index of [3, 4]) {
        snapshotAt(record, index).evidence_sha256 = evidenceOf(3).toUpperCase();
      }
    },
  ],
  ["a signature with a final digest", (record) => (snapshotAt(record, 2).final_sha256 = FINAL)],
  ["completed with other evidence", (record) => (snapshotAt(record, 4).evidence_sha256 = evidenceOf(2))],
  ["completed with another before it", (record) => (snapshotAt(record, 4).previous_evidence_sha256 = evidenceOf(1))],
  ["completed without a final digest", (record) => (snapshotAt(record, 4).final_sha256 = "")],
  ["completed with another final digest", (record) => (snapshotAt(record, 4).final_sha256 = OTHER_FILE)],
  [
    "the same evidence for two signatures",
    (record) => {
      snapshotAt(record, 2).evidence_sha256 = evidenceOf(1);
      snapshotAt(record, 3).previous_evidence_sha256 = evidenceOf(1);
      snapshotAt(record, 4).previous_evidence_sha256 = evidenceOf(1);
    },
  ],
];

// Consistent on their own, digests aside: caught by recomputing them, still before Dual.
const DIGEST_MUTATIONS: Mutation[] = [
  ["another stage's digest", (record) => (stageAt(record, 2).data_hash = stageAt(record, 1).data_hash)],
  [
    "every snapshot changed, the digests kept",
    (record) => {
      for (const stage of record.stages) stage.snapshot.source_sha256 = hex("9");
    },
  ],
];

test("a v2 record that does not hold together on its own is refused before Dual is asked anything", async () => {
  const published = v2Record(3);

  for (const [label, change] of [...RECORD_MUTATIONS, ...SNAPSHOT_MUTATIONS, ...DIGEST_MUTATIONS]) {
    const broken = structuredClone(published);

    change(broken);

    if (SNAPSHOT_MUTATIONS.some(([name]) => name === label)) {
      rehash(broken);
    }

    if (!DIGEST_MUTATIONS.some(([name]) => name === label)) {
      assert.ok(recordProblems(broken).length > 0, label);
    }

    const result = await verify(published, {}, { record: broken });

    assert.equal(result.outcome, "fail", label);
    assert.equal(statusOf(result, "record"), "fail", label);
    assert.deepEqual(result.paths, [], `${label}: Dual was asked`);
  }

  // The two that only a rule across stages can catch say so.
  const twice = structuredClone(published);

  SNAPSHOT_MUTATIONS.find(([name]) => name === "the same evidence for two signatures")![1](twice);
  rehash(twice);
  assert.deepEqual(recordProblems(twice), ["two signatures carry the same evidence"]);

  const changed = structuredClone(published);

  snapshotAt(changed, 2).source_sha256 = hex("9");
  rehash(changed);
  assert.deepEqual(recordProblems(changed), [
    "signed_2: the document's digests are not the issued ones",
  ]);

  // A record without its informational fields still verifies; one with more is refused.
  const plain = structuredClone(published);

  delete plain.network;
  delete plain.completed_on;
  delete plain.provenance;
  assert.equal((await verify(published, {}, { record: plain })).outcome, "pass");

  // Ten guests is the most; eleven is refused, whatever the stages.
  const eleven = v2Record(10);

  eleven.signer_count = 11;
  assert.ok(recordProblems(eleven).length > 0);
  assert.deepEqual((await verify(v2Record(10), {}, { record: eleven })).paths, []);
});

test("the wrong file, a seal that does not hold, or another network: Dual is not asked", async () => {
  const record = v2Record(3);

  // Another file's bytes.
  const otherFile = await verify(record, {}, { fileSha256: OTHER_FILE });

  assert.equal(otherFile.outcome, "fail");
  assert.equal(statusOf(otherFile, "file"), "fail");
  assert.deepEqual(otherFile.paths, []);

  // The seal did not hold on this device: the record and file are checked,
  // Dual is not read, and nothing about it is concluded.
  const unsealed = await verify(record, {}, { sealHolds: false });

  assert.equal(unsealed.outcome, "not_read");
  assert.deepEqual(statuses(unsealed), [
    ["record", "pass"],
    ["file", "pass"],
    ["object", "not_run"],
    ["template", "not_run"],
    ["actions", "not_run"],
    ["history", "not_run"],
  ]);
  assert.deepEqual(unsealed.paths, []);

  // ...and a wrong file is still a failure with an unsealed file.
  assert.equal((await verify(record, {}, { fileSha256: OTHER_FILE, sealHolds: false })).outcome, "fail");

  // Anywhere but Dual Sandbox.
  const elsewhere = await verify(record, {}, { record: { ...record, dual_origin: "https://evil.example" } });

  assert.equal(elsewhere.outcome, "fail");
  assert.deepEqual(elsewhere.paths, []);

  // Not an object at all.
  for (const target of [null, [], "record"]) {
    const result = await verify(record, {}, { record: target });

    assert.equal(result.outcome, "fail");
    assert.deepEqual(result.paths, []);
  }
});

// ---------------------------------------------------------------- what Dual shows

test("a v2 record verifies only while Dual shows exactly it: the object, its template and each of its actions", async () => {
  const record = v2Record(3);
  const expectFail = async (changes: DualChanges, id: string) => {
    const result = await verify(record, changes);

    assert.equal(result.outcome, "fail", `${id}: ${JSON.stringify(changes)}`);
    assert.equal(statusOf(result, id), "fail", `${id}: ${JSON.stringify(changes)}`);
  };
  const completed = snapshotAt(record, 4);

  // The object: owner, identity, the completed snapshot exactly, its state
  // and its nonce (N + 2: one change per action, nothing else).
  for (const changes of [
    { owner: STRANGER },
    { object: { id: "e".repeat(24) } },
    { object: { template_id: "e".repeat(24) } },
    { custom: { ...completed, signer_count: "4" } },
    { custom: { ...completed, signed_count: "2" } },
    { custom: { ...completed, guest_email: "guest@example.com" } },
    { custom: { ...completed, final_sha256: OTHER_FILE } },
    { custom: Object.fromEntries(Object.entries(completed).filter(([key]) => key !== "evidence_sha256")) },
    { custom: { ...snapshotAt(record, 2), signed_count: "3" } },
    { custom: null },
    { stateHash: stateHash("state 6") },
    { stateHash: null },
    { objectNonce: 6 },
    { objectNonce: 4 },
    { objectNonce: undefined },
    { objectNonce: "5.0" },
  ] satisfies DualChanges[]) {
    await expectFail(changes, "object");
  }

  // The template: a private mint and Dual's default owner update, one object.
  for (const changes of [
    { actions: BOTH_PRIVATE },
    { actions: [MINT, { access: { type: "org" }, name: "update" }] },
    { actions: [MINT, { name: "update", validators: [{ type: "owner" }] }] },
    { actions: [{ name: "mint" }, { name: "update" }] },
    { actions: [...OWNER_RULE, { name: "transfer" }] },
    { factory: { max_supply: 2, minted_count: 1 } },
    { factory: { max_supply: 1, minted_count: 0 } },
    { factory: { max_supply: 1 } },
    { template: { id: "e".repeat(24) } },
  ] satisfies DualChanges[]) {
    await expectFail(changes, "template");
  }

  // Its public projection: named for this agreement, its object starting
  // from the eleven fields all empty, with the app's metadata.
  const starting = templateObject(record);
  const ref = String(record.business_ref);

  for (const template of [
    { name: `signudoc-agreement-${refFor("another").toLowerCase()}` },
    { name: `signudoc-agreement-${ref}` },
    { object: { ...starting, custom: { ...starting.custom, guest_email: "" } } },
    { object: { ...starting, custom: { ...starting.custom, stage: "issued" } } },
    { object: { metadata: starting.metadata } },
    { object: { ...starting, metadata: { ...starting.metadata, name: `SignuDoc agreement ${ref.toLowerCase()}` } } },
    { object: { ...starting, metadata: { ...starting.metadata, category: "agreement" } } },
    { object: { custom: starting.custom } },
  ]) {
    await expectFail({ template }, "template");
  }

  // Whatever Dual adds to the metadata may stay.
  const added = await verify(record, {
    template: { object: { ...starting, metadata: { ...starting.metadata, image: "" } } },
  });

  assert.equal(added.outcome, "pass", JSON.stringify(added.checks));

  // Each action: settled, by the owner, at its number (read strictly), a
  // mint then updates, committing to its own snapshot, on this one object,
  // naming the state change and states the record names.
  for (const changes of [
    { account: STRANGER },
    { logs: { 2: { nonce: stageAt(record, 2).nonce + 1 } } },
    { logs: { 2: { nonce: `0x${stageAt(record, 2).nonce.toString(16)}` } } },
    { logs: { 1: { name: "mint" } } },
    { logs: { 0: { name: "update" } } },
    { logs: { 2: { params: { data_hash: stageAt(record, 1).data_hash } } } },
    { logs: { 2: { params: {} } } },
    { logs: { 2: { status: "failed" } } },
    { logs: { 3: { id: "another-action" } } },
    { logs: { 2: { affected_objects: [] } } },
    {
      logs: {
        2: {
          affected_objects: [
            { id: record.object_id, next_state_hash: stageAt(record, 2).next_state_hash },
            { id: "e".repeat(24) },
          ],
        },
      },
    },
    { affected: { 2: { id: "e".repeat(24) } } },
    { affected: { 2: { state_change_id: "another-change" } } },
    { affected: { 2: { state_change_id: undefined } } },
    { affected: { 2: { prev_state_hash: stateHash("elsewhere") } } },
    { affected: { 3: { next_state_hash: stateHash("elsewhere") } } },
  ] satisfies DualChanges[]) {
    await expectFail(changes, "actions");
  }

  // Not settled yet: not verified, not failed.
  for (const changes of [
    { logs: { 4: { status: "pending" } } },
    { custom: snapshotAt(record, 3) },
  ] satisfies DualChanges[]) {
    const result = await verify(record, changes);

    assert.equal(result.outcome, "behind", JSON.stringify(changes));
  }

  // Dual cannot be read: nothing concluded.
  const offline = await verify(record, { offline: "all" });

  assert.equal(offline.outcome, "unavailable");
  assert.equal(statusOf(offline, "record"), "pass");
  assert.equal(statusOf(offline, "object"), "unavailable");
});

test("a v2 object's whole public history is its N + 2 actions in order, and nothing else", async () => {
  const record = v2Record(3);
  const rows = historyRows(record);
  const at = (index: number, change: Record<string, unknown>) =>
    rows.map((row, position) => (position === index ? { ...row, ...change } : row));
  const extra = {
    ...rows[4]!,
    action_id: "e".repeat(24),
    action_name: "permit",
    id: "change-5",
    next_nonce: 6,
    next_state_hash: stateHash("state 6"),
    prev_nonce: 5,
    prev_state_hash: rows[4]!.next_state_hash,
  };

  for (const history of [
    // One more change: a permit, a grant, a transfer.
    { state_changes: [...rows, extra] },
    { state_changes: [...rows, { ...extra, action_name: "grant" }] },
    { state_changes: [...rows, { ...extra, action_name: "transfer", current_owner: STRANGER }] },
    // A change in place of one of its actions, or with no action behind it.
    { state_changes: at(2, { action_id: extra.action_id, action_name: "permit" }) },
    { state_changes: at(2, { action_id: null }) },
    { state_changes: at(3, { action_name: "transfer", current_owner: STRANGER }) },
    // Its actions in the wrong order.
    {
      state_changes: at(1, { action_id: rows[2]!.action_id }).map((row, position) =>
        position === 2 ? { ...row, action_id: rows[1]!.action_id } : row,
      ),
    },
    // A cursor to more, the same change twice, another object's.
    { next: "cursor", state_changes: rows },
    { state_changes: [...rows, rows[4]!] },
    { state_changes: at(0, { object_id: TEMPLATE }) },
    // Another state change, nonce, owner or state.
    { state_changes: at(2, { id: "another-change" }) },
    { state_changes: at(2, { id: null }) },
    { state_changes: at(2, { prev_nonce: 1 }) },
    { state_changes: at(2, { next_nonce: 4 }) },
    { state_changes: at(1, { current_owner: STRANGER }) },
    { state_changes: at(4, { next_state_hash: stateHash("elsewhere") }) },
    { state_changes: at(3, { prev_state_hash: stateHash("elsewhere") }) },
    // Fewer, but not the first ones.
    { state_changes: rows.slice(1) },
    // Not a history.
    { state_changes: null },
    [],
  ]) {
    const result = await verify(record, { history });

    assert.equal(result.outcome, "fail", JSON.stringify(history));
    assert.equal(statusOf(result, "history"), "fail", JSON.stringify(history));
  }

  assert.equal((await verify(record, { historyStatus: 500 })).outcome, "fail");

  // Dual has not listed the latest change yet: not verified yet, never a pass.
  const lagging = await verify(record, { history: { state_changes: rows.slice(0, 4) } });

  assert.equal(lagging.outcome, "behind", JSON.stringify(lagging.checks));
  assert.equal(statusOf(lagging, "history"), "unavailable");

  // The history cannot be read: nothing concluded.
  const offline = await verify(record, { offline: "history" });

  assert.equal(offline.outcome, "unavailable");
  assert.equal(statusOf(offline, "history"), "unavailable");
});

// ---------------------------------------------------------------- v1, as before

test("version and policy must agree, and every v1 record is checked exactly as before", async () => {
  // Another version's policy, schema or shape: refused before Dual is asked.
  const v1Owner = v1Record({}, OWNER_UPDATE_POLICY);
  const v2 = v2Record(2);

  for (const record of [
    { ...v1Owner, policy: OWNER_UPDATE_POLICY_V2 },
    { ...v1Owner, record_schema: RECORD_SCHEMA_V2 },
    { ...v1Owner, snapshot_schema: SNAPSHOT_SCHEMA_V2 },
    { ...v2, record_schema: RECORD_SCHEMA },
    { ...v2, policy: OWNER_UPDATE_POLICY },
    { ...v2, snapshot_schema: SNAPSHOT_SCHEMA },
  ]) {
    const result = await verify(v1Owner, {}, { record });

    assert.equal(result.outcome, "fail", JSON.stringify(record).slice(0, 120));
    assert.equal(statusOf(result, "record"), "fail");
    assert.deepEqual(result.paths, []);
  }

  // owner-update-v1: four actions, a history limit of 5, nonce 4, its words.
  assert.deepEqual(recordProblems(v1Owner), []);

  const owner = await verify(v1Owner);

  assert.equal(owner.outcome, "pass", JSON.stringify(owner.checks));
  assert.deepEqual(statuses(owner), ALL_PASS);
  assert.deepEqual(owner.limits, ["5"]);
  assert.deepEqual(
    owner.checks.map((item) => item.title),
    [
      "What this site published about the agreement is consistent",
      "This file's SHA-256 is the final digest of the record",
      "The object is the one named, owned by the account named, holding the completed record",
      "The template allows one object, already made, and only a private mint and an update under Dual's owner rule",
      "Each of the four actions is the one named, settled, taken by that account, and commits to its stage",
      "The object's whole public history is those four actions, and it never left that account",
    ],
  );
  assert.equal(
    owner.checks.find((item) => item.id === "history")!.detail,
    `Mint, update, update, update (nonces 1 to 4) on object ${OBJECT}, held by ${OWNER} after each, each the state change the record names, and nothing else.`,
  );
  assert.equal(
    (await verify(v1Owner, { objectNonce: 5 })).checks.find((item) => item.id === "object")!.detail,
    "The object's nonce is not 4: Dual shows it changed other than by its four actions.",
  );
  // The v1 reading of an action's number is kept as it was.
  assert.equal(
    (await verify(v1Owner, { logs: { 2: { nonce: `0x${stageAt(v1Owner, 2).nonce.toString(16)}` } } })).outcome,
    "pass",
  );

  // Legacy: both actions private, no history read; Dual's owner rule refused.
  const legacy = v1Record();

  assert.deepEqual(recordProblems(legacy), []);

  const legacyPass = await verify(legacy, { actions: BOTH_PRIVATE });

  assert.equal(legacyPass.outcome, "pass", JSON.stringify(legacyPass.checks));
  assert.equal(statusOf(legacyPass, "history"), undefined);
  assert.ok(!legacyPass.paths.some((path) => path.endsWith("/state-changes")));
  assert.equal(statusOf(await verify(legacy, { actions: OWNER_RULE }), "template"), "fail");

  // The pinned QA repair: the owner rule exactly as repaired, its whole
  // history read, and (as before) no nonce asked of its object.
  const repair = v1Record(OWNER_RULE_REPAIR);
  const repaired = await verify(repair, { objectNonce: undefined });

  assert.equal(repaired.outcome, "pass", JSON.stringify(repaired.checks));
  assert.deepEqual(repaired.limits, ["5"]);
  assert.equal(
    (await verify(repair, { history: { state_changes: [...historyRows(repair), historyRows(repair)[3]!] } })).outcome,
    "fail",
  );
  assert.equal(statusOf(await verify(repair, { actions: BOTH_PRIVATE }), "template"), "fail");
});


test("mixed: public verifier checks the native routing plan, exact signed data hashes and unchanged groups at every stage", async () => {
  const record = v2Record(3);
  for (const stage of record.stages) stage.snapshot.routing_plan = "1,1,2";
  rehash(record);
  assert.deepEqual(recordProblems(record), []);
  assert.equal((await verify(record)).outcome, "pass");
  const drift = structuredClone(record);
  drift.stages[2]!.snapshot.routing_plan = "1,2,2";
  rehash(drift);
  assert.match(recordProblems(drift).join(";"), /routing_plan changed/);
  const skipped = structuredClone(record);
  for (const stage of skipped.stages) stage.snapshot.routing_plan = "1,3,3";
  rehash(skipped);
  assert.match(recordProblems(skipped).join(";"), /invalid routing_plan/);
  const omitted = structuredClone(record);
  delete omitted.stages[1]!.snapshot.routing_plan;
  rehash(omitted);
  assert.match(recordProblems(omitted).join(";"), /routing_plan changed/);
  const nativeTamper = await verify(record, { custom: { ...record.stages.at(-1)!.snapshot, routing_plan: "1,2,2" } });
  assert.notEqual(nativeTamper.outcome, "pass");
  const badDigest = structuredClone(record);
  badDigest.stages[1]!.data_hash = `0x${"1".repeat(64)}`;
  assert.notEqual((await verify(badDigest)).outcome, "pass");
});

test("the verifier page distinguishes a local file refusal, an unavailable read and an exact public read", async (t) => {
  const record = v2Record(2);
  const reference = String(record.business_ref);
  const document = await PDFDocument.create();
  document.addPage().drawText("Fictional agreement for verification");
  const identity = createMlDsaSealIdentity("Fictional installation seal", "SignuDoc test");
  const sealed = Uint8Array.from(await saveSealedPdf(document, identity, {
    name: "Fictional installation",
    reason: "Fictional agreement completion",
  }));
  const certificate = new X509Certificate(identity.certificatePem);
  const digest = createHash("sha256").update(sealed).digest("hex");
  record.seal = { certificate_sha256: createHash("sha256").update(certificate.raw).digest("hex") };
  const altered = Buffer.from(sealed);
  const offset = Math.floor(altered.length / 2);
  altered[offset] = altered[offset]! ^ 1;
  const file = new File([altered], "altered.pdf");
  const dualRequests: string[] = [];
  let publicReads: ReturnType<typeof fakeDual> | undefined;
  let gatewayStatus: number | undefined;
  const successor = refFor("later signed amendment");
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `/api/dual-tenant/verify/${reference}`) return Response.json(record);
    if (url === "/api/dual-tenant/verify/version-status") {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), { businessRef: reference });
      return Response.json({ status: "quote_total_superseded", successor });
    }
    dualRequests.push(url);
    if (gatewayStatus) return new Response(null, { status: gatewayStatus });
    if (!publicReads) throw new Error("Unexpected network request");
    const answer = await publicReads.getJson(url);
    return Response.json(answer.json, { status: answer.status });
  });

  const fileInput = { files: [file], value: file.name };
  const { byId, selectFile, selectReceipt } = await mountVerifierPage(t, reference);
  await selectFile({ target: fileInput });

  assert.deepEqual(dualRequests, []);
  assert.equal(byId("verdict").textContent, "PDF differs from the sealed copy");
  assert.match(byId("verdict-summary").textContent, new RegExp(`sealed copy for ${reference}`));
  assert.match(byId("verdict-summary").textContent, /changed or paired with the wrong agreement link/);
  assert.match(byId("verdict-summary").textContent, /original sealed PDF and its verification link/);
  assert.equal(byId("verification-checks").hidden, true);
  assert.match(byId("dual-about").textContent, /made no request to Dual/);
  assert.equal(byId("status").textContent, `Checked altered.pdf against ${reference}.`);

  fileInput.files = [new File([sealed], "sealed.pdf")];

  // A valid seal on a different agreement's file still does not trigger a read.
  await selectFile({ target: fileInput });
  assert.deepEqual(dualRequests, []);
  assert.equal(byId("verdict").textContent, "PDF differs from the sealed copy");
  assert.match(byId("verdict-summary").textContent, /changed or paired with the wrong agreement link/);

  record.final_sha256 = digest;
  record.stages.at(-1)!.snapshot.final_sha256 = digest;
  rehash(record);
  publicReads = fakeDual(record, { offline: "all" });
  await selectFile({ target: fileInput });
  assert.equal(dualRequests.length, 1);
  assert.equal(byId("verdict").textContent, "Dual lookup unavailable");
  assert.equal(byId("recheck").hidden, false);
  assert.match(byId("dual-about").textContent, /requested.*could not complete the lookup/);
  assert.equal(byId("verification-checks").hidden, false);
  assert.match(byId("verification-checks").textContent, /PDF seal \(NIST FIPS 204 ML-DSA-65\) Passed/);
  assert.doesNotMatch(byId("verification-checks").textContent, /Agreement record/);

  publicReads = fakeDual(record);
  await selectFile({ target: fileInput });
  assert.ok(publicReads.paths.some(path => path.endsWith("/state-changes")));
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.match(byId("verification-checks").textContent, /PDF seal \(NIST FIPS 204 ML-DSA-65\) Passed/);
  assert.match(byId("verification-checks").textContent, /Agreement record on Dual Passed/);
  assert.match(byId("verification-checks").textContent, /PDF fingerprint matches the sender’s completed agreement/);
  assert.match(byId("dual-about").textContent, /read from api-sandbox.dual.network by this browser/);
  assert.equal(byId("verdict-box").dataset.tone, "pass");
  assert.equal(byId("version-title").textContent, "Quote total superseded");
  assert.equal(byId("version-status").hidden, false);
  assert.equal(byId("later-version").hidden, false);
  assert.match(byId("version-note").textContent, /other original terms continue/);

  gatewayStatus = 503;
  await selectFile({ target: fileInput });
  assert.equal(byId("verdict").textContent, "Dual lookup unavailable");
  assert.match(byId("verdict-summary").textContent, new RegExp(`public record for ${reference}.*Select Check again`));
  assert.equal(byId("verdict-box").dataset.tone, "wait");
  assert.equal(byId("recheck").hidden, false);
  assert.equal(byId("open-pdf").hidden, true);
  assert.equal(byId("version-status").hidden, true);
  assert.doesNotMatch(byId("verification-checks").textContent, /Agreement record/);

  gatewayStatus = undefined;
  await selectFile({ target: fileInput });
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");

  const other = v2Record(1);
  privateNativeFixture(other);
  const holder = new File([JSON.stringify(other)], "other.json");
  const previousRequests = dualRequests.length;
  await selectReceipt({ target: { files: [holder], value: holder.name } });
  assert.equal(dualRequests.length, previousRequests);
  assert.equal(byId("verdict").textContent, "Receipt is for another agreement");
  assert.match(byId("verdict-summary").textContent, new RegExp(`This link is for ${reference}.*holder receipt names ${other.business_ref}`));
  assert.match(byId("verdict-summary").textContent, /verification bundle or matching PDF and receipt/);
  assert.equal(byId("verification-checks").hidden, true);
  assert.equal(byId("open-pdf").hidden, true);
  assert.equal(byId("version-status").hidden, true);
  assert.equal(byId("recheck").hidden, true);

  const previousReads = dualRequests.length;
  await selectFile({ target: { files: [new File([], "empty.pdf")], value: "empty.pdf" } });
  assert.equal(byId("verdict").textContent, "This file is empty");
  assert.equal(byId("verdict-box").dataset.tone, "fail");
  assert.equal(byId("file-name").textContent, "empty.pdf");
  assert.equal(byId("verification-checks").hidden, true);
  assert.equal(byId("verification-checks").textContent, "");
  assert.equal(byId("version-status").hidden, true);
  assert.equal(byId("dual-details").hidden, true);
  assert.equal(byId("seal-details").hidden, true);
  assert.equal(byId("recheck").hidden, true);
  assert.equal(dualRequests.length, previousReads);
});

test("a malformed or repeated reference disables the picker without looking up another agreement", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected lookup"); });
  for (const query of ["ref=", "ref=wrong", "ref=SDT-ABCDEFGHIJKL&ref=SDT-123456789012"]) {
    await t.test(query, async (subtest) => {
      const { byId } = await mountVerifierPage(subtest, new URLSearchParams(query));
      assert.equal(byId("choose").disabled, true);
      assert.equal(byId("verdict-box").dataset.tone, "fail");
      assert.equal(byId("verdict").textContent, "Invalid agreement link");
      assert.equal(byId("reset-reference").hidden, false);
    });
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("an unlinked legacy PDF needs one registry match and uses read-only public requests", async (t) => {
  const record = v1Record();
  const { sealed, certificate } = await sealedTestDocument();
  const digest = createHash("sha256").update(sealed).digest("hex");
  record.seal = { certificate_sha256: createHash("sha256").update(certificate.raw).digest("hex") };
  record.final_sha256 = digest;
  record.stages.at(-1)!.snapshot.final_sha256 = digest;
  rehash(record);
  const oldDual = fakeDual(record, { actions: BOTH_PRIVATE });
  const matched = { business_ref: String(record.business_ref), final_sha256: digest };
  let registry: unknown = null;
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.referrerPolicy, "no-referrer");
    calls.push(url);
    if (url === "/api/dual-tenant/verify/registry") return Response.json(registry);
    if (url === `/api/dual-tenant/verify/${matched.business_ref}`) return Response.json(record);
    assert.equal(init.credentials, "omit");
    const answer = await oldDual.getJson(url);
    return Response.json(answer.json, { status: answer.status });
  });
  const { byId, selectFile } = await mountVerifierPage(t, new URLSearchParams());
  const choose = () => selectFile({ target: { files: [new File([sealed], "historical.pdf")], value: "" } });
  assert.equal(byId("ref").hidden, true);
  assert.equal(calls.length, 0);
  await choose();
  assert.equal(byId("verdict").textContent, "Agreement list unavailable");
  registry = { agreements: [] };
  await choose();
  assert.equal(byId("verdict").textContent, "No matching agreement");
  registry = { agreements: [matched, { ...matched, business_ref: refFor("other") }] };
  await choose();
  assert.equal(byId("verdict").textContent, "Agreement link needed");
  assert.deepEqual(calls, Array(3).fill("/api/dual-tenant/verify/registry"));

  registry = { agreements: [matched] };
  await choose();
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.equal(byId("seal-details").hidden, false);
  assert.equal(byId("dual-details").hidden, false);
  assert.equal(byId("file-sha256").textContent, digest);
  assert.ok(oldDual.paths.includes(`/public/objects/${record.object_id}`));
  assert.ok(!oldDual.paths.some((path) => path.endsWith("/state-changes")));
});

function privateNativeFixture(record: Published, network = "Dual Sandbox") {
  record.record_schema = "signudoc-private-agreement-receipt-v1";
  record.native_mode = "private-fingerprint-v1";
  record.template_name = "receipt-" + "e".repeat(32);
  record.salt = hex("9");
  const logs: NonNullable<DualChanges["logs"]> = {};
  const affected: NonNullable<DualChanges["affected"]> = {};
  const customs = record.stages.map((stage, index) => {
    const snapshot = Object.fromEntries(Object.entries(stage.snapshot).sort(([a], [b]) => a.localeCompare(b)));
    const fingerprint = sha(JSON.stringify({
      format: "signudoc.private-agreement-fingerprint.v1", issuer: OWNER,
      network, salt: record.salt, snapshot,
    }));
    const custom = { fingerprint };
    stage.data_hash = commit(custom);
    logs[index] = {params: {data_hash: stage.data_hash, ...(index ? {id: OBJECT} : {template_id: TEMPLATE, num: 1})}};
    affected[index] = {template_id: TEMPLATE};
    return custom;
  });
  const fields = {name: "Receipt"};
  const changes = {
    logs, affected, custom: customs.at(-1), object: {metadata: fields},
    template: {name: record.template_name, object: {custom: {fingerprint: ""}, metadata: fields}},
  };
  return changes;
}

test("a private holder receipt verifies every signing stage and rejects an altered opening or extra public field", async () => {
  const record = v2Record(2);
  const changes = privateNativeFixture(record);
  const fields = changes.object.metadata;
  const logs = changes.logs;
  async function run(input: Published, state: DualChanges = changes) {
    return checkAgainstDual({record: input, fileSha256: FINAL, getJson: fakeDual(record, state).getJson});
  }
  const valid = await run(record);
  assert.equal(valid.outcome, "pass", JSON.stringify(valid.checks));
  assert.equal((await run({...record, salt: hex("8")})).outcome, "fail");
  assert.equal((await run(record, {...changes, custom: {...changes.custom, source_sha256: hex("1")}})).outcome, "fail");
  assert.equal((await run(record, {...changes, object: {metadata: {...fields, ref: record.business_ref}}})).outcome, "fail");
  assert.equal((await run(record, {...changes, logs: {...logs, 1: {params: {id: OBJECT, data_hash: record.stages[0]!.data_hash}}}})).outcome, "fail");
});

for (const [network, origin, fingerprintNetwork] of [
  ["dual-sandbox", ORIGIN, "Dual Sandbox"],
  ["dual-mainnet", "https://api.dual.network", "Dual Mainnet"],
]) test(`the holder's agreement type must open each ${fingerprintNetwork} fingerprint`, async () => {
  const record = v2Record(2);
  record.network = network;
  record.dual_origin = origin;
  record.agreement_type = "service_quote";
  for (const { snapshot } of record.stages) snapshot.agreement_type = "service_quote";
  const legacy = structuredClone(record);
  assert.match(recordProblems(legacy).join(" "), /agreement type/);
  const state = privateNativeFixture(record, fingerprintNetwork);
  assert.deepEqual(Object.keys(state.custom ?? {}), ["fingerprint"]);
  const verify = (receipt: Published) => checkAgainstDual({
    record: receipt, fileSha256: FINAL, getJson: fakeDual(record, state, origin).getJson,
  });
  const verified = await verify(record);
  assert.equal(verified.outcome, "pass", JSON.stringify(verified.checks));
  assert.equal((await verify({ ...record, agreement_type: "agreement" })).outcome, "fail");

  for (const type of [undefined, "agreement"]) {
    const altered = structuredClone(record);
    if (type) altered.agreement_type = type;
    else delete altered.agreement_type;
    for (const { snapshot } of altered.stages) {
      if (type) snapshot.agreement_type = type;
      else delete snapshot.agreement_type;
    }
    assert.deepEqual(recordProblems(altered), []);
    assert.equal((await verify(altered)).outcome, "fail");
    privateNativeFixture(altered, fingerprintNetwork); // A tampered receipt can also recalculate its claimed action digests.
    const recomputed = await verify(altered);
    assert.equal(recomputed.outcome, "fail");
    assert.equal(recomputed.checks.find((check) => check.id === "object")?.status, "fail");
  }
});

test("only private receipts may state a bounded browser-view report summary", async () => {
  const record = v2Record(2);
  const publicRecord = structuredClone(record);
  const state = privateNativeFixture(record);
  assert.deepEqual(recordProblems(record), []);

  for (const reports of [[], [1], [1, 2]]) {
    const updated = { ...record, browser_view_reports: reports };
    assert.deepEqual(recordProblems(updated), []);
    assert.equal((await checkAgainstDual({
      record: updated, fileSha256: FINAL, getJson: fakeDual(record, state).getJson,
    })).outcome, "pass");
  }
  for (const reports of [null, 1, [0], [3], ["1"], [1, 1], [2, 1]]) {
    assert.match(recordProblems({ ...record, browser_view_reports: reports }).join(" "), /invalid browser-view/);
  }
  assert.match(recordProblems({ ...publicRecord, browser_view_reports: [1] }).join(" "), /states more/);
});

test("Mainnet verifies a network-bound private fingerprint and refuses conflicting origins before any read", async () => {
  const origin = "https://api.dual.network";
  const record = v2Record(1);
  record.network = "dual-mainnet";
  record.dual_origin = origin;
  const state = privateNativeFixture(record, "Dual Mainnet");
  const mainnet = fakeDual(record, state, origin);
  const verify = (data: Published, reader = mainnet) =>
    checkAgainstDual({record: data, fileSha256: FINAL, getJson: reader.getJson});
  const positive = await verify(record);
  assert.equal(positive.outcome, "pass", JSON.stringify(positive.checks));
  assert.ok(mainnet.paths.length > 0);
  assert.equal(record.agreement_type, undefined);
  assert.ok(record.stages.every(({ snapshot }) => !Object.hasOwn(snapshot, "agreement_type")));
  for (const wrong of [{ ...record, dual_origin: ORIGIN }, { ...record, network: "dual-sandbox" }]) {
    const unused = fakeDual(record, state);
    assert.equal((await verify(wrong, unused)).outcome, "fail");
    assert.deepEqual(unused.paths, []);
  }
  const relabeled = {...record, network: "dual-sandbox", dual_origin: ORIGIN};
  assert.equal((await verify(relabeled, fakeDual(record, state))).outcome, "fail");
});

test("the holder page sends only an object ID and receipt digest, verifies the PDF, and refuses extra public attributes", async (t) => {
  const { sealed, certificate } = await sealedTestDocument();
  const record = v2Record(1);
  record.seal = { certificate_sha256: createHash("sha256").update(certificate.raw).digest("hex") };
  record.final_sha256 = record.stages.at(-1)!.snapshot.final_sha256 = createHash("sha256").update(sealed).digest("hex");
  record.agreement_type = "service_quote";
  for (const { snapshot } of record.stages) snapshot.agreement_type = "service_quote";
  const dual = fakeDual(record, privateNativeFixture(record));
  const { canonicalJson } = await import("../utils/canonical-json.ts");
  const confirmation = {objectId: record.object_id, receiptSha256: sha(canonicalJson(record))};
  let confirmed: boolean | null = true;
  let issuerAvailable = true;
  let attributes: unknown[] = [];
  let attributesStatus = 200;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (href: string, init: RequestInit) => {
    requests.push(href);
    if (href === "/api/dual-tenant/verify/holder") {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), confirmation);
      if (!issuerAvailable) return new Response(null, {status: 503});
      return Response.json({ confirmed });
    }
    if (href === "/api/dual-tenant/verify/version-status") {
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(String(init.body)), confirmation);
      return Response.json({
        status: "quote_total_superseded",
        successor: refFor("private successor must never be displayed"),
      });
    }
    const url = new URL(href);
    assert.equal(url.origin, ORIGIN);
    assert.equal(init.method, "GET");
    if (url.pathname.endsWith("/attributes")) return Response.json({ attributes }, { status: attributesStatus });
    const reply = await dual.getJson(href);
    return Response.json(reply.json, {status: reply.status});
  });
  const { byId, selectFile, selectReceipt } = await mountVerifierPage(t, new URLSearchParams());
  const holder = new File([JSON.stringify(record)], "private.json");
  const receipt = new Uint8Array(await holder.arrayBuffer());
  const header = Buffer.alloc(12);
  header.write("SDOCVB01");
  header.writeUInt32BE(receipt.length, 8);
  const bundle = new File([header, receipt, sealed], "agreement.signudoc");
  await selectFile({ target: { files: [bundle], value: bundle.name } });
  assert.equal(byId("receipt-name").textContent, "Holder receipt included in the bundle");
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.match(byId("verification-checks").textContent, /Agreement record on Dual Passed/);
  assert.match(byId("verification-checks").textContent, /Agreement type Passed.*Service quote/);
  assert.equal(requests[0], "/api/dual-tenant/verify/holder");

  const altered = Buffer.from(sealed);
  altered[10] = altered[10]! ^ 1;
  const alteredBundle = new File([header, receipt, altered], bundle.name);
  byId("trusted-receipt").value = "0".repeat(64);
  await selectFile({ target: { files: [alteredBundle], value: bundle.name } });
  assert.equal(byId("trusted-receipt").value, "");
  assert.equal(byId("verdict").textContent, "PDF differs from the sealed copy");
  assert.match(byId("verdict-summary").textContent, /changed or paired with the wrong holder receipt/);
  assert.match(byId("verdict-summary").textContent, /verification bundle or matching PDF and receipt/);
  assert.equal(byId("verification-checks").hidden, true);

  header.writeUInt32BE(receipt.length + sealed.length, 8);
  const truncatedBundle = new File([header, receipt, sealed], bundle.name);
  requests.length = 0;
  await selectFile({ target: { files: [truncatedBundle], value: bundle.name } });
  assert.equal(byId("verdict").textContent, "Verification bundle not recognised");
  assert.equal(byId("verification-checks").hidden, true);
  assert.deepEqual(requests, []);

  await selectReceipt({ target: { files: [holder], value: holder.name } });
  assert.deepEqual(requests, []);
  const file = new File([sealed], "sealed.pdf");
  const pick = () => selectFile({target: {files: [file], value: file.name}});
  await pick();
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.match(byId("verification-checks").textContent, /PDF seal \(RSA\) Passed/);
  assert.match(byId("verification-checks").textContent, /Agreement record on Dual Passed/);
  assert.match(byId("verification-checks").textContent, /holder receipt matches the fingerprints recorded for the agreement/);
  assert.equal(byId("open-pdf").hidden, false);
  assert.equal(byId("version-title").textContent, "Quote total superseded");
  assert.match(byId("version-note").textContent, /Ask the sender for the signed amendment/);
  assert.equal(byId("later-version").hidden, true);

  attributesStatus = 503;
  await pick();
  assert.equal(byId("verdict").textContent, "Dual lookup unavailable");
  assert.match(byId("dual-checks").textContent, /public attributes Could not be read/);
  assert.doesNotMatch(byId("verification-checks").textContent, /Agreement record/);
  assert.doesNotMatch(byId("verification-checks").textContent, /Agreement type/);
  assert.equal(byId("open-pdf").hidden, true);
  assert.equal(byId("version-status").hidden, true);

  attributesStatus = 200;
  attributes = [{name: "unexpected"}];
  await pick();
  assert.equal(byId("verdict").textContent, "Not verified");
  assert.doesNotMatch(byId("verification-checks").textContent, /Agreement record/);
  assert.equal(byId("open-pdf").hidden, true);
  confirmed = false;
  requests.length = 0;
  await pick();
  assert.deepEqual(requests, ["/api/dual-tenant/verify/holder"]);
  assert.equal(byId("verdict").textContent, "Not verified");
  confirmed = null;
  await pick();
  assert.equal(byId("verdict").textContent, "Verification incomplete");
  issuerAvailable = false;
  await pick();
  assert.equal(byId("verdict").textContent, "Verification incomplete");
  assert.match(byId("verdict-summary").textContent, /SignuDoc could not confirm the holder receipt/);
  assert.equal(byId("dual-details").hidden, true);

  attributes = [];
  requests.length = 0;
  byId("trusted-receipt").value = "0".repeat(64);
  await pick();
  assert.equal(byId("verdict").textContent, "Receipt fingerprint mismatch");
  assert.deepEqual(requests, []);

  byId("trusted-receipt").value = sha(await holder.text());
  await pick();
  assert.equal(byId("verdict").textContent, "File unchanged since sealing");
  assert.equal(byId("version-title").textContent, "Current terms unconfirmed");
  assert.ok(requests.length > 0);
  assert.ok(requests.every(href => new URL(href).origin === ORIGIN));
});
