import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { TenantTransport } from "./client.ts";
import type { TenantContext } from "./context.ts";
import {
  readBackStage,
  settleLostAction,
  type LostActionSettlement,
  type StageExpectation,
  type StageReadback,
} from "./ledger.ts";
import { buildTenantSnapshot, tenantDataHash } from "./snapshot.ts";

// Reconciliation, read against a stand-in for Dual's public routes. Each
// test calls readBackStage and settleLostAction as record.ts does, and every
// answer goes through the real client and parsers: only fetch is replaced.
// Nothing here may send, so every request must be a read.
//
//   - A stage is confirmed only when the object's state_hash is stated and
//     is the action's next_state_hash for it (as hashes: 0x and case aside).
//   - An action whose answer was lost is not_applied only when another
//     action of the sender account settled at its explicit number. Nothing
//     listed there stays unknown, whatever the account's number says.
//   - Under owner-update-v1, also: the template exactly the owner rule, the
//     object's nonce one per write, and its whole public history exactly
//     the writes (a permit, a transfer or a cursor is a mismatch; a history
//     not listed in full yet is pending).

const BASE = "https://api-sandbox.dual.test";
const OWNER = `0x${"a1".repeat(20)}`;
const STRANGER = `0x${"b2".repeat(20)}`;
const ORGANIZATION_ID = "65f0a1b2c3d4e5f600000001";
const TEMPLATE_ID = "65f0a1b2c3d4e5f600000002";
const OBJECT_ID = "65f0a1b2c3d4e5f600000003";
const OTHER_OBJECT_ID = "65f0a1b2c3d4e5f600000004";
const NONCE = 7;

// State hashes as Dual writes them: 0x and 64 hex characters.
const PREVIOUS_STATE = `0x${"9f".repeat(32)}`;
const NEXT_STATE = `0x${"ab".repeat(32)}`;
const MOVED_STATE = `0x${"cd".repeat(32)}`;

const AGREEMENT = {
  businessRef: "SDT-0123456789AB",
  organizationId: ORGANIZATION_ID,
};
const ISSUED = buildTenantSnapshot(AGREEMENT, "issued", {
  manifest_sha256: "b".repeat(64),
  source_sha256: "a".repeat(64),
});
const FIRST = buildTenantSnapshot(AGREEMENT, "first_signed", {
  first_sha256: "c".repeat(64),
  manifest_sha256: "b".repeat(64),
  source_sha256: "a".repeat(64),
});

const TEMPLATE = {
  actions: [
    { access: { type: "private" }, name: "mint" },
    { access: { type: "private" }, name: "update" },
  ],
  factory: { max_supply: 1, minted_count: 1 },
  id: TEMPLATE_ID,
  name: "signudoc-agreement-sdt-0123456789ab",
  object: {},
};

/** What record.ts reads back for the mint and for the first guest's update. */
const ISSUED_STAGE: StageExpectation = {
  actionId: "act-issued-1",
  nonce: NONCE,
  objectId: OBJECT_ID,
  organizationId: ORGANIZATION_ID,
  owner: OWNER,
  previousNextStateHash: null,
  snapshot: ISSUED,
  stage: "issued",
  templateId: TEMPLATE_ID,
};
const FIRST_STAGE: StageExpectation = {
  ...ISSUED_STAGE,
  actionId: "act-first-1",
  previousNextStateHash: PREVIOUS_STATE,
  snapshot: FIRST,
  stage: "first_signed",
};

/** What record.ts settles when the mint's or the update's answer was lost. */
const LOST_MINT = {
  nonce: NONCE,
  objectId: null,
  owner: OWNER,
  snapshot: ISSUED,
  stage: "issued",
  templateId: TEMPLATE_ID,
} as const;
const LOST_UPDATE = {
  ...LOST_MINT,
  objectId: OBJECT_ID,
  snapshot: FIRST,
  stage: "first_signed",
} as const;

function objectAt(custom: Record<string, string>, stateHash?: string, nonce = 2) {
  return {
    custom,
    id: OBJECT_ID,
    nonce,
    owner: OWNER,
    template_id: TEMPLATE_ID,
    ...(stateHash === undefined ? {} : { state_hash: stateHash }),
  };
}

/** The template an owner-update-v1 agreement gets: update left to Dual's owner rule. */
const OWNER_RULE_TEMPLATE = {
  ...TEMPLATE,
  actions: [{ access: { type: "private" }, name: "mint" }, { name: "update" }],
};

