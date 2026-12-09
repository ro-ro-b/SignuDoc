import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import { newPublicReceiptName } from "../dual-workspace/public-receipt-name.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  checkAgainstDual,
  dataHash as browserDataHash,
  OWNER_RULE_REPAIR,
  OWNER_UPDATE_POLICY,
  recordProblems,
} from "../../../public/verify/tenant/record-check.js";
import { authorityLifetimeHours } from "./authority.ts";
import { callTenantDual, CACHE_BUSTER } from "./client.ts";
import {
  parseActionLogs,
  parseNonce,
  parseObjectHistory,
  parsePrepared,
} from "./contract.ts";
import {
  deriveTenantKey,
  openAuthority,
  openContact,
  sealAuthority,
  sealContact,
} from "./crypto.ts";
import {
  actionProblems,
  historyProblems,
  ownerRuleTemplateProblems,
  templateDefinition,
  templateDigest,
  templateProblems,
  type HistoryRow,
} from "./ledger.ts";
import {
  AUTHORITY_MAX_HOURS,
  AUTHORITY_PERMISSIONS,
  BUSINESS_REF_PATTERN,
  CURRENT_TENANT_POLICY,
  describeRefusal,
  newBusinessRef,
  OWNER_RULE_TEMPLATE_ACTIONS,
  TENANT_SNAPSHOT_KEYS,
  TenantError,
  templateNameFor,
  tenantPolicyOf,
} from "./protocol.ts";
import {
  latestWrite,
  refusalOf,
  stageHold,
  type TenantWrite,
} from "./store.ts";
import {
  buildTenantSnapshot,
  carriesForward,
  tenantCustomDifferences,
  tenantDataHash,
  tenantSnapshotProblems,
} from "./snapshot.ts";

// Tenant sending without a database or a network: the snapshot convention,
// the digests (the app's and the browser verifier's must agree), the sealed
// secrets and their binding, the request allowlist, and the verifier's
// verdicts. Run with `npm test`.

const hex = (character: string) => character.repeat(64);
// A state hash as Dual writes one: 0x and 64 hex digits.
const stateHash = (label: string) =>
  `0x${createHash("sha256").update(label).digest("hex")}`;
const ORG = "a".repeat(24);
const OWNER = `0x${"b".repeat(40)}`;
const OBJECT = "c".repeat(24);
const TEMPLATE = "d".repeat(24);
const STRANGER = `0x${"9".repeat(40)}`;
const NO_STATE = `0x${"0".repeat(64)}`;

/** A journal entry, for the rules that read the journal alone. */
function journalEntry(overrides: Partial<TenantWrite>): TenantWrite {
  return {
    attempt: 1,
    confirmedAt: null,
    credential: "authority",
    dataHash: null,
    dispatch: "accepted",
    dispatchedAt: 1,
    envelopeId: "00000000-0000-4000-8000-000000000001",
    facts: null,
    httpStatus: 200,
    lastProblem: null,
    nonce: 3,
    objectId: null,
    requestSha256: hex("0"),
    resultId: null,
    settled: null,
    snapshot: null,
    step: "first_signed",
    ...overrides,
  };
}

function snapshots(ref: string, organizationId = ORG) {
  const base = { businessRef: ref, organizationId };
  const issued = buildTenantSnapshot(base, "issued", {
    manifest_sha256: hex("2"),
    source_sha256: hex("1"),
  });
  const first = buildTenantSnapshot(base, "first_signed", {
    first_sha256: hex("3"),
    manifest_sha256: hex("2"),
    source_sha256: hex("1"),
  });
  const second = buildTenantSnapshot(base, "second_signed", {
    first_sha256: hex("3"),
    manifest_sha256: hex("2"),
    second_sha256: hex("4"),
    source_sha256: hex("1"),
  });
  const completed = buildTenantSnapshot(base, "completed", {
    final_sha256: hex("5"),
    first_sha256: hex("3"),
    manifest_sha256: hex("2"),
    second_sha256: hex("4"),
    source_sha256: hex("1"),
  });

  return [issued, first, second, completed] as const;
}

test("references are random, public-safe, and name nobody", () => {
  const refs = new Set(Array.from({ length: 50 }, () => newBusinessRef()));

  assert.equal(refs.size, 50);

  for (const ref of refs) {
    assert.match(ref, BUSINESS_REF_PATTERN);
    assert.match(templateNameFor(ref), /^signudoc-agreement-sdt-[0-9a-z]{12}$/);
  }
});

test("each stage's snapshot carries exactly its digests, in a fixed key order", () => {
  const ref = newBusinessRef();
  const [issued, first, second, completed] = snapshots(ref);

  assert.deepEqual(Object.keys(issued), [...TENANT_SNAPSHOT_KEYS]);
  assert.equal(issued.first_sha256, "");
  assert.equal(completed.final_sha256, hex("5"));
  assert.deepEqual(
    tenantSnapshotProblems(completed, "completed", {
      businessRef: ref,
      organizationId: ORG,
    }),
    [],
  );
  assert.ok(carriesForward(issued, first));
  assert.ok(carriesForward(first, second));
  assert.ok(carriesForward(second, completed));

  // Another organization's or agreement's snapshot is not this one.
  assert.match(
    tenantSnapshotProblems(completed, "completed", {
      businessRef: ref,
      organizationId: "e".repeat(24),
    }).join(";"),
    /organization_id/,
  );
  assert.throws(() =>
    buildTenantSnapshot({ businessRef: ref, organizationId: ORG }, "completed", {
      source_sha256: hex("1"),
    }),
  );

  // Exact comparison: missing, different and extra fields all count.
  assert.deepEqual(tenantCustomDifferences({ ...issued }, issued), []);
  assert.deepEqual(tenantCustomDifferences({ ...issued, extra: "x" }, issued), [
    'unexpected "extra"',
  ]);
  assert.deepEqual(
    tenantCustomDifferences({ ...issued, stage: "completed" }, issued),
    ['"stage" differs'],
  );
});

test("the app and the browser verifier compute the same action digest", async () => {
  for (const snapshot of snapshots(newBusinessRef())) {
    assert.equal(await browserDataHash(snapshot), tenantDataHash(snapshot));
  }

  // Key order does not change it; a changed value does.
  const [issued] = snapshots(newBusinessRef());
  const reordered = Object.fromEntries(Object.entries(issued).reverse());

  assert.equal(tenantDataHash(reordered), tenantDataHash(issued));
  assert.notEqual(
    tenantDataHash({ ...issued, source_sha256: hex("9") }),
    tenantDataHash(issued),
  );
});

test("a sealed key opens only for its own row, organization and Dual key id, and not after the secret rotates", () => {
  const key = deriveTenantKey(deriveWorkspaceKey("dedicated:one-secret-of-thirty-two-chars").key);
  const binding = {
    authorityKeyId: "f".repeat(24),
    envelopeId: "00000000-0000-4000-8000-000000000001",
    organizationId: ORG,
  };
  const secret = "sk_sandbox_not-a-real-secret-0123456789";
  const sealed = sealAuthority(key, secret, binding);

  assert.equal(openAuthority(key, sealed, binding), secret);
  assert.ok(!sealed.toString("latin1").includes(secret), "never stored as text");
  assert.equal(
    openAuthority(key, sealed, { ...binding, envelopeId: "00000000-0000-4000-8000-000000000002" }),
    null,
    "copied to another row",
  );
  assert.equal(
    openAuthority(key, sealed, { ...binding, organizationId: "e".repeat(24) }),
    null,
    "presented for another organization",
  );
  assert.equal(
    openAuthority(key, sealed, { ...binding, authorityKeyId: "0".repeat(24) }),
    null,
    "presented as another key",
  );

  // The workspace secret changed: nothing sealed before opens any more.
  const rotated = deriveTenantKey(deriveWorkspaceKey("dedicated:another-secret-of-32-characters").key);

  assert.notEqual(rotated.keyId, key.keyId);
  assert.equal(openAuthority(rotated, sealed, binding), null);

  // Never the workspace session key itself.
  const sessionKey = deriveWorkspaceKey("dedicated:one-secret-of-thirty-two-chars");

  assert.ok(!key.key.equals(sessionKey.key));

  // A cleared key opens to nothing.
  assert.equal(openAuthority(key, null, binding), null);

  // The sender's notice address: bound the same way.
  const contact = sealContact(key, "sender@example.test", binding);

  assert.equal(openContact(key, contact, binding), "sender@example.test");
  assert.equal(openContact(rotated, contact, binding), null);
  assert.equal(openAuthority(key, contact, binding), null, "not a key");
});

