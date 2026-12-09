import assert from "node:assert/strict";
import test from "node:test";

import { invitationLinkKey, parseInvitationLink } from "./members.ts";

const organizationId = "101010101010101010101010";
const memberId = "202020202020202020202020";
const token = "opaque_urlsafe_invite_value";
const link =
  `https://console.dual.network/invite?org_id=${organizationId}` +
  `&member_id=${memberId}&token=${token}&org_name=Northside+Design&onboarding=true`;

test("recognises the Console URL from the invitation email and the matching API URL", () => {
  const expected = { memberId, organizationId, token };
  assert.deepEqual(parseInvitationLink(link), expected);
  assert.deepEqual(
    parseInvitationLink(
      `https://api.dual.network/organizations/${organizationId}/invite?member_id=${memberId}&token=${token}`,
    ),
    expected,
  );
  assert.equal(parseInvitationLink(`${link}&org_id=${organizationId}`), null);
  assert.equal(parseInvitationLink(`${link}&token=${token}`), null);
  assert.equal(parseInvitationLink(`${link}&redirect=https%3A%2F%2Fexample.test`), null);
  assert.equal(parseInvitationLink(link.replace("console.dual.network", "console.dual.network.example.test")), null);
  assert.equal(parseInvitationLink(link.replace("/invite?", "/different?")), null);
});

test("a refused token does not reserve a different invitation for the same member", () => {
  const original = parseInvitationLink(link);
  const replacement = parseInvitationLink(link.replace(token, "different_opaque_invite_token"));
  assert.ok(original);
  assert.ok(replacement);
  assert.notEqual(invitationLinkKey(original), invitationLinkKey(replacement));
  assert.match(invitationLinkKey(original), /^[a-f0-9]{64}$/);
});