/** A row of the object's public history, as Dual lists it: the mint unless changed. */
function changeRow(overrides: Record<string, unknown> = {}) {
  return {
    action_id: "act-issued-1",
    action_name: "mint",
    current_owner: OWNER,
    id: "sc-1",
    next_nonce: 1,
    next_state_hash: NEXT_STATE,
    object_id: OBJECT_ID,
    prev_nonce: 0,
    prev_state_hash: `0x${"0".repeat(64)}`,
    ...overrides,
  };
}

/** The mint, then the first guest's update, as the history lists them for FIRST_STAGE. */
const MINT_THEN_FIRST = [
  changeRow({ next_state_hash: PREVIOUS_STATE }),
  changeRow({
    action_id: "act-first-1",
    action_name: "update",
    id: "sc-2",
    next_nonce: 2,
    prev_nonce: 1,
    prev_state_hash: PREVIOUS_STATE,
  }),
];

const ISSUED_OWNER_STAGE: StageExpectation = {
  ...ISSUED_STAGE,
  ownerRule: { confirmed: [] },
};
const FIRST_OWNER_STAGE: StageExpectation = {
  ...FIRST_STAGE,
  ownerRule: {
    confirmed: [
      {
        actionId: "act-issued-1",
        name: "mint",
        nextStateHash: PREVIOUS_STATE,
        prevStateHash: null,
        stateChangeId: "sc-1",
      },
    ],
  },
};

function mintLog(
  overrides: Record<string, unknown> = {},
  affected: Record<string, unknown> = {},
) {
  return {
    account: OWNER,
    affected_objects: [
      {
        id: OBJECT_ID,
        next_state_hash: NEXT_STATE,
        state_change_id: "sc-1",
        template_id: TEMPLATE_ID,
        ...affected,
      },
    ],
    id: "act-issued-1",
    name: "mint",
    nonce: NONCE,
    params: {
      data_hash: tenantDataHash(ISSUED),
      num: 1,
      template_id: TEMPLATE_ID,
      to: OWNER,
    },
    status: "completed",
    ...overrides,
  };
}

function updateLog(
  overrides: Record<string, unknown> = {},
  affected: Record<string, unknown> = {},
) {
  return {
    account: OWNER,
    affected_objects: [
      {
        id: OBJECT_ID,
        next_state_hash: NEXT_STATE,
        prev_state_hash: PREVIOUS_STATE,
        state_change_id: "sc-2",
        template_id: TEMPLATE_ID,
        ...affected,
      },
    ],
    id: "act-first-1",
    name: "update",
    nonce: NONCE,
    params: { data_hash: tenantDataHash(FIRST), id: OBJECT_ID },
    status: "completed",
    ...overrides,
  };
}

type Answers = {
  /** GET /public/action-logs?account=...: the account's latest actions. */
  actions?: unknown[];
  /** GET /public/objects/{id}/state-changes. Absent: unavailable (503). */
  history?: unknown;
  /** GET /public/action-logs?id=...: the one action read back. */
  log?: unknown;
  /** GET /ebus/nonce: the account's number now. Absent: unavailable. */
  nonce?: number | undefined;
  /** GET /public/objects/{id}. Absent: Dual has no such object. */
  object?: unknown;
  /** GET /public/templates/{id}, when not the legacy TEMPLATE. */
  template?: unknown;
};

/** A stand-in for Dual, and every request made to it. */
function dual(answers: Answers) {
  const requests: string[] = [];
  const answer = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json" },
      status,
    });
  const fetchStub: typeof fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";

    requests.push(`${method} ${url.pathname}`);

    if (method !== "GET") {
      return answer(500, {});
    }

    switch (url.pathname) {
      case `/public/objects/${OBJECT_ID}`:
        return answers.object === undefined
          ? answer(404, {})
          : answer(200, answers.object);
      case `/public/objects/${OBJECT_ID}/state-changes`:
        return answers.history === undefined
          ? answer(503, {})
          : answer(200, answers.history);
      case `/public/templates/${TEMPLATE_ID}`:
        return answer(200, answers.template ?? TEMPLATE);
      case "/public/action-logs":
        if (url.searchParams.has("id")) {
          return answer(200, {
            action_logs: answers.log === undefined ? [] : [answers.log],
          });
        }

        return answer(200, { action_logs: answers.actions ?? [] });
      case "/ebus/nonce":
        return answers.nonce === undefined
          ? answer(503, {})
          : answer(200, { nonce: answers.nonce });
      default:
        return answer(404, {});
    }
  };
  const transport: TenantTransport = {
    bases: { sandbox: BASE } as TenantTransport["bases"],
    fetch: fetchStub,
    limits: {
      attempts: 1,
      backoffMs: [],
      maxResponseBytes: 64 * 1024,
      timeoutMs: 5_000,
    },
    sleep: async () => undefined,
  };

  // The ledger's reads use nothing of the context but its transport.
  return { context: { transport } as TenantContext, requests };
}