test("the agreement's key lives to its deadline and a margin, never longer than Dual allows", () => {
  const now = Date.parse("2026-11-18T00:00:00Z");

  assert.equal(authorityLifetimeHours(now + 14 * 24 * 3600 * 1000, now), 14 * 24 + 48);
  assert.equal(authorityLifetimeHours(now, now), 48);
  assert.equal(authorityLifetimeHours(now + 400 * 24 * 3600 * 1000, now), AUTHORITY_MAX_HOURS);
  assert.deepEqual(AUTHORITY_PERMISSIONS, [
    {
      crud: { create: true, delete: false, read: false, update: false },
      resource: "ebus.actions",
    },
  ]);
});

test("background read retries stop before their request budget is exhausted", async () => {
  let reads = 0;
  let remaining = 1000;
  const transport = {
    bases: { identity: "https://identity.test", sandbox: "https://sandbox.test" },
    remainingReadTimeMs: () => remaining,
    fetch: async () => {
      reads++;
      remaining = 100;
      return new Response(null, { status: 503 });
    },
    sleep: async () => assert.fail("the retry delay exceeds the remaining budget"),
  };
  const read = () => callTenantDual("readNonce", { credential: { kind: "none" }, query: { address: OWNER } }, transport);
  assert.equal((await read()).kind, "unavailable");
  assert.equal(reads, 1);
  remaining = 0;
  assert.equal((await read()).kind, "unavailable");
  assert.equal(reads, 1);
});

test("the client sends only allowlisted requests, with the right credential, and never sends a write twice", async () => {
  const seen: Array<{ headers: Headers; method: string; url: URL }> = [];
  let answer: () => Response = () =>
    new Response(JSON.stringify({ nonce: 3 }), { status: 200 });
  const transport = {
    bases: { identity: "https://identity.test", sandbox: "https://sandbox.test" },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        headers: new Headers(init?.headers),
        method: init?.method ?? "GET",
        url: new URL(String(input)),
      });
      assert.equal(init?.redirect, "manual");

      return answer();
    }) as typeof fetch,
    sleep: async () => undefined,
  };

  // A public read: no credential at all, and always fresh.
  const nonce = await callTenantDual(
    "readNonce",
    { credential: { kind: "none" }, query: { address: OWNER } },
    transport,
  );

  assert.equal(nonce.kind, "ok");
  assert.equal(seen[0]!.url.origin, "https://sandbox.test");
  assert.equal(seen[0]!.url.pathname, "/ebus/nonce");
  assert.ok(seen[0]!.url.searchParams.get(CACHE_BUSTER));
  assert.equal(seen[0]!.headers.get("authorization"), null);
  assert.equal(seen[0]!.headers.get("x-api-key"), null);

  // The agreement's key goes in x-api-key, and only there.
  await callTenantDual(
    "executeAction",
    {
      body: { action: { update: { id: OBJECT } }, nonce: 3 },
      credential: { kind: "authority", organizationId: ORG, secret: "sk_test_secret_value_0001" },
    },
    transport,
  );
  assert.equal(seen[1]!.headers.get("x-api-key"), "sk_test_secret_value_0001");
  assert.equal(seen[1]!.headers.get("authorization"), null);
  assert.equal(seen[1]!.url.searchParams.get(CACHE_BUSTER), null);

  // A write whose answer is lost is uncertain, and is not sent again.
  const before = seen.length;

  answer = () => {
    throw new TypeError("connection reset");
  };

  const lost = await callTenantDual(
    "executeAction",
    {
      body: { action: { update: { id: OBJECT } }, nonce: 3 },
      credential: { kind: "session", organizationId: ORG, token: "token-0123456789" },
    },
    transport,
  );

  assert.equal(lost.kind, "uncertain");
  assert.equal(seen.length - before, 1);

  // A read that fails is tried again, a bounded number of times.
  const again = seen.length;
  const read = await callTenantDual(
    "publicObject",
    { credential: { kind: "none" }, params: { objectId: OBJECT } },
    transport,
  );

  assert.equal(read.kind, "unavailable");
  assert.equal(seen.length - again, 3);

  // Refused before anything leaves: wrong credential kind, a value that is
  // not a Dual id, an unknown query value, another organization's path.
  await assert.rejects(
    callTenantDual(
      "createApiKey",
      {
        body: { name: "x" },
        credential: { kind: "authority", organizationId: ORG, secret: "sk_test_secret_value_0001" },
      },
      transport,
    ),
    /wrong kind of credential/,
  );
  await assert.rejects(
    callTenantDual(
      "publicObject",
      { credential: { kind: "none" }, params: { objectId: "../../etc" } },
      transport,
    ),
    /not one Dual issues/,
  );
  await assert.rejects(
    callTenantDual(
      "publicActionLogs",
      { credential: { kind: "none" }, query: { org_id: ORG } },
      transport,
    ),
    /Unexpected query value/,
  );
  await assert.rejects(
    callTenantDual(
      "readBalance",
      {
        credential: { kind: "session", organizationId: ORG, token: "token-0123456789" },
        params: { organizationId: "e".repeat(24) },
      },
      transport,
    ),
    /different organization/,
  );
});

