import pg from "pg";

import { runMigrations } from "../../db/migrate.mjs";

const connectionString = process.env.DATABASE_URL;
const { applied, total } = await runMigrations({ connectionString });
console.log(`[install] Applied ${applied.length} of ${total} migrations.`);

const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 5000,
});
await client.connect();
try {
  const {
    rows: [state],
  } = await client.query(
    "select exists (select 1 from public.\"user\" where role = 'admin') as has_admin",
  );
  if (!state.has_admin) {
    console.log(
      `[install] Set up your local Agreements administrator at ${process.env.APP_URL}/setup`,
    );
    console.log(`[install] Setup token: ${process.env.SETUP_TOKEN}`);
  }
} finally {
  await client.end();
}