function assertOnlyReads(requests: readonly string[]) {
  assert.ok(requests.length > 0, "nothing was read");
  assert.deepEqual(
    requests.filter((request) => !request.startsWith("GET ")),
    [],
  );
}

function factsOf(readback: StageReadback): Record<string, unknown> {
  assert.equal(readback.state, "confirmed", JSON.stringify(readback));

  return "facts" in readback ? readback.facts : {};
}

function problemsOf(
  readback: StageReadback,
  state: "mismatch" | "pending",
): string {
  assert.equal(readback.state, state, JSON.stringify(readback));

  return "problems" in readback ? readback.problems.join("; ") : "";
}

function assertSettled(
  settlement: LostActionSettlement,
  state: LostActionSettlement["state"],
) {
  assert.equal(settlement.state, state, JSON.stringify(settlement));
}

describe("readBackStage: the object is in the state its action left it in", () => {
  test("confirms when the object's state_hash is the action's next_state_hash", async () => {
    const { context, requests } = dual({
      log: mintLog(),
      object: objectAt(ISSUED, NEXT_STATE),
    });
    const facts = factsOf(await readBackStage(context, ISSUED_STAGE));

    assert.equal(facts.object_state_hash, NEXT_STATE);
    assert.equal(facts.next_state_hash, NEXT_STATE);
    assertOnlyReads(requests);
  });

  test("compares them as hashes: a 0x prefix and letter case do not matter", async () => {
    const { context } = dual({
      log: mintLog({}, { next_state_hash: "ab".repeat(32) }),
      object: objectAt(ISSUED, `0x${"AB".repeat(32)}`),
    });

    factsOf(await readBackStage(context, ISSUED_STAGE));
  });

  test("does not confirm an object that has moved on, even with custom unchanged", async () => {
    for (const [stage, log, custom] of [
      [ISSUED_STAGE, mintLog(), ISSUED],
      [FIRST_STAGE, updateLog(), FIRST],
    ] as const) {
      const { context, requests } = dual({
        log,
        object: objectAt(custom, MOVED_STATE),
      });

      assert.match(
        problemsOf(await readBackStage(context, stage), "mismatch"),
        /state_hash is not the action's next_state_hash/,
      );
      assertOnlyReads(requests);
    }
  });

  test("does not confirm when the object's state_hash is not stated", async () => {
    for (const stateHash of [undefined, "", "0x"]) {
      const { context } = dual({
        log: mintLog(),
        object: objectAt(ISSUED, stateHash),
      });

      assert.match(
        problemsOf(await readBackStage(context, ISSUED_STAGE), "mismatch"),
        /object: its state_hash is not stated/,
      );
    }
  });

  test("does not confirm when the action's next_state_hash is not stated", async () => {
    for (const nextStateHash of [null, "0x"]) {
      const { context } = dual({
        log: mintLog({}, { next_state_hash: nextStateHash }),
        object: objectAt(ISSUED, NEXT_STATE),
      });

      assert.match(
        problemsOf(await readBackStage(context, ISSUED_STAGE), "mismatch"),
        /next_state_hash is (?:missing|not stated)/,
      );
    }
  });

  test("keeps a failed action a definite failure, and an unsettled one pending", async () => {
    const failed = dual({
      log: mintLog({ status: "failed" }),
      object: objectAt(ISSUED, MOVED_STATE),
    });

    assert.match(
      problemsOf(await readBackStage(failed.context, ISSUED_STAGE), "mismatch"),
      /failed to settle/,
    );

    const unsettled = dual({
      log: mintLog({ status: "pending" }),
      object: objectAt(ISSUED),
    });

    problemsOf(await readBackStage(unsettled.context, ISSUED_STAGE), "pending");
  });
});