test("Dual's refusals are kept as labels from an allowlist, never in its own words, and decide what may be sent again", async () => {
  const answers: Response[] = [];
  const transport = {
    bases: { identity: "https://identity.test", sandbox: "https://sandbox.test" },
    fetch: (async () => answers.shift()!) as unknown as typeof fetch,
    sleep: async () => undefined,
  };
  const refuse = (status: number, body?: unknown) => {
    answers.push(
      new Response(body === undefined ? "" : JSON.stringify(body), {
        headers: { "x-request-id": "req-0123" },
        status,
      }),
    );

    return callTenantDual(
      "executeAction",
      {
        body: { action: { update: { id: OBJECT } }, nonce: 3 },
        credential: { kind: "authority", organizationId: ORG, secret: "sk_test_secret_value_0001" },
      },
      transport,
    );
  };

  const refused = await refuse(400, {
    code: 3,
    message: "Nonce 3 is not current for key sk_live_must_not_leak",
  });

  assert.equal(refused.kind, "refused");
  assert.equal(refused.reason, "action_number");
  assert.ok(!JSON.stringify(refused).includes("must_not_leak"));
  assert.equal((await refuse(400, { code: 3, message: "Something new" })).reason, "unrecognised");
  assert.equal((await refuse(400)).reason, "unstated");
  assert.equal((await refuse(403, { code: 7, message: "this object is not yours" })).reason, "owner");
  assert.equal(
    (await refuse(403, { code: 7, message: "this template does not allow update" })).reason,
    "template_action",
  );
  assert.equal(
    (await refuse(422, { code: 3, message: "not enough balance for the fee" })).reason,
    "balance",
  );
  assert.equal((await refuse(401, { code: 16, message: "API key expired" })).reason, "credential");

  const write = (overrides: Partial<TenantWrite>): TenantWrite => ({
    attempt: 1,
    confirmedAt: null,
    credential: "authority",
    dataHash: null,
    dispatch: "rejected",
    dispatchedAt: 1,
    envelopeId: "00000000-0000-4000-8000-000000000001",
    facts: null,
    httpStatus: 400,
    lastProblem: "Dual refused it.",
    nonce: 3,
    objectId: null,
    requestSha256: hex("0"),
    resultId: null,
    settled: "not_applied",
    snapshot: null,
    step: "first_signed",
    ...overrides,
  });
  const labelled = (status: number, code: number | null, reason: string) => ({
    facts: { refusal: { code, reason, request_id: "req-0123", status } },
    httpStatus: status,
  });

  // As the release before this one journalled the key's refusal: only its
  // status. That alone holds the stage for the owner.
  const legacy = write({});

  assert.equal(stageHold([legacy], "first_signed")?.by, "key");
  assert.equal(
    describeRefusal(refusalOf(legacy)!, "authority"),
    "Dual refused it with the agreement's key: HTTP 400; its reason was not recorded",
  );
  assert.match(
    describeRefusal(refusalOf(write(labelled(400, 3, "action_number")))!, "authority"),
    /HTTP 400, code 3 \(something in the request is wrong\); the action number .*Dual request id req-0123$/,
  );

  // Busy, not taken, or beaten to it: nothing happened and the key may try
  // again by itself.
  for (const [status, code] of [[429, 8], [503, 14], [409, 10]] as const) {
    assert.equal(
      stageHold([write(labelled(status, code, "unstated"))], "first_signed"),
      null,
    );
  }

  // Refused for good with the owner's own session: held for diagnosis.
  // Signed out (401) is not for good: the owner may press again.
  assert.equal(
    stageHold(
      [legacy, write({ attempt: 2, credential: "session", ...labelled(400, 3, "data") })],
      "first_signed",
    )?.by,
    "owner",
  );
  assert.equal(
    stageHold(
      [legacy, write({ attempt: 2, credential: "session", ...labelled(401, 16, "credential") })],
      "first_signed",
    )?.by,
    "key",
  );

  // An attempt still open is settled by reading, never held or sent again;
  // a confirmed one is done.
  assert.equal(
    stageHold(
      [legacy, write({ attempt: 2, credential: "session", dispatch: "uncertain", settled: null })],
      "first_signed",
    ),
    null,
  );
  assert.equal(
    stageHold(
      [legacy, write({ attempt: 2, credential: "session", dispatch: "accepted", settled: "confirmed" })],
      "first_signed",
    ),
    null,
  );

  // Labels the app did not write are not believed.
  const forged = refusalOf(write(labelled(400, 3, "<b>anything</b>")))!;

  assert.equal(forged.reason, "unrecorded");
  assert.equal(
    refusalOf(write({ facts: { refusal: { request_id: "a b <c>", status: 400 } } }))!.requestId,
    null,
  );
});

test("Dual's answers are read strictly: action numbers in either form, one list of actions", () => {
  assert.equal(parseNonce({ nonce: 7 }), 7);
  assert.equal(parseNonce({ nonce: "7" }), 7);
  assert.throws(() => parseNonce({ nonce: "0x7" }));
  assert.throws(() => parseNonce({ nonce: -1 }));
  assert.equal(
    parsePrepared({ action: { mint: {} }, challenge: "c", nonce: "12" }).nonce,
    12,
  );

  const entry = { id: "act1", status: "completed" };

  assert.equal(parseActionLogs({ action_logs: [entry] }).length, 1);
  assert.equal(parseActionLogs([entry]).length, 1);
  assert.equal(parseActionLogs(entry).length, 1);
  assert.throws(() => parseActionLogs({ a: [entry], b: [entry] }));
});

test("new public receipt names omit the public reference without changing the agreement snapshot", () => {
  const ref = newBusinessRef();
  const legacyName = templateNameFor(ref);
  const opaqueName = newPublicReceiptName();
  const otherName = newPublicReceiptName();
  assert.match(opaqueName, /^receipt-[0-9a-f]{32}$/);
  assert.notEqual(opaqueName, otherName);
  const oldTemplate = templateDefinition({
    businessRef: ref,
    policy: "owner-update-v1",
    templateName: legacyName,
  });
  const newTemplate = templateDefinition({
    businessRef: ref,
    policy: "owner-update-v1",
    templateName: opaqueName,
  });
  assert.deepEqual(newTemplate, {
    ...oldTemplate,
    name: opaqueName,
    object: { ...(oldTemplate.object as object), metadata: { name: "Receipt" } },
  });
  assert.doesNotMatch(JSON.stringify(newTemplate), new RegExp(ref, "i"));
});

test("templates and actions are compared exactly with what was asked for", () => {
  const ref = newBusinessRef();
  const definition = templateDefinition({
    businessRef: ref,
    policy: "legacy",
    templateName: templateNameFor(ref),
  });
  const object = definition.object as {
    custom: Record<string, string>;
    metadata: Record<string, string>;
  };
  const read = {
    actions: [
      { access: "private", name: "update" },
      { access: "private", name: "mint" },
    ],
    custom: object.custom,
    id: TEMPLATE,
    maxSupply: 1,
    metadata: object.metadata,
    mintedCount: 0,
    name: templateNameFor(ref),
    owner: OWNER.toUpperCase().replace("0X", "0x"),
    publicCustom: [...TENANT_SNAPSHOT_KEYS].reverse(),
    rawActions: [
      { access: { type: "private" }, name: "update" },
      { access: { type: "private" }, name: "mint" },
    ],
  };
  const expected = {
    businessRef: ref,
    id: TEMPLATE,
    name: templateNameFor(ref),
    owner: OWNER,
    policy: "legacy" as const,
  };

  assert.deepEqual(templateProblems(read, expected, { publicView: false }), []);
  assert.match(
    templateProblems(
      { ...read, actions: [...read.actions, { access: "public", name: "transfer" }] },
      expected,
      { publicView: false },
    ).join(";"),
    /exactly mint and update/,
  );
  assert.match(
    templateProblems({ ...read, maxSupply: 2 }, expected, { publicView: false }).join(";"),
    /exactly one object/,
  );
  assert.match(
    templateProblems({ ...read, owner: `0x${"9".repeat(40)}` }, expected, {
      publicView: false,
    }).join(";"),
    /sender's own account/,
  );

  const [issued, first] = snapshots(ref);
  const stage = {
    actionId: "act-first",
    nonce: 4,
    objectId: OBJECT,
    organizationId: ORG,
    owner: OWNER,
    previousNextStateHash: "0xprev",
    snapshot: first,
    stage: "first_signed" as const,
    templateId: TEMPLATE,
  };
  const entry = {
    account: OWNER,
    affected: [
      {
        id: OBJECT,
        nextStateHash: "0xnext",
        prevStateHash: "0xprev",
        stateChangeId: "change",
        templateId: TEMPLATE,
      },
    ],
    dataHash: tenantDataHash(first),
    id: "act-first",
    name: "update",
    nonce: 4,
    params: { id: OBJECT, num: null, templateId: null, to: null },
    status: "completed",
    totalFeeWei: null,
  };

  assert.deepEqual(actionProblems(entry, stage), []);
  assert.match(
    actionProblems({ ...entry, account: `0x${"9".repeat(40)}` }, stage).join(";"),
    /sender's own account/,
  );
  assert.match(actionProblems({ ...entry, nonce: 5 }, stage).join(";"), /number/);
  assert.match(
    actionProblems({ ...entry, dataHash: tenantDataHash(issued) }, stage).join(";"),
    /data_hash/,
  );
  assert.match(
    actionProblems(
      { ...entry, affected: [{ ...entry.affected[0]!, prevStateHash: "0xother" }] },
      stage,
    ).join(";"),
    /continue/,
  );
});

