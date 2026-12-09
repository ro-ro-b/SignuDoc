import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import {
  digest,
  pending,
  provePolicy,
  publishPolicy,
  readEvent,
  type Scope,
} from "./native.ts";
import {
  destinationDigest,
  hash,
  parseDestinations,
  subscriptionKey,
  type Destination,
} from "./transport.ts";

export type Subscription = {
  id: string;
  workspace_id: string;
  organization_id: string;
  owner_address: string;
  destination_id: string;
  destination_hash: string;
  public_key: string;
  created_at: number;
  active_at: number | null;
  revocation_requested: boolean;
  revoked: boolean;
};
export const registry = () =>
  parseDestinations(process.env.SIGNUDOC_WEBHOOK_DESTINATIONS);
const unavailable = (message: string) =>
  new TenantError("not_ready", message, 409);
export function exactDestination(s: Subscription, registered: Destination[]) {
  const d = registered.find((d) => d.id === s.destination_id);
  if (!d || destinationDigest(d) !== s.destination_hash)
    throw unavailable(
      "The approved destination no longer matches this subscription.",
    );
  return d;
}
const expected = (s: Subscription): Scope => ({
  schema: "signudoc-verified-events-v1",
  scope: "agreement.completed.v1",
  subscription_id: s.id,
  organization_id: s.organization_id,
  workspace_sha256: digest(s.workspace_id),
  destination_sha256: s.destination_hash,
  signing_key_sha256: hash(s.public_key),
  authorized_after_ms: s.created_at,
});
export const subscriptionOf = (db: DbExecutor, workspace: string, id: string) =>
  queryOne<Subscription>(
    db,
    "select * from dual_completion_subscriptions where id=$1 and workspace_id=$2",
    [id, workspace],
  );
