import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";

function mainnetStorage(env) {
  const blobStore = env.BLOB_STORE_ID?.trim().replace(/^store_/, "");
  const blobToken = env.BLOB_READ_WRITE_TOKEN?.trim();
  const driver =
    env.STORAGE_DRIVER?.trim().toLowerCase() ||
    (blobStore || blobToken || env.VERCEL === "1" ? "blob" : "local");
  if (driver === "blob") {
    // Use the same store-id component that the Blob SDK reads from a token.
    const tokenStore = blobToken?.split("_")[3];
    if (
      (!blobStore && !tokenStore) ||
      (blobToken && !tokenStore) ||
      (blobStore && tokenStore && blobStore !== tokenStore)
    ) {
      throw new Error(
        "Configure one dedicated private Blob store for the Mainnet installation.",
      );
    }
    return { kind: "blob", target: blobStore ?? tokenStore };
  }
  const directory = env.STORAGE_LOCAL_DIR?.trim();
  if (
    driver !== "local" ||
    env.VERCEL === "1" ||
    !directory ||
    !path.isAbsolute(directory)
  ) {
    throw new Error(
      "Set STORAGE_LOCAL_DIR to a dedicated absolute path for Mainnet file storage.",
    );
  }
  return { kind: "local", target: path.resolve(directory) };
}

async function requireEmptyStorage(store, env) {
  if (store.kind === "blob") {
    const { list } = await import("@vercel/blob");
    const result = await list({
      limit: 1,
      storeId: store.target,
      token: env.BLOB_READ_WRITE_TOKEN?.trim() || undefined,
    });
    if (result.blobs.length)
      throw new Error(
        "Mainnet requires an empty, dedicated private Blob store.",
      );
    return;
  }
  let files;
  try {
    files = await readdir(store.target);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (files.length)
    throw new Error("Mainnet requires an empty, dedicated storage directory.");
}

/**
 * Existing SignuDoc databases belong to Sandbox. Only a fresh database
 * can be claimed for Mainnet, while the migrator holds its advisory lock.
 * Every pool connection checks the same marker before it serves requests.
 */
export async function checkDatabaseNetwork(
  client,
  { env = process.env, installing = false } = {},
) {
  const network = env.DUAL_WORKSPACE_NETWORK?.trim().toLowerCase() || "sandbox";
  if (network !== "sandbox" && network !== "mainnet") {
    throw new Error("DUAL_WORKSPACE_NETWORK must be sandbox or mainnet.");
  }
  const result = await client.query(
    "select to_regclass('public.signudoc_network_binding') is not null as marked",
  );
  const storage = network === "mainnet" ? mainnetStorage(env) : null;
  const storageFingerprint = storage
    ? createHash("sha256")
        .update(`${storage.kind}:${storage.target}`)
        .digest("hex")
    : null;
  if (result.rows[0]?.marked) {
    const stored = await client.query(
      "select network, storage_fingerprint from public.signudoc_network_binding where singleton",
    );
    if (stored.rows.length !== 1 || stored.rows[0].network !== network) {
      throw new Error(
        "This database is bound to a different SignuDoc network.",
      );
    }
    if (stored.rows[0].storage_fingerprint !== storageFingerprint) {
      throw new Error(
        "The Mainnet database and private file store are not the pair this installation was initialized with.",
      );
    }
    return;
  }
  if (network === "sandbox") return;
  if (!installing)
    throw new Error(
      "Initialize an empty Mainnet database before starting this installation.",
    );

  const tables = await client.query(`
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r','p','v','m','f','S') limit 1
  `);
  if (tables.rows.length) {
    throw new Error(
      "Mainnet requires a fresh database. This database already contains tables.",
    );
  }
  await requireEmptyStorage(storage, env);
  // One transaction leaves either the complete marker or no marker.
  await client.query("begin");
  try {
    await client.query(`
      create table public.signudoc_network_binding (
        singleton boolean primary key check (singleton),
        network text not null check (network = 'mainnet'),
        storage_fingerprint text not null
      )
    `);
    await client.query(
      "insert into public.signudoc_network_binding (singleton, network, storage_fingerprint) values (true, 'mainnet', $1)",
      [storageFingerprint],
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
}