describe("settleLostAction: an action whose answer was lost", () => {
  test("nothing listed at its number is unknown, whether the account's number moved or not", async () => {
    for (const lost of [LOST_MINT, LOST_UPDATE]) {
      // Unchanged, moved on, and not readable.
      for (const nonce of [NONCE, NONCE + 1, NONCE + 5, undefined]) {
        const { context, requests } = dual({ actions: [], nonce });

        assertSettled(await settleLostAction(context, lost), "unknown");
        assertOnlyReads(requests);
      }
    }
  });

  test("an entry at its number that cannot be told apart from it is unknown", async () => {
    const cases = [
      // Accepted, and not yet showing what it did.
      [LOST_UPDATE, { account: OWNER, id: "act-x", name: "update", nonce: NONCE, status: "pending" }],
      [LOST_MINT, { account: OWNER, id: "act-y", name: "mint", nonce: NONCE, status: "completed" }],
    ] as const;

    for (const [lost, entry] of cases) {
      const { context, requests } = dual({ actions: [entry], nonce: NONCE });

      assertSettled(await settleLostAction(context, lost), "unknown");
      assertOnlyReads(requests);
    }
  });

  test("another action of the account at its number, not settled, is unknown", async () => {
    for (const status of ["pending", "failed"]) {
      const { context, requests } = dual({
        actions: [
          updateLog({
            id: "act-other",
            params: { data_hash: tenantDataHash(ISSUED), id: OBJECT_ID },
            status,
          }),
        ],
        nonce: NONCE + 1,
      });

      assertSettled(await settleLostAction(context, LOST_UPDATE), "unknown");
      assertOnlyReads(requests);
    }
  });

  test("another account's settled action at that number proves nothing", async () => {
    const { context, requests } = dual({
      actions: [
        updateLog(
          { account: STRANGER, id: "act-stranger", params: { id: OTHER_OBJECT_ID } },
          { id: OTHER_OBJECT_ID },
        ),
      ],
      nonce: NONCE,
    });

    assertSettled(await settleLostAction(context, LOST_MINT), "unknown");
    assertOnlyReads(requests);
  });

  test("another action of the account settled at its explicit number is not_applied", async () => {
    const cases = [
      // An update of another object took the number the mint was sent with.
      [
        LOST_MINT,
        updateLog(
          { id: "act-other", params: { data_hash: tenantDataHash(FIRST), id: OTHER_OBJECT_ID } },
          { id: OTHER_OBJECT_ID },
        ),
      ],
      // A different update of this object took it.
      [
        LOST_UPDATE,
        updateLog({
          id: "act-other",
          params: { data_hash: tenantDataHash(ISSUED), id: OBJECT_ID },
        }),
      ],
    ] as const;

    for (const [lost, entry] of cases) {
      const { context, requests } = dual({ actions: [entry], nonce: NONCE + 1 });

      assertSettled(await settleLostAction(context, lost), "not_applied");
      assertOnlyReads(requests);
    }
  });

  test("this action, listed at its number, is found", async () => {
    for (const [lost, entry] of [
      [LOST_MINT, mintLog()],
      [LOST_UPDATE, updateLog()],
    ] as const) {
      const { context, requests } = dual({ actions: [entry], nonce: NONCE + 1 });
      const settlement = await settleLostAction(context, lost);

      assertSettled(settlement, "found");
      assert.equal("entry" in settlement ? settlement.entry.id : null, entry.id);
      assertOnlyReads(requests);
    }
  });
});

