import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { openTestDatabase } from "../db/test-database.ts";
import { listWorkCases, readWorkCase, saveWorkCase } from "./store.ts";

test("owner-authored work retains evidence and verdict for each revision, isolates tenants, and reconciles retries", async (t) => {
  const db = await openTestDatabase();
  const owners = Array.from({ length: 2 }, () => ({
    id: randomUUID(),
    walletId: randomBytes(12).toString("hex"),
    organizationId: randomBytes(12).toString("hex"),
  }));
  t.after(async () => {
    await db.query("delete from dual_workspaces where id = any($1::text[])", [
      owners.map((o) => o.id),
    ]);
    await db.end();
  });
  for (const o of owners) {
    await db.query(
      `insert into dual_workspaces
      (id,wallet_id,wallet_address,organization_id,organization_name,fqdn,status,created_at,updated_at)
      values ($1,$2,$3,$4,'Fictional test',$5,'active',1,1)`,
      [
        o.id,
        o.walletId,
        "0x" + randomBytes(20).toString("hex"),
        o.organizationId,
        o.id + ".test",
      ],
    );
  }
  const [owner, other] = owners;
  const caseId = randomUUID();
  const plan = {
    name: "Museum loan",
    question: "Is the exhibition ready for installation?",
    checks: [
      {
        id: "insured",
        label: "Insurance confirmed",
        kind: "equals",
        expected: "yes",
      },
    ],
  };
  const first = {
    caseId,
    plan,
    facts: [],
    expectedVersion: 0,
    requestId: randomUUID(),
  };
  const created = await saveWorkCase(db, owner, first);
  assert.equal(created.version, 1);
  assert.equal(created.result.status, "missing");
  const next = {
    ...first,
    expectedVersion: 1,
    requestId: randomUUID(),
    facts: [
      {
        checkId: "insured",
        value: "yes",
        source: "Museum registrar, fictional loan file p. 2",
      },
    ],
  };
  const competing = await Promise.allSettled(
    [next, { ...next, requestId: randomUUID() }].map((s) =>
      saveWorkCase(db, owner, s),
    ),
  );
  assert.equal(competing.filter((x) => x.status === "fulfilled").length, 1);
  const loser = competing.find((x) => x.status === "rejected");
  assert.equal(loser?.reason.code, "conflict");
  const current = await readWorkCase(db, owner, caseId);
  assert.equal(current.version, 2);
  assert.equal(current.result.status, "pass");
  assert.deepEqual(
    current.versions.map((v) => v.version),
    [2, 1],
  );
  const replay = await saveWorkCase(db, owner, first);
  assert.equal(replay.version, 1);
  assert.equal(replay.result.status, "missing");
  await assert.rejects(
    saveWorkCase(db, owner, { ...first, facts: next.facts }),
    { code: "conflict" },
  );
  assert.equal((await listWorkCases(db, owner))[0]?.name, plan.name);
  assert.deepEqual(await listWorkCases(db, other), []);
  await assert.rejects(readWorkCase(db, other, caseId), { code: "not_found" });
  await assert.rejects(saveWorkCase(db, other, next), { code: "not_found" });
  await assert.rejects(
    saveWorkCase(db, { ...owner, walletId: other.walletId }, next),
    { code: "not_found" },
  );
  const otherRecord = await saveWorkCase(db, other, first);
  assert.equal(otherRecord.version, 1);
  assert.equal((await readWorkCase(db, owner, caseId)).version, 2);
});
