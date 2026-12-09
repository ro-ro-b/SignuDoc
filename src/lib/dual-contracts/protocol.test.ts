import assert from "node:assert/strict";
import { test } from "node:test";

import { TenantError } from "../dual-tenant/protocol.ts";
import { formatDueOn, localCalendarDate } from "./due.ts";
import {
  blankItemSnapshot,
  calendarDateOf,
  containsPattern,
  dueStateOf,
  itemSnapshot,
  itemTemplateName,
  parseDueOn,
  parseItemKind,
  parseItemTitle,
  registerSearchOf,
  termsDigest,
  type ItemBinding,
} from "./protocol.ts";

// The register's own rules, without a database or Dual.

const binding: ItemBinding = {
  agreementCompletionActionId: "act-fictional-completed",
  agreementFinalSha256: "a".repeat(64),
  agreementObjectId: "0".repeat(23) + "1",
  businessRef: "SDT-ABCDEFGHJK23",
  itemId: "f".repeat(32),
  kind: "renewal",
  organizationId: "1".repeat(24),
  ownerAddress: `0x${"A".repeat(40)}`,
};

const invalid = (error: unknown) =>
  error instanceof TenantError && error.code === "invalid_request";

test("titles, kinds and due dates are taken only as the server allows", () => {
  assert.equal(parseItemTitle("  Annual renewal  "), "Annual renewal");
  assert.throws(() => parseItemTitle("   "), invalid);
  assert.throws(() => parseItemTitle("x".repeat(161)), invalid);
  assert.equal(parseItemTitle("é".repeat(160)).length, 160);
  assert.throws(() => parseItemTitle("line\nbreak"), invalid);
  assert.throws(() => parseItemTitle(42), invalid);
  assert.equal(parseItemKind("obligation"), "obligation");
  assert.throws(() => parseItemKind("payment"), invalid);
  assert.equal(parseDueOn("2028-02-29"), "2028-02-29");
  assert.throws(() => parseDueOn("2027-02-29"), invalid);
  assert.throws(() => parseDueOn("2027-13-01"), invalid);
  assert.throws(() => parseDueOn("1999-12-31"), invalid);
  assert.throws(() => parseDueOn("2101-01-01"), invalid);
  assert.throws(() => parseDueOn("27-01-01"), invalid);
});

test("an item's record on Dual binds it without its title or date, and each revision's digest differs", () => {
  const terms = { dueOn: "2027-06-30", itemId: binding.itemId, salt: "5".repeat(64), title: "Renew the fictional lease" };
  const first = termsDigest({ ...terms, revision: 1 });
  const snapshot = itemSnapshot(binding, {
    previousActionId: null,
    previousStateHash: null,
    revision: 1,
    status: "open",
    termsSha256: first,
    transition: "opened",
  });
  const text = JSON.stringify(snapshot);

  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(termsDigest({ ...terms, revision: 2 }), first);
  assert.notEqual(termsDigest({ ...terms, revision: 1, salt: "6".repeat(64) }), first);
  assert.notEqual(termsDigest({ ...terms, dueOn: "2027-07-01", revision: 1 }), first);
  assert.equal(termsDigest({ ...terms, revision: 1 }), first);
  assert.ok(!text.includes("Renew") && !text.includes("2027-06-30"));
  assert.deepEqual(Object.keys(snapshot).sort(), Object.keys(blankItemSnapshot(binding)).sort());
  assert.equal(snapshot.owner_address, binding.ownerAddress.toLowerCase());
  assert.equal(snapshot.previous_action_id, "");
  assert.match(itemTemplateName(binding), /^sd-contract-item-[0-9a-f]{32}$/);
  assert.notEqual(
    itemTemplateName({ ...binding, itemId: "e".repeat(32) }),
    itemTemplateName(binding),
  );
});

test("due states follow the viewer's calendar date", () => {
  const open = (dueOn: string) => dueStateOf({ dueOn, status: "open" }, "2027-03-10");

  assert.equal(open("2027-03-09"), "overdue");
  assert.equal(open("2027-03-10"), "due_soon");
  assert.equal(open("2027-04-09"), "due_soon");
  assert.equal(open("2027-04-10"), "upcoming");
  assert.equal(dueStateOf({ dueOn: "2020-01-01", status: "closed" }, "2027-03-10"), "closed");
  assert.equal(calendarDateOf(Date.UTC(2027, 2, 10, 23, 30), 60), "2027-03-11");
  assert.match(localCalendarDate(new Date(2027, 2, 10)), /^2027-03-10$/);
  assert.equal(formatDueOn("2027-03-10"), "Mar 10, 2027");
  assert.equal(formatDueOn(null), "No date");
});

test("a register search is an exact reference or literal title words", () => {
  assert.deepEqual(registerSearchOf("  sdt-abcdefghjk23 "), {
    reference: "SDT-ABCDEFGHJK23",
    title: "sdt-abcdefghjk23",
  });
  assert.deepEqual(registerSearchOf("Supply"), { reference: null, title: "Supply" });
  assert.deepEqual(registerSearchOf(""), { reference: null, title: null });
  assert.deepEqual(registerSearchOf(["x"]), { reference: null, title: null });
  assert.equal(registerSearchOf("y".repeat(400)).title!.length, 160);
  assert.equal(containsPattern("50%_off\\"), "%50\\%\\_off\\\\%");
});
