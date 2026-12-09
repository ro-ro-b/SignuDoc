import { randomBytes } from "node:crypto";
import { chown, link, readFile, unlink, writeFile } from "node:fs/promises";

const appDirectory = "/run/signudoc/keys";
const databasePath = "/run/signudoc/database/password";

async function makeKey(path, owner, value = randomBytes(32).toString("hex")) {
  const temporary = path + "." + randomBytes(8).toString("hex");
  await writeFile(temporary, value + "\n", { mode: 0o400, flag: "wx" });
  try {
    await chown(temporary, owner, owner);
    try {
      // Publish atomically and preserve the winner if two initializers overlap.
      await link(temporary, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  } finally {
    await unlink(temporary);
  }

  const stored = (await readFile(path, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(stored)) {
    throw new Error(`Invalid persisted key at ${path}.`);
  }
  return stored;
}

// Use one authoritative password for both sides, including after a retry.
const password = await makeKey(databasePath, 999); // postgres:17-bookworm
const appPassword = await makeKey(
  appDirectory + "/db-password",
  1000,
  password,
);
if (appPassword !== password) {
  throw new Error("The database and app key volumes are out of sync.");
}
for (const name of ["auth-secret", "workspace-secret", "setup-token"]) {
  await makeKey(`${appDirectory}/${name}`, 1000); // node:24-bookworm-slim
}

await makeKey("/run/signudoc/agreement-worker/secret", 1000);
