import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { checkDatabaseNetwork } from "./workspace-network.mjs";

function catalog(hasTables) {
  let binding = null;
  return {
    async query(sql, args) {
      if (sql.includes("to_regclass"))
        return { rows: [{ marked: Boolean(binding) }] };
      if (sql.startsWith("select network")) return { rows: [binding] };
      if (sql.includes("from pg_class")) return { rows: hasTables ? [{}] : [] };
      if (sql.startsWith("insert into public.signudoc_network_binding")) {
        binding = { network: "mainnet", storage_fingerprint: args[0] };
      }
      return { rows: [] };
    },
  };
}

test("Mainnet can initialize only an empty dedicated database and storage, then reads both pins", async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), "signudoc-mainnet-store-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = {
    DUAL_WORKSPACE_NETWORK: "mainnet",
    STORAGE_DRIVER: "local",
    STORAGE_LOCAL_DIR: directory,
  };
  const existing = catalog(true);
  await checkDatabaseNetwork(existing, { env: {} });
  await assert.rejects(
    checkDatabaseNetwork(existing, { env, installing: true }),
    /already contains tables/,
  );
  const fresh = catalog(false);
  await assert.rejects(
    checkDatabaseNetwork(fresh, { env }),
    /Initialize an empty Mainnet database/,
  );
  await checkDatabaseNetwork(fresh, { env, installing: true });
  await writeFile(path.join(directory, "sealed.pdf"), "test fixture");
  await checkDatabaseNetwork(fresh, { env });
  await checkDatabaseNetwork(fresh, { env, installing: true });
  await assert.rejects(
    checkDatabaseNetwork(fresh, { env: {} }),
    /different SignuDoc network/,
  );
  await assert.rejects(
    checkDatabaseNetwork(fresh, {
      env: { ...env, STORAGE_LOCAL_DIR: directory + "-other" },
    }),
    /not the pair/,
  );
  await assert.rejects(
    checkDatabaseNetwork(catalog(false), { env, installing: true }),
    /empty, dedicated storage/,
  );
});
