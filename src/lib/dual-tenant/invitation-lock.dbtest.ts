import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { getDb, sessionPoolFor, type DbExecutor } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import { withInvitationControlLock } from "./delegation.ts";

async function backend(db: DbExecutor) {
  const result = await db.query<{ pid: number; route: string }>(
    "select pg_backend_pid() as pid, current_setting('application_name') as route",
  );
  return result.rows[0];
}

test("the application uses its direct session for the full invitation operation", async (t) => {
  const fixture = await openTestDatabase();
  t.after(() => fixture.end());
  assert.ok(fixture.options.connectionString);
  const url = new URL(fixture.options.connectionString);
  const saved = [process.env.DATABASE_URL, process.env.DATABASE_URL_UNPOOLED];
  t.after(() => {
    for (const [i, key] of [
      "DATABASE_URL",
      "DATABASE_URL_UNPOOLED",
    ].entries()) {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    }
  });
  url.searchParams.set("application_name", "invitation-runtime-test");
  process.env.DATABASE_URL = url.toString();
  url.searchParams.set("application_name", "invitation-direct-test");
  process.env.DATABASE_URL_UNPOOLED = url.toString();

  const runtime = getDb();
  const direct = sessionPoolFor(runtime);
  t.after(async () => {
    if (direct !== runtime) await direct.end();
    await runtime.end();
  });
  assert.equal((await backend(runtime)).route, "invitation-runtime-test");
  assert.equal(sessionPoolFor(runtime), direct);
  assert.equal(sessionPoolFor(fixture), fixture);

  const envelope = randomUUID();
  await withInvitationControlLock(
    { database: runtime },
    envelope,
    async (db) => {
      const before = await backend(db);
      assert.equal(before.route, "invitation-direct-test");
      await db.query("begin");
      await db.query("commit");
      assert.deepEqual(await backend(db), before);
      await assert.rejects(
        withInvitationControlLock({ database: fixture }, envelope, async () => {
          assert.fail("a concurrent invitation change acquired the same lock");
        }),
        /Another invitation change is in progress/,
      );
    },
  );
  await withInvitationControlLock({ database: fixture }, envelope, backend);
});

test("a failed unlock discards the physical connection and preserves the completed result", async (t) => {
  const database = await openTestDatabase();
  t.after(() => database.end());
  const envelope = randomUUID();
  const log = t.mock.method(console, "error", () => {});
  const { pid } = await withInvitationControlLock(
    { database },
    envelope,
    async (db) => {
      const current = await backend(db);
      await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
        "signudoc:reminder:" + envelope,
      ]);
      return current;
    },
  );
  assert.equal(log.mock.callCount(), 1);
  assert.notEqual((await backend(database)).pid, pid);
});