test("new agreements are made under Dual's owner rule; a legacy agreement keeps its template, digest and checks exactly", () => {
  const ref = newBusinessRef();
  const name = templateNameFor(ref);
  const mint = { access: { type: "private" }, name: "mint" };

  assert.equal(CURRENT_TENANT_POLICY, "owner-update-v1");

  // A legacy agreement's template is exactly what the release before asked
  // for; the owner rule's differs only in its update.
  const legacy = templateDefinition({ businessRef: ref, policy: "legacy", templateName: name });
  const owner = templateDefinition({
    businessRef: ref,
    policy: "owner-update-v1",
    templateName: name,
  });

  assert.deepEqual(legacy.actions, [mint, { access: { type: "private" }, name: "update" }]);
  assert.deepEqual(owner.actions, [mint, { name: "update" }]);
  assert.deepEqual(owner.actions, OWNER_RULE_TEMPLATE_ACTIONS);
  assert.deepEqual({ ...owner, actions: null }, { ...legacy, actions: null });

  // Any other policy is refused before anything is asked of Dual.
  assert.throws(
    () => templateDefinition({ businessRef: ref, policy: "owner-update-v9", templateName: name }),
    (error: unknown) => error instanceof TenantError && error.code === "mismatch",
  );
  assert.throws(() => tenantPolicyOf({ policy: "" }), TenantError);
  assert.equal(tenantPolicyOf({ policy: "legacy" }), "legacy");

  const object = owner.object as {
    custom: Record<string, string>;
    metadata: Record<string, string>;
  };
  // As Dual answers for a template just made under the owner rule.
  const fresh = {
    actions: [
      { access: null, name: "update" },
      { access: "private", name: "mint" },
    ],
    custom: object.custom,
    id: TEMPLATE,
    maxSupply: 1,
    metadata: object.metadata,
    mintedCount: 0,
    name,
    owner: OWNER,
    publicCustom: [...TENANT_SNAPSHOT_KEYS],
    rawActions: [{ name: "update" }, mint] as unknown[],
  };
  const expected = {
    businessRef: ref,
    id: TEMPLATE,
    name,
    owner: OWNER,
    policy: "owner-update-v1" as const,
  };

  assert.deepEqual(templateProblems(fresh, expected, { publicView: false }), []);
  assert.deepEqual(
    templateProblems(
      { ...fresh, custom: null, metadata: null, owner: null, publicCustom: null },
      expected,
      { publicView: true },
    ),
    [],
  );

  // Exactly so, compared raw: the legacy explicit private update, any other
  // access, an editor, an alias, validators, another action or none.
  for (const rawActions of [
    [mint, { access: { type: "private" }, name: "update" }],
    [mint, { access: { type: "org" }, name: "update" }],
    [mint, { editor: "organization", name: "update" }],
    [mint, { alias: "amend", name: "update" }],
    [mint, { name: "update", validators: [{ type: "owner" }] }],
    [{ name: "mint" }, { name: "update" }],
    [mint, { name: "update" }, { name: "transfer" }],
    [mint],
  ]) {
    assert.match(
      templateProblems({ ...fresh, rawActions }, expected, { publicView: false }).join(";"),
      /owner rule/,
      JSON.stringify(rawActions),
    );
  }

  // Fresh (nothing made from it yet), for one object, with its own metadata.
  assert.match(
    templateProblems({ ...fresh, mintedCount: 1 }, expected, { publicView: true }).join(";"),
    /already made/,
  );
  assert.match(
    templateProblems({ ...fresh, maxSupply: 2 }, expected, { publicView: true }).join(";"),
    /exactly one object/,
  );
  assert.match(
    templateProblems(
      { ...fresh, metadata: { ...object.metadata, name: "SignuDoc agreement SDT-000000000000" } },
      expected,
      { publicView: true },
    ).join(";"),
    /metadata/,
  );
  assert.match(
    templateProblems({ ...fresh, metadata: { name: object.metadata.name } }, expected, {
      publicView: true,
    }).join(";"),
    /metadata/,
  );
  // Something Dual adds of its own is not this app's to judge (it is in the digest).
  assert.deepEqual(
    templateProblems({ ...fresh, metadata: { ...object.metadata, image: "" } }, expected, {
      publicView: true,
    }),
    [],
  );

  // The owner rule's template is not a legacy agreement's.
  assert.match(
    templateProblems(fresh, { ...expected, policy: "legacy" }, { publicView: false }).join(";"),
    /both private/,
  );

  // At every stage after the mint: still exactly so, and its one object made.
  const minted = { ...fresh, mintedCount: 1 };

  assert.deepEqual(ownerRuleTemplateProblems(minted, TEMPLATE), []);
  assert.match(ownerRuleTemplateProblems(fresh, TEMPLATE).join(";"), /already made/);
  assert.match(
    ownerRuleTemplateProblems({ ...minted, mintedCount: null }, TEMPLATE).join(";"),
    /already made/,
  );
  assert.match(
    ownerRuleTemplateProblems(
      { ...minted, rawActions: [mint, { alias: "amend", name: "update" }] },
      TEMPLATE,
    ).join(";"),
    /owner rule/,
  );
  assert.match(ownerRuleTemplateProblems(minted, OBJECT).join(";"), /different template/);

  // A legacy digest is computed exactly as the release before pinned it.
  const legacyRead = {
    ...fresh,
    actions: [
      { access: "private", name: "update" },
      { access: "private", name: "mint" },
    ],
    rawActions: legacy.actions as unknown[],
  };

  assert.equal(
    templateDigest(legacyRead, "legacy"),
    createHash("sha256")
      .update(
        canonicalJson({
          actions: [
            { access: "private", name: "mint" },
            { access: "private", name: "update" },
          ],
          custom: object.custom,
          id: TEMPLATE,
          max_supply: 1,
          name,
          owner: OWNER,
          public_custom: [...TENANT_SNAPSHOT_KEYS].sort(),
        }),
      )
      .digest("hex"),
  );

  // An owner-rule digest names its policy and covers the actions exactly as
  // Dual stated them (whatever their order), and the metadata.
  const digest = templateDigest(fresh, "owner-update-v1");

  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(digest, templateDigest(fresh, "legacy"));
  assert.equal(
    digest,
    templateDigest({ ...fresh, rawActions: [...fresh.rawActions].reverse() }, "owner-update-v1"),
  );
  assert.notEqual(
    digest,
    templateDigest(
      { ...fresh, rawActions: [mint, { name: "update", validators: [] }] },
      "owner-update-v1",
    ),
  );
  assert.notEqual(
    digest,
    templateDigest({ ...fresh, metadata: { ...object.metadata, category: "x" } }, "owner-update-v1"),
  );
});