describe("readBackStage under owner-update-v1: the whole history, and nothing else", () => {
  test("confirms only with the owner-rule template, the object's nonce one per write, and its history exactly those writes", async () => {
    const cases = [
      [ISSUED_OWNER_STAGE, mintLog(), objectAt(ISSUED, NEXT_STATE, 1), [changeRow()], 1],
      [
        FIRST_OWNER_STAGE,
        updateLog(),
        objectAt(FIRST, NEXT_STATE, 2),
        [...MINT_THEN_FIRST].reverse(),
        2,
      ],
    ] as const;

    for (const [stage, log, object, history, nonce] of cases) {
      const { context, requests } = dual({
        history: { state_changes: history },
        log,
        object,
        template: OWNER_RULE_TEMPLATE,
      });
      const facts = factsOf(await readBackStage(context, stage));

      assert.equal(facts.object_nonce, nonce);
      assert.ok(requests.includes(`GET /public/objects/${OBJECT_ID}/state-changes`));
      assertOnlyReads(requests);
    }
  });

  test("never reads an object's history for a legacy agreement", async () => {
    const { context, requests } = dual({
      log: mintLog(),
      object: objectAt(ISSUED, NEXT_STATE),
    });

    factsOf(await readBackStage(context, ISSUED_STAGE));
    assert.ok(!requests.some((request) => request.endsWith("/state-changes")));
  });

  test("a history Dual has not listed in full yet is pending; one it cannot answer for is unreadable", async () => {
    const lagging = dual({
      history: { state_changes: [MINT_THEN_FIRST[0]] },
      log: updateLog(),
      object: objectAt(FIRST, NEXT_STATE, 2),
      template: OWNER_RULE_TEMPLATE,
    });

    assert.match(
      problemsOf(await readBackStage(lagging.context, FIRST_OWNER_STAGE), "pending"),
      /not listed every recorded change/,
    );
    assertOnlyReads(lagging.requests);

    const unreadable = dual({
      log: updateLog(),
      object: objectAt(FIRST, NEXT_STATE, 2),
      template: OWNER_RULE_TEMPLATE,
    });

    assert.equal(
      (await readBackStage(unreadable.context, FIRST_OWNER_STAGE)).state,
      "unreadable",
    );
  });

  test("a permit, a grant, a transfer, a cursor or a nonce moved on is a mismatch", async () => {
    const [mint, first] = MINT_THEN_FIRST;
    const permit = changeRow({
      action_id: "act-permit",
      action_name: "permit",
      id: "sc-3",
      next_nonce: 3,
      next_state_hash: MOVED_STATE,
      prev_nonce: 2,
      prev_state_hash: NEXT_STATE,
    });
    const cases: Array<[unknown, number]> = [
      // After the update, listed while the object still reads at the update.
      [{ state_changes: [permit, first, mint] }, 2],
      [{ state_changes: [{ ...permit, action_name: "grant" }, first, mint] }, 2],
      // In place of the update.
      [{ state_changes: [{ ...first, action_id: "act-permit", action_name: "permit" }, mint] }, 2],
      // The update leaves the object with another account.
      [{ state_changes: [{ ...first, current_owner: STRANGER }, mint] }, 2],
      [{ next: "more", state_changes: [first, mint] }, 2],
      // The history is right, but Dual changed the object once more.
      [{ state_changes: [first, mint] }, 3],
    ];

    for (const [history, nonce] of cases) {
      const { context, requests } = dual({
        history,
        log: updateLog(),
        object: objectAt(FIRST, NEXT_STATE, nonce),
        template: OWNER_RULE_TEMPLATE,
      });

      assert.match(
        problemsOf(await readBackStage(context, FIRST_OWNER_STAGE), "mismatch"),
        /history:|nonce/,
        JSON.stringify(history),
      );
      assertOnlyReads(requests);
    }
  });

  test("the template must be exactly the owner rule, its one object made", async () => {
    const answers = {
      history: { state_changes: [changeRow()] },
      log: mintLog(),
      object: objectAt(ISSUED, NEXT_STATE, 1),
    };

    for (const template of [
      // The legacy template: an explicit private update.
      TEMPLATE,
      {
        ...OWNER_RULE_TEMPLATE,
        actions: [OWNER_RULE_TEMPLATE.actions[0], { alias: "amend", name: "update" }],
      },
      { ...OWNER_RULE_TEMPLATE, factory: { max_supply: 1, minted_count: 2 } },
    ]) {
      const { context } = dual({ ...answers, template });

      assert.match(
        problemsOf(await readBackStage(context, ISSUED_OWNER_STAGE), "mismatch"),
        /template:/,
      );
    }

    // Dual not counting the mint on its template yet: pending right after
    // the mint, a mismatch at any later stage.
    const notCounted = {
      ...OWNER_RULE_TEMPLATE,
      factory: { max_supply: 1, minted_count: 0 },
    };

    problemsOf(
      await readBackStage(
        dual({ ...answers, template: notCounted }).context,
        ISSUED_OWNER_STAGE,
      ),
      "pending",
    );
    problemsOf(
      await readBackStage(
        dual({
          history: { state_changes: MINT_THEN_FIRST },
          log: updateLog(),
          object: objectAt(FIRST, NEXT_STATE, 2),
          template: notCounted,
        }).context,
        FIRST_OWNER_STAGE,
      ),
      "mismatch",
    );
  });
});
