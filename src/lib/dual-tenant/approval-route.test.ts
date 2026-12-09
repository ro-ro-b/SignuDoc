import assert from "node:assert/strict";
import { test } from "node:test";

import {
  approvalRouteIdentity,
  approvalRouteSha256,
  frozenApprovalOf,
  isApprovalRoute,
  keptApprovalRouteJson,
  keptApprovalRouteOf,
  TENANT_ROUTE_APPROVAL_POLICY,
  type TenantApprovalRouteStep,
} from "./agreement.ts";
import { documentBytes, sha256Hex } from "./snapshot.ts";

// The shape of an approval route, as a manifest freezes it and as a template
// or draft keeps it, and its public commitment. Fictional identifiers only.

const TEMPLATE = "a".repeat(64);
const owner = { kind: "owner" } as const;
const member = (n: number) =>
  ({ kind: "member", memberId: `member${n}`, walletId: `wallet${n}` }) as const;
const manifestOf = (approval: unknown) => documentBytes({ approval, salt: "0".repeat(64) });
const frozenStep = (step: TenantApprovalRouteStep) =>
  step.kind === "owner"
    ? { kind: "owner" }
    : {
        approver_member_id: step.memberId,
        approver_wallet_id: step.walletId,
        kind: "member",
      };
const routeManifest = (route: TenantApprovalRouteStep[], extra: object = {}) =>
  manifestOf({
    policy: TENANT_ROUTE_APPROVAL_POLICY,
    route: route.map(frozenStep),
    template_sha256: TEMPLATE,
    ...extra,
  });

test("a frozen route reads back exactly, in order, with the owner at any step", () => {
  for (const route of [
    [owner, member(1)],
    [member(1), owner, member(2)],
    [member(1), member(2), member(3), member(4), owner],
  ] as TenantApprovalRouteStep[][]) {
    assert.deepEqual(frozenApprovalOf(routeManifest(route)), {
      policy: TENANT_ROUTE_APPROVAL_POLICY,
      route,
      templateSha256: TEMPLATE,
    });
  }
});

test("a route this version cannot read exactly is refused, never read as none or as the owner", () => {
  // Each refused manifest names an approval, so none may read as "no approval".
  const refused = [
    // Too short, too long.
    routeManifest([member(1)]),
    routeManifest([owner, member(1), member(2), member(3), member(4), member(5)]),
    // The owner twice, a member twice (by wallet, or by membership).
    routeManifest([owner, owner]),
    routeManifest([member(1), member(1)]),
    routeManifest([member(1), { ...member(2), walletId: "wallet1" }]),
    routeManifest([member(1), { ...member(2), memberId: "member1" }]),
    // A step with anything more (an email) or less, or of another kind.
    manifestOf({
      policy: TENANT_ROUTE_APPROVAL_POLICY,
      route: [{ kind: "owner" }, { ...frozenStep(member(1)), label: "x@example.test" }],
      template_sha256: TEMPLATE,
    }),
    manifestOf({
      policy: TENANT_ROUTE_APPROVAL_POLICY,
      route: [{ kind: "owner" }, { approver_wallet_id: "wallet1", kind: "member" }],
      template_sha256: TEMPLATE,
    }),
    manifestOf({
      policy: TENANT_ROUTE_APPROVAL_POLICY,
      route: [{ kind: "owner" }, { kind: "admin" }],
      template_sha256: TEMPLATE,
    }),
    // A route beside a single approver, a route-v1 without one, and a
    // route named by another policy.
    routeManifest([owner, member(1)], { approver_wallet_id: "wallet9" }),
    manifestOf({ policy: TENANT_ROUTE_APPROVAL_POLICY, template_sha256: TEMPLATE }),
    manifestOf({
      policy: "owner-v1",
      route: [frozenStep(owner), frozenStep(member(1))],
      template_sha256: TEMPLATE,
    }),
    // A malformed id.
    routeManifest([owner, { kind: "member", memberId: "member 1", walletId: "wallet1" }]),
  ];

  for (const manifest of refused) {
    assert.throws(
      () => frozenApprovalOf(manifest),
      /not one this version of the app can read/,
    );
  }
});

test("owner and named approvals read exactly as before", () => {
  assert.deepEqual(
    frozenApprovalOf(manifestOf({ policy: "owner-v1", template_sha256: TEMPLATE })),
    { policy: "owner-v1", templateSha256: TEMPLATE },
  );
  assert.deepEqual(
    frozenApprovalOf(
      manifestOf({
        approver_member_id: "member1",
        approver_wallet_id: "wallet1",
        policy: "member-v1",
        template_sha256: TEMPLATE,
      }),
    ),
    {
      approverMemberId: "member1",
      approverWalletId: "wallet1",
      policy: "member-v1",
      templateSha256: TEMPLATE,
    },
  );
  assert.equal(frozenApprovalOf(documentBytes({ salt: "0".repeat(64) })), null);
});

test("a kept route round-trips its labels and identities, and refuses what the database would", () => {
  const kept = [
    { kind: "member", label: "first@example.test", memberId: "member1", walletId: "wallet1" },
    { kind: "owner" },
    { kind: "member", label: "second@example.test", memberId: "member2", walletId: "wallet2" },
  ] as const;
  const json = keptApprovalRouteJson([...kept]);

  assert.deepEqual(json[0], {
    kind: "member",
    label: "first@example.test",
    member_id: "member1",
    wallet_id: "wallet1",
  });
  assert.deepEqual(keptApprovalRouteOf(json), kept);
  assert.deepEqual(approvalRouteIdentity([...kept]), [member(1), owner, member(2)]);
  assert.equal(keptApprovalRouteOf([json[0], { ...json[0] }]), null);
  assert.equal(keptApprovalRouteOf([json[1], { ...json[0], label: "ab" }]), null);
  assert.equal(keptApprovalRouteOf([json[1], { ...json[0], extra: true }]), null);
  assert.equal(keptApprovalRouteOf("not a route"), null);
  assert.equal(isApprovalRoute([owner, member(1)]), true);
  assert.equal(isApprovalRoute([owner]), false);
});

test("the route's commitment covers every step in order, salted per agreement, naming no id in the clear", () => {
  const route: TenantApprovalRouteStep[] = [member(1), owner, member(2)];
  const digest = approvalRouteSha256("SDT-ABCDEFGHJKMN", route);

  assert.equal(
    digest,
    sha256Hex(
      Buffer.from("SDT-ABCDEFGHJKMN:route-v1:member:wallet1:member1|owner|member:wallet2:member2"),
    ),
  );
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(digest, approvalRouteSha256("SDT-ABCDEFGHJKMP", route));
  assert.notEqual(digest, approvalRouteSha256("SDT-ABCDEFGHJKMN", [owner, member(1), member(2)]));
  assert.notEqual(digest, approvalRouteSha256("SDT-ABCDEFGHJKMN", [member(1), owner]));
});