test("a stage's confirmed attempt stands for it, whatever a stale worker opened after it", () => {
  const confirmed = journalEntry({ resultId: "act-1", settled: "confirmed" });
  // Opened by workers that read the journal before the confirmation: one
  // closed unsent, one never claimed.
  const abandoned = journalEntry({
    attempt: 2,
    dispatch: "none",
    httpStatus: null,
    settled: "not_applied",
  });
  const stale = journalEntry({ attempt: 3, dispatch: "none", httpStatus: null });

  assert.equal(latestWrite([confirmed, stale], "first_signed"), confirmed);
  assert.equal(latestWrite([abandoned, confirmed, stale], "first_signed"), confirmed);
  assert.equal(stageHold([confirmed, abandoned], "first_signed"), null);

  // Without a confirmed attempt, the latest stands, as before.
  assert.equal(latestWrite([abandoned, stale], "first_signed")?.attempt, 3);

  // The agreement's key is renewed: its latest attempt stands, as before.
  const keys = [1, 2].map((attempt) =>
    journalEntry({ attempt, settled: "confirmed", step: "authority" }),
  );

  assert.equal(latestWrite(keys, "authority")?.attempt, 2);
});

test("an owner-rule object's history is exactly its writes: in nonce order, each the one recorded, nothing else", () => {
  const rows: HistoryRow[] = (["mint", "update", "update", "update"] as const).map(
    (name, index) => ({
      actionId: `action-${String(index)}`,
      name,
      nextStateHash: stateHash(`state ${String(index + 1)}`),
      prevStateHash: index === 0 ? null : stateHash(`state ${String(index)}`),
      stateChangeId: `change-${String(index)}`,
    }),
  );
  // As Dual lists them: newest first, the owner's address in mixed case, the
  // mint from an all-zero state.
  const listed = (count = rows.length) =>
    rows
      .slice(0, count)
      .map((row, index) => ({
        action_id: row.actionId,
        action_name: row.name,
        current_owner: OWNER.toUpperCase().replace("0X", "0x"),
        id: row.stateChangeId,
        next_nonce: index + 1,
        next_state_hash: row.nextStateHash,
        object_id: OBJECT,
        prev_nonce: index,
        prev_state_hash: row.prevStateHash ?? NO_STATE,
      }))
      .reverse();
  const check = (json: unknown, expected: readonly HistoryRow[] = rows) =>
    historyProblems(parseObjectHistory(json), {
      objectId: OBJECT,
      owner: OWNER,
      rows: expected,
    });
  const at = (nonce: number, change: Record<string, unknown>) =>
    listed().map((row) => (row.next_nonce === nonce ? { ...row, ...change } : row));

  assert.deepEqual(check({ state_changes: listed() }), { lagging: false, problems: [] });

  // Dual's order, its spelling of a nonce, a mint's missing previous nonce.
  for (const json of [
    { state_changes: [...listed()].reverse() },
    {
      state_changes: listed().map((row) => ({
        ...row,
        next_nonce: String(row.next_nonce),
        prev_nonce: String(row.prev_nonce),
      })),
    },
    { state_changes: at(1, { prev_nonce: null }) },
    { next: null, state_changes: listed() },
  ]) {
    assert.deepEqual(check(json), { lagging: false, problems: [] }, JSON.stringify(json));
  }

  // Each stage as it is confirmed: the history so far.
  assert.deepEqual(check({ state_changes: listed(2) }, rows.slice(0, 2)), {
    lagging: false,
    problems: [],
  });

  // Not listed yet: lagging, never a pass.
  assert.deepEqual(check({ state_changes: listed(3) }), { lagging: true, problems: [] });
  assert.deepEqual(check({ state_changes: [] }), { lagging: true, problems: [] });

  // Anything else is a problem: a permit, a grant or a transfer after the
  // writes or in place of one, a cursor to more, the same change twice,
  // another account, another state change, a nonce out of step, another
  // object, a broken chain.
  const permit = {
    ...listed()[0]!,
    action_id: "permit-action",
    action_name: "permit",
    id: "change-4",
    next_nonce: 5,
    next_state_hash: stateHash("state 5"),
    prev_nonce: 4,
    prev_state_hash: rows[3]!.nextStateHash,
  };

  for (const json of [
    { state_changes: [permit, ...listed()] },
    { state_changes: [{ ...permit, action_name: "grant" }, ...listed()] },
    {
      state_changes: [
        { ...permit, action_name: "transfer", current_owner: STRANGER },
        ...listed(),
      ],
    },
    { state_changes: at(4, { action_id: "permit-action", action_name: "permit" }) },
    { state_changes: at(4, { current_owner: STRANGER }) },
    { next: "more", state_changes: listed() },
    { state_changes: [...listed(), listed()[3]!] },
    { state_changes: at(2, { id: "another-change" }) },
    { state_changes: at(2, { id: null }) },
    { state_changes: at(2, { prev_nonce: 0 }) },
    { state_changes: at(3, { object_id: TEMPLATE }) },
    { state_changes: at(3, { prev_state_hash: stateHash("elsewhere") }) },
    { state_changes: at(4, { next_state_hash: stateHash("elsewhere") }) },
    // Fewer, but not the first ones: not lagging, wrong.
    { state_changes: listed().slice(0, 3) },
  ]) {
    const result = check(json);

    assert.ok(result.problems.length > 0, JSON.stringify(json));
    assert.equal(result.lagging, false);
  }

  // Not a history at all: unreadable, nothing concluded.
  assert.throws(() => parseObjectHistory({ state_changes: null }));
  assert.throws(() => parseObjectHistory([]));
  assert.throws(() => parseObjectHistory({ state_changes: [{ next_nonce: "0x1" }] }));
});

// ---------------------------------------------------------------- browser verifier

// The fake identifiers unless pinned otherwise (OWNER_RULE_REPAIR's keys).
async function publishedRecord(
  pins: Partial<Record<keyof typeof OWNER_RULE_REPAIR, string>> = {},
) {
  const ref = pins.business_ref ?? newBusinessRef();
  const organizationId = pins.organization_id ?? ORG;
  const list = snapshots(ref, organizationId);

  return {
    record: {
      record_schema: "signudoc-tenant-record-v1",
      network: "dual-sandbox",
      dual_origin: "https://api-sandbox.dual.network",
      snapshot_schema: "signudoc-tenant-agreement-v1",
      business_ref: ref,
      organization_id: organizationId,
      owner: pins.owner ?? OWNER,
      template_id: pins.template_id ?? TEMPLATE,
      template_sha256: hex("6"),
      object_id: pins.object_id ?? OBJECT,
      final_sha256: hex("5"),
      stages: list.map((snapshot, index) => ({
        stage: snapshot.stage,
        action_id:
          index === 0 && pins.mint_action_id
            ? pins.mint_action_id
            : `action-${String(index)}`,
        nonce: 10 + index,
        data_hash: tenantDataHash(snapshot),
        prev_state_hash:
          index === 0 ? null : stateHash(`state ${String(index)}`),
        next_state_hash: stateHash(`state ${String(index + 1)}`),
        state_change_id: `change-${String(index)}`,
        snapshot,
      })),
      seal: { certificate_sha256: hex("7") },
    },
    snapshots: list,
  };
}

type Published = Awaited<ReturnType<typeof publishedRecord>>;

// The object's history as Dual lists it: one change per action, the owner's
// address in mixed case, and the mint starting from an all-zero state hash.
function stateChanges(record: Published["record"]) {
  return record.stages.map((stage, index) => ({
    action_id: stage.action_id,
    action_name: index === 0 ? "mint" : "update",
    current_owner: record.owner.toUpperCase().replace("0X", "0x"),
    id: stage.state_change_id,
    next_nonce: index + 1,
    next_state_hash: stage.next_state_hash,
    object_id: record.object_id,
    prev_nonce: index,
    prev_state_hash: stage.prev_state_hash ?? `0x${"0".repeat(64)}`,
  }));
}