export async function withPolicyLock<T>(
  c: TenantContext,
  id: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const client = await c.database.connect(),
    key = "signudoc:verified-events:" + id;
  let locked = false,
    discard = false;
  try {
    locked =
      (
        await queryOne<{ ok: boolean }>(
          client,
          "select pg_try_advisory_lock(hashtextextended($1,42)) as ok",
          [key],
        )
      )?.ok === true;
    if (!locked)
      throw unavailable(
        "A policy or delivery operation is still running. Refresh and try again.",
      );
    return await run(client);
  } finally {
    try {
      if (locked)
        await client.query(
          "select pg_advisory_unlock(hashtextextended($1,42))",
          [key],
        );
    } catch {
      discard = true;
    }
    client.release(discard);
  }
}
async function original(db: DbExecutor, s: Subscription) {
  const row = await readEvent(db, s.id, "authorize");
  if (
    !row?.receipt ||
    row.actor !== s.owner_address ||
    digest(row.snapshot) !==
      digest({
        ...expected(s),
        event: "authorize",
        policy_object_id: "",
        policy_action_id: "",
      })
  )
    throw pending();
  return { event: row, receipt: row.receipt };
}
export async function proveActivePolicy(
  c: TenantContext,
  db: DbExecutor,
  s: Subscription,
) {
  if (
    s.revocation_requested ||
    s.revoked ||
    s.active_at === null ||
    s.active_at < s.created_at
  )
    throw unavailable("This webhook subscription is inactive.");
  const first = await original(db, s);
  await provePolicy(c, first.event, first.receipt);
  return first.receipt;
}
export async function manageSubscription(
  c: TenantContext,
  p: SenderPresence,
  input: { action: "authorize" | "revoke"; id: string; destination?: string },
  registered: Destination[],
) {
  const authorize = async () => {
    const owner = await proveSender(c, p);
    if (
      owner.organizationId !== p.workspace.organizationId ||
      owner.address !== p.workspace.walletAddress?.toLowerCase()
    )
      throw new TenantError(
        "forbidden",
        "Only the workspace owner can change this subscription.",
        403,
      );
    return owner;
  };
  const owner = await authorize();
  return withPolicyLock(c, input.id, async (db) => {
    let s = await subscriptionOf(db, p.workspace.id, input.id);
    if (input.action === "authorize") {
      const d = registered.find((x) => x.id === input.destination);
      if (!d)
        throw unavailable(
          "Select a destination registered for this deployment.",
        );
      if (!s) {
        const key = subscriptionKey(c.key, p.workspace.id, input.id);
        await db.query(
          `insert into dual_completion_subscriptions(id,workspace_id,organization_id,owner_address,destination_id,destination_hash,public_key,created_at)
        values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
          [
            input.id,
            p.workspace.id,
            owner.organizationId,
            owner.address,
            d.id,
            destinationDigest(d),
            key.publicKey,
            c.now(),
          ],
        );
        s = await subscriptionOf(db, p.workspace.id, input.id);
      }
      if (
        !s ||
        s.revocation_requested ||
        s.owner_address !== owner.address ||
        s.destination_id !== d.id ||
        s.organization_id !== owner.organizationId
      )
        throw unavailable(
          "This destination or subscription reference already has a different policy.",
        );
      exactDestination(s, registered);
      await publishPolicy(c, db, p, {
        actor: owner.address,
        scope: expected(s),
        kind: "authorize",
        authorize: async () => {
          await authorize();
        },
      });
      await db.query(
        `with activated as (
          update dual_completion_subscriptions set active_at=greatest(created_at,$2)
          where id=$1 and active_at is null and not revocation_requested returning id,workspace_id
        )
        insert into dual_completion_prior(subscription_id,envelope_id)
        select activated.id,a.envelope_id from activated join dual_tenant_agreements a
        on a.workspace_id=activated.workspace_id where a.completion_released_at is not null`,
        [s.id, c.now()],
      );
      return;
    }
    if (
      !s ||
      s.owner_address !== owner.address ||
      s.organization_id !== owner.organizationId
    )
      throw new TenantError("not_found", "No such subscription.", 404);
    await db.query(
      "update dual_completion_subscriptions set revocation_requested=true where id=$1",
      [s.id],
    );
    const grant = await readEvent(db, s.id, "authorize");
    if (!grant?.receipt && grant?.nonce == null) {
      await db.query(
        "update dual_completion_subscriptions set revoked=true where id=$1",
        [s.id],
      );
      return;
    }
    if (!grant?.receipt)
      await publishPolicy(c, db, p, {
        actor: owner.address,
        scope: expected(s),
        kind: "authorize",
        authorize: async () => {
          await authorize();
        },
      });
    const first = await original(db, s);
    const revoke = await readEvent(db, s.id, "revoke");
    if (revoke?.nonce == null) await provePolicy(c, first.event, first.receipt);
    await publishPolicy(c, db, p, {
      actor: owner.address,
      scope: expected(s),
      kind: "revoke",
      grant: first.event,
      authorize: async () => {
        await authorize();
        await provePolicy(c, first.event, first.receipt);
      },
    });
    await db.query(
      "update dual_completion_subscriptions set revoked=true where id=$1",
      [s.id],
    );
  });
}
export async function subscriptionViews(
  c: TenantContext,
  p: SenderPresence,
  registered: Destination[],
) {
  const rows = await queryMany<Subscription>(
    c.database,
    "select * from dual_completion_subscriptions where workspace_id=$1 order by created_at desc,id",
    [p.workspace.id],
  );
  return Promise.all(
    rows.map(async (s) => {
      const first = await readEvent(c.database, s.id, "authorize"),
        last = await readEvent(c.database, s.id, "revoke");
      let status = s.revoked
        ? first?.receipt
          ? "revoked"
          : "cancelled"
        : s.revocation_requested
          ? "revoking"
          : s.active_at === null
            ? "confirming"
            : "active";
      try {
        if (status === "active") {
          exactDestination(s, registered);
          await proveActivePolicy(c, c.database, s);
        }
        if (status === "revoked" && first?.receipt) {
          if (!last?.receipt || last.actor !== s.owner_address) throw pending();
          await provePolicy(c, last, last.receipt, first.receipt);
        }
      } catch {
        status = "unverified";
      }
      return {
        id: s.id,
        destination: s.destination_id,
        label:
          registered.find((d) => d.id === s.destination_id)?.label ??
          s.destination_id,
        publicKey: s.public_key,
        status,
        canRevoke: !s.revoked,
        grant: first?.receipt ?? null,
        revocation: last?.receipt ?? null,
      };
    }),
  );
}
