import assert from "node:assert/strict";
import { test } from "node:test";

import {
  hashCode,
  invitationCodeHash,
  newInvitationCode,
  normalizeInvitationCode,
} from "./codes.ts";
import {
  managedProviderOrganizations,
  managedProvidersConfigured,
  providerConsoleAllowed,
} from "./feature.ts";
import {
  approveInputSchema,
  DEFAULT_PROVIDER_SCOPES,
  handoffDisplay,
  handoffTitle,
  isScopeSubset,
  narrowerCollaborators,
  packageInputSchema,
  prepareInputSchema,
  scopeListSchema,
} from "./protocol.ts";

// Managed providers' plain rules: connection codes, the operator's list of
// providers, scope narrowing, package validation and what a handoff shows.
// Every organization id and name here is fictional.

const PROVIDER_ORG = "a1b2c3d4e5f60718293a4b5c";
const OTHER_ORG = "0f1e2d3c4b5a69788796a5b4";

test("a connection code carries 100 random bits, prints in groups, and only its hash is kept", () => {
  const first = newInvitationCode();
  const second = newInvitationCode();

  assert.match(first.code, /^[A-HJ-NP-Z2-9]{5}(?:-[A-HJ-NP-Z2-9]{5}){3}$/);
  assert.notEqual(first.code, second.code);
  assert.match(first.hash, /^[0-9a-f]{64}$/);
  assert.equal(first.hint, first.code.replace(/-/g, "").slice(-4));
  assert.equal(first.hash.includes(first.code.replace(/-/g, "")), false);

  // What a person types: any case, spaces or dashes.
  const typed = ` ${first.code.toLowerCase().replace(/-/g, " ")} `;

  assert.equal(invitationCodeHash(typed), first.hash);
  assert.equal(
    invitationCodeHash(first.code),
    hashCode(normalizeInvitationCode(first.code)!),
  );
});

test("anything that cannot be a code is refused before any lookup", () => {
  for (const value of [
    undefined,
    null,
    42,
    "",
    "SHORT",
    "ABCDE-FGHJK-LMNPQ-RSTU", // 19 letters
    "ABCDE-FGHJK-LMNPQ-RSTUVW", // 21 letters
    "ABCDE-FGHJK-LMNPQ-RSTU0", // 0 is not in the alphabet
    "ABCDE-FGHJK-LMNPQ-RSTUI", // nor is I
    "A".repeat(65),
  ]) {
    assert.equal(normalizeInvitationCode(value), null, String(value));
    assert.equal(invitationCodeHash(value), null);
  }
});

test("only organizations the operator lists by id can run a provider console", () => {
  const env = {
    SIGNUDOC_MANAGED_PROVIDERS: ` ${PROVIDER_ORG.toUpperCase()}, not-an-id,,${OTHER_ORG} `,
  };

  assert.deepEqual(
    [...managedProviderOrganizations(env)].sort(),
    [OTHER_ORG, PROVIDER_ORG].sort(),
  );
  assert.equal(providerConsoleAllowed(PROVIDER_ORG, env), true);
  assert.equal(providerConsoleAllowed("ffffffffffffffffffffffff", env), false);
  assert.equal(providerConsoleAllowed(null, env), false);
  assert.equal(managedProvidersConfigured(env), true);

  // Unset or empty: nobody is a provider.
  assert.equal(managedProvidersConfigured({}), false);
  assert.equal(providerConsoleAllowed(PROVIDER_ORG, {}), false);
  assert.equal(
    providerConsoleAllowed(PROVIDER_ORG, { SIGNUDOC_MANAGED_PROVIDERS: "" }),
    false,
  );
});

test("scopes are a known set in a fixed order, and a client can only narrow them", () => {
  assert.deepEqual(
    scopeListSchema.parse([
      "operations:metadata",
      "templates:read",
      "templates:read",
    ]),
    ["templates:read", "operations:metadata"],
  );
  assert.equal(scopeListSchema.safeParse(["agreements:send"]).success, false);
  assert.equal(scopeListSchema.safeParse("templates:read").success, false);

  assert.equal(
    isScopeSubset(["templates:read"], ["templates:read", "handoffs:prepare"]),
    true,
  );
  assert.equal(isScopeSubset([], ["templates:read"]), true);
  assert.equal(isScopeSubset(["handoffs:prepare"], ["templates:read"]), false);

  assert.equal(narrowerCollaborators("team", "team"), "team");
  assert.equal(narrowerCollaborators("team", "owner"), "owner");
  assert.equal(narrowerCollaborators("owner", "team"), "owner");
});