function fakeDual(
  published: Published,
  changes: {
    owner?: string;
    pending?: boolean;
    custom?: Record<string, unknown>;
    stateHash?: string | null;
    // The template's actions and factory, when not the app's own.
    actions?: unknown[];
    factory?: Record<string, unknown>;
    // The object's history, when not exactly its four actions.
    history?: unknown;
    // The object's nonce, when not one per action.
    objectNonce?: unknown;
    // The account the action logs name, when not the record's owner.
    account?: string;
    // A stage's affected object in its action log, by stage index, when not
    // as the record names it.
    affected?: Record<number, Record<string, unknown>>;
  } = {},
) {
  const { record } = published;

  return async (href: string) => {
    const url = new URL(href);

    assert.equal(url.origin, "https://api-sandbox.dual.network");
    assert.ok(url.searchParams.get("_cb"), "always fresh");

    if (url.pathname === `/public/objects/${record.object_id}`) {
      return {
        json: {
          custom: changes.custom ?? record.stages[3]!.snapshot,
          id: record.object_id,
          nonce: "objectNonce" in changes ? changes.objectNonce : record.stages.length,
          owner: changes.owner ?? record.owner,
          // The state the completed stage's action left it in, unless changed.
          state_hash:
            "stateHash" in changes
              ? changes.stateHash
              : record.stages[3]!.next_state_hash,
          template_id: record.template_id,
        },
        status: 200,
      };
    }

    if (url.pathname === `/public/objects/${record.object_id}/state-changes`) {
      assert.equal(url.searchParams.get("limit"), "5");

      return {
        json: changes.history ?? { state_changes: stateChanges(record) },
        status: 200,
      };
    }

    if (url.pathname === `/public/templates/${record.template_id}`) {
      return {
        json: {
          actions: changes.actions ?? [
            { access: { type: "private" }, name: "mint" },
            { access: { type: "private" }, name: "update" },
          ],
          factory: changes.factory ?? { max_supply: 1, minted_count: 1 },
          id: record.template_id,
        },
        status: 200,
      };
    }

    if (url.pathname === "/public/action-logs") {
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
              status: changes.pending && index === 3 ? "pending" : "completed",
            },
          ],
        },
        status: 200,
      };
    }

    return { json: null, status: 404 };
  };
}

test("the browser verifier passes only when Dual shows exactly the published record of this file", async () => {
  const published = await publishedRecord();
  const { record } = published;

  assert.deepEqual(recordProblems(record), []);

  const pass = await checkAgainstDual({
    fileSha256: hex("5"),
    getJson: fakeDual(published),
    record,
  });

  assert.equal(pass.outcome, "pass", JSON.stringify(pass.checks));

  // Another file.
  assert.equal(
    (await checkAgainstDual({ fileSha256: hex("8"), getJson: fakeDual(published), record }))
      .outcome,
    "fail",
  );

  // Another account holds the object: not this sender's record.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, { owner: `0x${"9".repeat(40)}` }),
        record,
      })
    ).outcome,
    "fail",
  );

  // The object holds something else.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, {
          custom: { ...record.stages[3]!.snapshot, source_sha256: hex("9") },
        }),
        record,
      })
    ).outcome,
    "fail",
  );

  // Dual has not settled the last action yet: not verified, not failed.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, { pending: true }),
        record,
      })
    ).outcome,
    "behind",
  );

  // The object has moved on since the last action, though it still holds the
  // completed record: its state_hash is not that action's next_state_hash.
  // The file and the object match, and still it is not this record.
  const movedOn = await checkAgainstDual({
    fileSha256: hex("5"),
    getJson: fakeDual(published, { stateHash: stateHash("state 5") }),
    record,
  });

  assert.equal(movedOn.outcome, "fail");
  assert.equal(
    movedOn.checks.find((item) => item.id === "object")?.status,
    "fail",
  );

  // Dual must state the object's state_hash.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, { stateHash: null }),
        record,
      })
    ).outcome,
    "fail",
  );

  // The same hash without 0x and in capitals is the same state.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, {
          stateHash: record.stages[3]!.next_state_hash.slice(2).toUpperCase(),
        }),
        record,
      })
    ).outcome,
    "pass",
  );

  // While the last action is pending its state is not compared yet: the
  // object still in the state before it is behind, not failed.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published, {
          pending: true,
          stateHash: record.stages[2]!.next_state_hash,
        }),
        record,
      })
    ).outcome,
    "behind",
  );

  // Dual cannot be read: nothing concluded.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: async () => {
          throw new TypeError("offline");
        },
        record,
      })
    ).outcome,
    "unavailable",
  );

  // A record that is not consistent on its own is refused before Dual is asked.
  const broken = structuredClone(record);

  broken.stages[2]!.snapshot.first_sha256 = hex("0");
  assert.equal(
    (await checkAgainstDual({ fileSha256: hex("5"), getJson: fakeDual(published), record: broken }))
      .outcome,
    "fail",
  );

  // A record pointing anywhere but Dual Sandbox is refused.
  assert.equal(
    (
      await checkAgainstDual({
        fileSha256: hex("5"),
        getJson: fakeDual(published),
        record: { ...record, dual_origin: "https://evil.example" },
      })
    ).outcome,
    "fail",
  );
});

