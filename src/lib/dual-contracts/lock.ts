import { queryOne, type DbExecutor } from "../db/connection.ts";

/** Takes the same transaction-scoped lock for an item operation and retention. */
export async function lockContractRegister(
  transaction: DbExecutor,
  envelopeId: string,
): Promise<boolean> {
  const result = await queryOne<{ locked: boolean }>(
    transaction,
    "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked",
    [`contract-register:${envelopeId}`],
  );
  return result?.locked === true;
}