test("billing requires a separate choice from operations status", () => {
  assert.deepEqual(DEFAULT_PROVIDER_SCOPES, [
    "templates:read",
    "handoffs:prepare",
    "operations:metadata",
  ]);
  assert.deepEqual(
    scopeListSchema.parse([
      "billing:usage",
      "handoffs:prepare",
      "operations:metadata",
      "templates:read",
    ]),
    [...DEFAULT_PROVIDER_SCOPES, "billing:usage"],
  );
  assert.equal(
    isScopeSubset(["billing:usage"], ["operations:metadata"]),
    false,
  );
  assert.equal(
    isScopeSubset(["operations:metadata"], ["billing:usage"]),
    false,
  );
  assert.equal(
    isScopeSubset(
      ["operations:metadata"],
      ["operations:metadata", "billing:usage"],
    ),
    true,
  );
});

test("approving needs an explicit confirmation", () => {
  const base = {
    action: "approve",
    code: "ABCDE-FGHJK-LMNPQ-RSTUV",
    collaborators: "owner",
    scopes: [],
  };

  assert.equal(approveInputSchema.safeParse(base).success, false);
  assert.equal(
    approveInputSchema.safeParse({ ...base, confirm: "yes" }).success,
    false,
  );
  assert.equal(
    approveInputSchema.safeParse({ ...base, confirm: true }).success,
    true,
  );
  assert.equal(
    approveInputSchema.safeParse({ ...base, confirm: true, extra: 1 }).success,
    false,
  );
});

test("a package's configuration is checked as a whole", () => {
  const valid = {
    accent: "#2F6FEB",
    approval: "required",
    brandLabel: "Prepared by Harbour Ops",
    description: "",
    kind: "quote_variation",
    name: "Quote variation",
    reminder: {
      expireAfterDays: 10,
      followUpAfterDays: 3,
      signingPeriodDays: 14,
    },
    signingRoles: [{ label: "Customer" }],
    titlePrefix: "Quote variation",
  };
  const parsed = packageInputSchema.parse(valid);

  assert.equal(parsed.accent, "#2f6feb");
  assert.equal(parsed.description, null);

  const refuse = (change: Record<string, unknown>) =>
    assert.equal(
      packageInputSchema.safeParse({ ...valid, ...change }).success,
      false,
      JSON.stringify(change),
    );

  refuse({
    reminder: {
      expireAfterDays: 3,
      followUpAfterDays: 3,
      signingPeriodDays: 14,
    },
  });
  refuse({
    reminder: {
      expireAfterDays: 31,
      followUpAfterDays: 3,
      signingPeriodDays: 14,
    },
  });
  refuse({
    reminder: {
      expireAfterDays: 10,
      followUpAfterDays: 3,
      signingPeriodDays: 5,
    },
  });
  refuse({ signingRoles: [] });
  refuse({
    signingRoles: Array.from({ length: 11 }, (_, index) => ({
      label: `Role ${String(index)}`,
    })),
  });
  refuse({ signingRoles: [{ label: "Line\nbreak" }] });
  refuse({ approval: "sometimes" });
  refuse({ kind: "invoice" });
  refuse({ accent: "red" });
  refuse({ name: "x" });
  refuse({ fee: "A$10" });
});

test("a handoff's reference is plain, and its title is the package prefix and the reference", () => {
  const relationshipId = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

  assert.equal(
    prepareInputSchema.safeParse({ reference: "QT-1042", relationshipId })
      .success,
    true,
  );
  assert.equal(
    prepareInputSchema.safeParse({ reference: "<script>", relationshipId })
      .success,
    false,
  );
  assert.equal(
    prepareInputSchema.safeParse({ reference: "QT-1042", relationshipId: "1" })
      .success,
    false,
  );
  assert.equal(
    handoffTitle("Quote variation", "QT-1042"),
    "Quote variation · QT-1042",
  );
  assert.equal(handoffTitle("Quote variation", null), "Quote variation");
});

test("a handoff shows follow-up and expiry from its own times, and a started one its draft's status", () => {
  const ready = {
    envelopeStatus: null,
    expiresAt: 1_000,
    followUpAt: 500,
    state: "ready" as const,
  };

  assert.equal(handoffDisplay(ready, 499), "waiting");
  assert.equal(handoffDisplay(ready, 500), "follow_up");
  assert.equal(handoffDisplay(ready, 1_000), "expired");

  for (const status of [
    "draft",
    "sent",
    "completed",
    "declined",
    "voided",
  ] as const) {
    assert.equal(
      handoffDisplay({ ...ready, envelopeStatus: status, state: "started" }, 0),
      status,
    );
  }

  assert.equal(handoffDisplay({ ...ready, state: "started" }, 0), "removed");
  assert.equal(
    handoffDisplay({ ...ready, state: "dismissed" }, 0),
    "dismissed",
  );
  assert.equal(
    handoffDisplay({ ...ready, state: "cancelled" }, 0),
    "cancelled",
  );
});