test("only the pinned QA agreement may leave update to Dual's owner rule, and only while its whole history is its four actions", async () => {
  const pinned = await publishedRecord(OWNER_RULE_REPAIR);
  const { record } = pinned;
  const rows = stateChanges(record);
  const historyPath = `/public/objects/${record.object_id}/state-changes`;
  const stranger = `0x${"9".repeat(40)}`;
  const mint = { access: { type: "private" }, name: "mint" };
  // As repaired: update with no access setting of its own.
  const ownerRule = [mint, { name: "update" }];
  const statusOf = (
    result: { checks: Array<{ id: string; status: string }> },
    id: string,
  ) => result.checks.find((item) => item.id === id)?.status;
  // Checks a record against the fake Dual, its template as repaired unless
  // changed, keeping the paths read.
  const verify = async (
    published: Published,
    changes: Parameters<typeof fakeDual>[1] = {},
    fileSha256 = hex("5"),
  ) => {
    const paths: string[] = [];
    const answer = fakeDual(published, { actions: ownerRule, ...changes });
    const result = await checkAgainstDual({
      fileSha256,
      getJson: async (href: string) => {
        paths.push(new URL(href).pathname);

        return answer(href);
      },
      record: published.record,
    });

    return { ...result, paths };
  };

  assert.deepEqual(recordProblems(record), []);

  // As repaired, with exactly its four actions in its history: verified,
  // and the history is a check of its own.
  const passed = await verify(pinned);

  assert.equal(passed.outcome, "pass", JSON.stringify(passed.checks));
  assert.deepEqual(
    passed.checks.map((item) => [item.id, item.status]),
    [
      ["record", "pass"],
      ["file", "pass"],
      ["object", "pass"],
      ["template", "pass"],
      ["actions", "pass"],
      ["history", "pass"],
    ],
  );
  assert.ok(passed.paths.includes(historyPath));

  // Dual's listing order and its spelling of a nonce are not relied on.
  for (const history of [
    { state_changes: [...rows].reverse() },
    {
      state_changes: rows.map((row) => ({
        ...row,
        next_nonce: String(row.next_nonce),
      })),
    },
  ]) {
    assert.equal((await verify(pinned, { history })).outcome, "pass");
  }

  // Every other record keeps its rule and has no history read: both actions
  // private passes; the repaired template fails, with each pinned identifier
  // changed in turn (another agreement, organization, issuer, template,
  // object, or not the original mint).
  const legacy = await verify(await publishedRecord(), {
    actions: [mint, { access: { type: "private" }, name: "update" }],
  });

  assert.equal(legacy.outcome, "pass", JSON.stringify(legacy.checks));
  assert.equal(statusOf(legacy, "history"), undefined);
  assert.ok(!legacy.paths.some((path) => path.endsWith("/state-changes")));

  for (const pins of [
    { ...OWNER_RULE_REPAIR, business_ref: newBusinessRef() },
    { ...OWNER_RULE_REPAIR, organization_id: ORG },
    { ...OWNER_RULE_REPAIR, owner: OWNER },
    { ...OWNER_RULE_REPAIR, template_id: TEMPLATE },
    { ...OWNER_RULE_REPAIR, object_id: OBJECT },
    { ...OWNER_RULE_REPAIR, mint_action_id: "e".repeat(24) },
  ]) {
    const result = await verify(await publishedRecord(pins));

    assert.equal(result.outcome, "fail", JSON.stringify(pins));
    assert.equal(statusOf(result, "template"), "fail");
    assert.equal(statusOf(result, "history"), undefined);
    assert.ok(!result.paths.some((path) => path.endsWith("/state-changes")));
  }

  // Another file.
  const otherFile = await verify(pinned, {}, hex("8"));

  assert.equal(otherFile.outcome, "fail");
  assert.equal(statusOf(otherFile, "file"), "fail");

  // Another account holds the object, as Dual and its history show.
  const taken = await verify(pinned, {
    history: {
      state_changes: rows.map((row) => ({ ...row, current_owner: stranger })),
    },
    owner: stranger,
  });

  assert.equal(taken.outcome, "fail");
  assert.equal(statusOf(taken, "object"), "fail");
  assert.equal(statusOf(taken, "history"), "fail");

  // The template exactly as repaired and nothing more: no org editor, alias,
  // validators or other access, no other action, one object and that made.
  for (const changes of [
    { actions: [mint, { access: { type: "org" }, name: "update" }] },
    { actions: [mint, { editor: "organization", name: "update" }] },
    { actions: [mint, { alias: "amend", name: "update" }] },
    { actions: [mint, { name: "update", validators: [{ type: "owner" }] }] },
    { actions: [mint, { access: { type: "public" }, name: "update" }] },
    { actions: [{ name: "mint" }, { name: "update" }] },
    { actions: [...ownerRule, { name: "transfer" }] },
    { factory: { max_supply: 2, minted_count: 1 } },
    { factory: { max_supply: 1, minted_count: 0 } },
    { factory: { max_supply: 1 } },
  ]) {
    const result = await verify(pinned, changes);

    assert.equal(result.outcome, "fail", JSON.stringify(changes));
    assert.equal(statusOf(result, "template"), "fail");
  }

  // Anything else in the object's history: a permit, a grant or a transfer
  // after the four actions or in place of one, a cursor to more, fewer than
  // four, the same change twice, another object's, another state, no list.
  const permit = {
    ...rows[3]!,
    action_id: "f".repeat(24),
    action_name: "permit",
    id: "change-4",
    next_nonce: 5,
    next_state_hash: stateHash("state 5"),
    prev_nonce: 4,
    prev_state_hash: rows[3]!.next_state_hash,
  };
  const first = rows.slice(0, 3);
  const grantInstead = {
    ...rows[3]!,
    action_id: permit.action_id,
    action_name: "grant",
  };

  for (const history of [
    { state_changes: [...rows, permit] },
    { state_changes: [...rows, { ...permit, action_name: "grant" }] },
    {
      state_changes: [
        ...rows,
        { ...permit, action_name: "transfer", current_owner: stranger },
      ],
    },
    { state_changes: [...first, grantInstead] },
    { state_changes: [...first, { ...rows[3]!, current_owner: stranger }] },
    { next: "more", state_changes: rows },
    { state_changes: first },
    { state_changes: [...rows, rows[3]!] },
    { state_changes: [{ ...rows[0]!, object_id: OBJECT }, ...rows.slice(1)] },
    {
      state_changes: [
        ...first,
        { ...rows[3]!, next_state_hash: stateHash("elsewhere") },
      ],
    },
    { state_changes: null },
    [],
  ]) {
    const result = await verify(pinned, { history });

    assert.equal(result.outcome, "fail", JSON.stringify(history));
    assert.equal(statusOf(result, "history"), "fail");
  }

  // While Dual has not settled the last action, fewer changes may be listed:
  // not verified yet. One that is not these actions still fails.
  const waiting = await verify(pinned, {
    history: { state_changes: first },
    pending: true,
  });

  assert.equal(waiting.outcome, "behind", JSON.stringify(waiting.checks));
  assert.equal(statusOf(waiting, "history"), "unavailable");
  assert.equal(
    (
      await verify(pinned, {
        history: { state_changes: [...first, grantInstead] },
        pending: true,
      })
    ).outcome,
    "fail",
  );

  // The history cannot be read: nothing concluded.
  const answer = fakeDual(pinned, { actions: ownerRule });
  const offline = await checkAgainstDual({
    fileSha256: hex("5"),
    getJson: async (href: string) => {
      if (new URL(href).pathname === historyPath) {
        throw new TypeError("offline");
      }

      return answer(href);
    },
    record,
  });

  assert.equal(offline.outcome, "unavailable");
  assert.equal(statusOf(offline, "history"), "unavailable");
});

test("a record made under the owner rule verifies, with no pin, only while its template is exactly that rule and its object's whole history is its four actions; the app reads the history the same way", async () => {
  const base = await publishedRecord();
  const owned = { ...base, record: { ...base.record, policy: OWNER_UPDATE_POLICY } };
  const { record } = owned;
  const rows = stateChanges(record);
  const historyPath = `/public/objects/${record.object_id}/state-changes`;
  const mint = { access: { type: "private" }, name: "mint" };
  const ownerRule = [mint, { name: "update" }];
  const statusOf = (
    result: { checks: Array<{ id: string; status: string }> },
    id: string,
  ) => result.checks.find((item) => item.id === id)?.status;
  const verify = async (
    changes: Parameters<typeof fakeDual>[1] = {},
    target: unknown = record,
    fileSha256 = hex("5"),
  ) => {
    const paths: string[] = [];
    const answer = fakeDual(owned, { actions: ownerRule, ...changes });
    const result = await checkAgainstDual({
      fileSha256,
      getJson: async (href: string) => {
        paths.push(new URL(href).pathname);

        return answer(href);
      },
      record: target,
    });

    return { ...result, paths };
  };
  // The app's own reading of the same history (ledger.ts), as its read-back
  // makes it once every action has settled.
  const appRows: HistoryRow[] = record.stages.map((stage, index) => ({
    actionId: stage.action_id,
    name: index === 0 ? ("mint" as const) : ("update" as const),
    nextStateHash: stage.next_state_hash,
    prevStateHash: stage.prev_state_hash,
    stateChangeId: stage.state_change_id,
  }));
  const appVerdict = (history: unknown) => {
    let result: ReturnType<typeof historyProblems>;

    try {
      result = historyProblems(parseObjectHistory(history), {
        objectId: record.object_id,
        owner: record.owner,
        rows: appRows,
      });
    } catch {
      return "fail";
    }

    return result.problems.length > 0 ? "fail" : result.lagging ? "behind" : "pass";
  };

  assert.deepEqual(recordProblems(record), []);

  // Exactly so: verified, the history a check of its own, no pin needed.
  const passed = await verify();

  assert.equal(passed.outcome, "pass", JSON.stringify(passed.checks));
  assert.deepEqual(
    passed.checks.map((item) => [item.id, item.status]),
    [
      ["record", "pass"],
      ["file", "pass"],
      ["object", "pass"],
      ["template", "pass"],
      ["actions", "pass"],
      ["history", "pass"],
    ],
  );
  assert.ok(passed.paths.includes(historyPath));
  assert.equal(appVerdict({ state_changes: rows }), "pass");

  // Dual's listing order, its spelling of nonces and the order of the
  // template's actions are not relied on.
  for (const history of [
    { state_changes: [...rows].reverse() },
    {
      state_changes: rows.map((row) => ({
        ...row,
        next_nonce: String(row.next_nonce),
        prev_nonce: String(row.prev_nonce),
      })),
    },
  ]) {
    assert.equal((await verify({ history })).outcome, "pass", JSON.stringify(history));
    assert.equal(appVerdict(history), "pass");
  }

  assert.equal((await verify({ actions: [{ name: "update" }, mint] })).outcome, "pass");
  assert.equal((await verify({ objectNonce: "4" })).outcome, "pass");

  // A policy this page does not know: refused before Dual is asked anything.
  const unknown = await verify({}, { ...record, policy: "owner-update-v9" });

  assert.equal(unknown.outcome, "fail");
  assert.equal(statusOf(unknown, "record"), "fail");
  assert.deepEqual(unknown.paths, []);

  // The same record not naming its policy is held to the original rule.
  const unnamed = await verify({}, base.record);

  assert.equal(unnamed.outcome, "fail");
  assert.equal(statusOf(unnamed, "template"), "fail");

  // Consistent on its own: each stage names its state change and the states
  // it went from and to, chained.
  for (const [index, change] of [
    [2, { state_change_id: "" }],
    [2, { prev_state_hash: stateHash("elsewhere") }],
    [0, { prev_state_hash: stateHash("elsewhere") }],
    [3, { next_state_hash: null }],
  ] as const) {
    const broken = {
      ...record,
      stages: record.stages.map((stage, at) => (at === index ? { ...stage, ...change } : stage)),
    };

    assert.ok(recordProblems(broken).length > 0, JSON.stringify(change));
    assert.equal((await verify({}, broken)).outcome, "fail");
  }

  // Another file.
  const otherFile = await verify({}, record, hex("8"));

  assert.equal(otherFile.outcome, "fail");
  assert.equal(statusOf(otherFile, "file"), "fail");

  // The template exactly so: not the legacy explicit private update, no
  // other access, editor, alias, validators or action; one object, made.
  for (const changes of [
    { actions: [mint, { access: { type: "private" }, name: "update" }] },
    { actions: [mint, { access: { type: "org" }, name: "update" }] },
    { actions: [mint, { editor: "organization", name: "update" }] },
    { actions: [mint, { alias: "amend", name: "update" }] },
    { actions: [mint, { name: "update", validators: [{ type: "owner" }] }] },
    { actions: [{ name: "mint" }, { name: "update" }] },
    { actions: [...ownerRule, { name: "transfer" }] },
    { factory: { max_supply: 2, minted_count: 1 } },
    { factory: { max_supply: 1, minted_count: 0 } },
    { factory: { max_supply: 1 } },
  ]) {
    const result = await verify(changes);

    assert.equal(result.outcome, "fail", JSON.stringify(changes));
    assert.equal(statusOf(result, "template"), "fail");
  }

  // The object: another account holds it; Dual changed it more often than
  // its four actions (nonce 5), or does not say how often.
  for (const changes of [
    { owner: STRANGER },
    { objectNonce: 5 },
    { objectNonce: undefined },
    { objectNonce: "4.0" },
  ]) {
    const result = await verify(changes);

    assert.equal(result.outcome, "fail", JSON.stringify(changes));
    assert.equal(statusOf(result, "object"), "fail");
  }

  // A foreign issuer: the actions were taken by another account.
  const foreign = await verify({ account: STRANGER });

  assert.equal(foreign.outcome, "fail");
  assert.equal(statusOf(foreign, "actions"), "fail");

  // The exact action must name the state change the record and the history
  // name: an action log that says another, or none, is not this record.
  for (const affected of [
    { 2: { state_change_id: "another-change" } },
    { 2: { state_change_id: undefined } },
  ]) {
    const result = await verify({ affected });

    assert.equal(result.outcome, "fail", JSON.stringify(affected));
    assert.equal(statusOf(result, "actions"), "fail");
    assert.equal(statusOf(result, "history"), "pass");
  }

  // The history: a permit, grant or transfer after the four actions or in
  // place of one, a cursor to more, another state change, nonce, owner,
  // object or state. The app's own reading agrees on every one.
  const permit = {
    ...rows[3]!,
    action_id: "f".repeat(24),
    action_name: "permit",
    id: "change-4",
    next_nonce: 5,
    next_state_hash: stateHash("state 5"),
    prev_nonce: 4,
    prev_state_hash: rows[3]!.next_state_hash,
  };
  const first = rows.slice(0, 3);
  const at = (index: number, change: Record<string, unknown>) =>
    rows.map((row, position) => (position === index ? { ...row, ...change } : row));

  for (const history of [
    { state_changes: [...rows, permit] },
    { state_changes: [...rows, { ...permit, action_name: "grant" }] },
    {
      state_changes: [
        ...rows,
        { ...permit, action_name: "transfer", current_owner: STRANGER },
      ],
    },
    { state_changes: at(3, { action_id: permit.action_id, action_name: "permit" }) },
    { state_changes: at(3, { current_owner: STRANGER }) },
    { next: "more", state_changes: rows },
    { state_changes: [...rows, rows[3]!] },
    { state_changes: at(1, { id: "another-change" }) },
    { state_changes: at(1, { id: undefined }) },
    { state_changes: at(2, { prev_nonce: 1 }) },
    { state_changes: at(0, { object_id: TEMPLATE }) },
    { state_changes: at(3, { next_state_hash: stateHash("elsewhere") }) },
    { state_changes: rows.slice(1) },
  ]) {
    const result = await verify({ history });

    assert.equal(result.outcome, "fail", JSON.stringify(history));
    assert.equal(statusOf(result, "history"), "fail");
    assert.equal(appVerdict(history), "fail", JSON.stringify(history));
  }

  // Partial reads are never a pass. Dual has not listed the last change
  // yet: not verified yet, as the app also reads it.
  const lagging = await verify({ history: { state_changes: first } });

  assert.equal(lagging.outcome, "behind", JSON.stringify(lagging.checks));
  assert.equal(statusOf(lagging, "history"), "unavailable");
  assert.equal(appVerdict({ state_changes: first }), "behind");

  // The last action not settled yet: behind; a change that is not these
  // actions still fails.
  assert.equal(
    (await verify({ history: { state_changes: first }, pending: true })).outcome,
    "behind",
  );
  assert.equal(
    (
      await verify({
        history: { state_changes: [...first, { ...rows[3]!, action_name: "grant" }] },
        pending: true,
      })
    ).outcome,
    "fail",
  );

  // The history cannot be read: nothing concluded.
  const answer = fakeDual(owned, { actions: ownerRule });
  const offline = await checkAgainstDual({
    fileSha256: hex("5"),
    getJson: async (href: string) => {
      if (new URL(href).pathname === historyPath) {
        throw new TypeError("offline");
      }

      return answer(href);
    },
    record,
  });

  assert.equal(offline.outcome, "unavailable");
  assert.equal(statusOf(offline, "history"), "unavailable");
});
