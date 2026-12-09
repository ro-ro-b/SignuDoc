import { queryMany, queryOne, type DbExecutor } from "../db/connection.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { proveSignedAgreement } from "../dual-contracts/proof.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import { proveSender } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { readTenantEnvelope } from "../dual-tenant/draft.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { readOwnTenantAgreement } from "../dual-tenant/store.ts";
import {
  exactDestination,
  proveActivePolicy,
  registry,
  subscriptionOf,
  withPolicyLock,
  type Subscription,
} from "./subscriptions.ts";
import {
  hash,
  postWebhook,
  signedText,
  subscriptionKey,
  type Destination,
  type Handoff,
} from "./transport.ts";

type Delivery = {
  id: string;
  subscription_id: string;
  envelope_id: string;
  published_at: number;
  next_at: number;
  state: "pending" | "held" | "sending" | "unknown" | "delivered";
  payload: string | null;
  event_id: string | null;
  attempts: number;
  proof_failures: number;
  started_at: number | null;
  acknowledged_at: number | null;
};
const held = (message: string) => new TenantError("not_ready", message, 409);
const LEASE_MS = 60_000;
const MAX_PROOF_ATTEMPTS = 3;
const deliveryOf = (db: DbExecutor, id: string) =>
  queryOne<Delivery>(
    db,
    "select * from dual_completion_deliveries where id=$1",
    [id],
  );
/** Read-only discovery of already released completions. Separate from recording, sealing and releasing a signed agreement. */
export async function collectCompletions(
  c: TenantContext,
  workspace: string | null = null,
) {
  const result = await c.database.query(
    `insert into dual_completion_deliveries(id,subscription_id,envelope_id,published_at,created_at,next_at)
  select gen_random_uuid(),s.id,a.envelope_id,a.completion_released_at,$1,$1 from dual_completion_subscriptions s
   join dual_tenant_agreements a on a.workspace_id=s.workspace_id and a.organization_id=s.organization_id
   join envelopes e on e.id=a.envelope_id and e.workspace_id=s.workspace_id
  where not s.revocation_requested and s.active_at is not null and a.completion_released_at is not null and a.registration is not null
   and e.status='completed' and ($2::text is null or s.workspace_id=$2)
   and not exists(select 1 from dual_completion_prior p where p.subscription_id=s.id and p.envelope_id=a.envelope_id)
   and not exists(select 1 from dual_completion_deliveries d where d.subscription_id=s.id and d.envelope_id=a.envelope_id)
  order by a.completion_released_at,s.id,a.envelope_id limit 25 on conflict do nothing`,
    [c.now(), workspace],
  );
  return result.rowCount ?? 0;
}
async function completionPayload(
  c: TenantContext,
  db: DbExecutor,
  s: Subscription,
  d: Delivery,
) {
  const a = await readOwnTenantAgreement(db, s.workspace_id, d.envelope_id),
    e = await readTenantEnvelope(db, s.workspace_id, d.envelope_id);
  if (
    !a ||
    !e ||
    e.status !== "completed" ||
    !a.objectId ||
    !a.templateId ||
    !a.registration ||
    a.organizationId !== s.organization_id ||
    a.ownerAddress !== s.owner_address ||
    a.completionReleasedAt !== d.published_at ||
    (await queryOne(
      db,
      "select 1 from dual_completion_prior where subscription_id=$1 and envelope_id=$2",
      [s.id, d.envelope_id],
    ))
  )
    throw held("Completion is outside the verified subscription scope.");
  const proof = await proveSignedAgreement(c, c.storage(), {
    agreement: a,
    envelopeId: d.envelope_id,
    signedPdfKey: e.signedPdfKey,
    workspaceId: s.workspace_id,
  });
  if (proof.outcome !== "pass" || !proof.completion)
    throw held(
      "The sealed PDF and Dual completion could not both be verified.",
    );
  const record = JSON.parse(a.registration).record,
    last = record.stages.at(-1);
  if (
    last?.action_id !== proof.completion.actionId ||
    typeof last.next_state_hash !== "string" ||
    !last.state_change_id ||
    last.snapshot?.manifest_sha256 !== a.manifestSha256
  )
    throw held("The final action receipt differs from this agreement.");
  const event =
    "evt_" +
    hash(
      canonicalJson([
        "agreement.completed.v1",
        s.organization_id,
        a.objectId,
        proof.completion.actionId,
      ]),
    );
  const body = canonicalJson({
    specversion: "1.0",
    type: "signudoc.agreement.completed.v1",
    id: event,
    source: "urn:signudoc:dual:" + s.organization_id,
    subject: a.objectId,
    time: new Date(d.published_at).toISOString(),
    data: {
      organization_id: s.organization_id,
      object_id: a.objectId,
      template_id: a.templateId,
      completion_action_id: proof.completion.actionId,
      state_change_id: String(last.state_change_id),
      state_hash: last.next_state_hash,
      manifest_sha256: a.manifestSha256,
      sealed_pdf_sha256: proof.completion.finalSha256,
    },
  });
  if (
    (d.event_id !== null && d.event_id !== event) ||
    (d.payload !== null && d.payload !== body)
  )
    throw held("The canonical completion differs from the first delivery.");
  return { event, body };
}
async function transaction<T>(db: DbExecutor, run: () => Promise<T>) {
  await db.query("begin");
  try {
    const result = await run();
    await db.query("commit");
    return result;
  } catch (error) {
    await db.query("rollback");
    throw error;
  }
}
async function staleClaims(c: TenantContext, db: DbExecutor, s: Subscription) {
  const stale = c.now() - LEASE_MS;
  await transaction(db, async () => {
    await db.query(
      `update dual_completion_attempts t set outcome='unknown',finished_at=$3 from dual_completion_deliveries d
    where d.id=t.delivery_id and d.subscription_id=$1 and d.state='sending' and d.started_at<=$2 and t.attempt=d.attempts and t.outcome='sending'`,
      [s.id, stale, c.now()],
    );
    await db.query(
      `update dual_completion_deliveries set state='unknown',last_detail='The last delivery ended without an acknowledgement.' where subscription_id=$1 and state='sending' and started_at<=$2`,
      [s.id, stale],
    );
  });
}
/** Single writer with revocation: persist one attempt before handing bytes to TLS. */
export async function deliver(
  c: TenantContext,
  input: {
    workspace: string;
    subscription: string;
    delivery: string;
    manual: boolean;
  },
  registered: Destination[],
  post: Handoff = postWebhook,
) {
  return withPolicyLock(c, input.subscription, async (db) => {
    const s = await subscriptionOf(db, input.workspace, input.subscription);
    if (!s || s.revocation_requested || s.active_at === null)
      throw held("The webhook subscription is inactive.");
    await staleClaims(c, db, s);
    const d = await deliveryOf(db, input.delivery);
    if (!d || d.subscription_id !== s.id)
      throw new TenantError("not_found", "No such delivery.", 404);
    if (d.state === "sending")
      throw held("Another delivery is still in progress.");
    if (
      !input.manual &&
      (!["pending", "held"].includes(d.state) ||
        d.proof_failures >= MAX_PROOF_ATTEMPTS ||
        d.next_at > c.now())
    )
      return d.state;
    let ready;
    try {
      const destination = exactDestination(s, registered);
      const key = subscriptionKey(c.key, s.workspace_id, s.id);
      if (key.publicKey !== s.public_key)
        throw held("The subscription signing key no longer matches.");
      const { event, body } = await completionPayload(c, db, s, d);
      await proveActivePolicy(c, db, s);
      const timestamp = String(Math.floor(c.now() / 1000)),
        signature = key.sign(signedText(s.id, event, timestamp, body));
      ready = {
        destination,
        event,
        body,
        headers: {
          "signudoc-event-id": event,
          "signudoc-subscription-id": s.id,
          "signudoc-timestamp": timestamp,
          "signudoc-signature": "v1=" + signature,
          "idempotency-key": hash(canonicalJson([s.id, event])),
        },
      };
    } catch {
      await db.query(
        `update dual_completion_deliveries set state=case when state in ('unknown','delivered') then state else 'held' end,proof_failures=proof_failures+1,next_at=$2,last_detail='Destination, signing key, sealed PDF or native policy/completion could not be verified.' where id=$1`,
        [d.id, c.now() + 60_000 * (d.proof_failures + 1)],
      );
      return "held";
    }
    const attempt = d.attempts + 1,
      at = c.now();
    await transaction(db, async () => {
      await db.query(
        `update dual_completion_deliveries set state='sending',started_at=$2,attempts=$3,event_id=$4,payload=$5,proof_failures=0,last_status=null,last_detail=null where id=$1`,
        [d.id, at, attempt, ready.event, ready.body],
      );
      await db.query(
        "insert into dual_completion_attempts(delivery_id,attempt,started_at,outcome) values($1,$2,$3,'sending')",
        [d.id, attempt, at],
      );
    });
    let status: number | null = null;
    try {
      status = await post(ready.destination, ready.body, ready.headers);
    } catch {
      /* no second transport attempt */
    }
    const success = status !== null && status >= 200 && status < 300,
      outcome = success ? "delivered" : "unknown";
    await transaction(db, async () => {
      await db.query(
        "update dual_completion_attempts set finished_at=$3,status=$4,outcome=$5 where delivery_id=$1 and attempt=$2",
        [d.id, attempt, c.now(), status, outcome],
      );
      await db.query(
        `update dual_completion_deliveries set state=$2,last_status=$3,last_detail=$4,
      acknowledged_at=case when $2='delivered' then $5 else acknowledged_at end where id=$1`,
        [
          d.id,
          outcome,
          status,
          success
            ? "Receiver acknowledged the event."
            : "No successful acknowledgement. Replay uses the original event and idempotency key.",
          c.now(),
        ],
      );
    });
    return outcome;
  });
}
export async function replay(
  c: TenantContext,
  p: SenderPresence,
  id: string,
  sub: string,
  registered: Destination[],
  post: Handoff = postWebhook,
) {
  await proveSender(c, p);
  return deliver(
    c,
    {
      workspace: p.workspace.id,
      subscription: sub,
      delivery: id,
      manual: true,
    },
    registered,
    post,
  );
}
export async function scan(
  c: TenantContext,
  workspace: string | null = null,
  registered: Destination[] = registry(),
  post: Handoff = postWebhook,
) {
  if (!registered.length) return { collected: 0, checked: 0 };
  const collected = await collectCompletions(c, workspace);
  const rows = await queryMany<{
    id: string;
    subscription: string;
    workspace: string;
  }>(
    c.database,
    `select d.id,s.id as subscription,s.workspace_id as workspace
 from dual_completion_deliveries d join dual_completion_subscriptions s on s.id=d.subscription_id where not s.revocation_requested and ($1::text is null or s.workspace_id=$1)
 and ((d.state in ('pending','held') and d.next_at<=$2 and d.proof_failures<$3) or (d.state='sending' and d.started_at<=$4))
 order by d.next_at,d.id limit 3`,
    [workspace, c.now(), MAX_PROOF_ATTEMPTS, c.now() - LEASE_MS],
  );
  for (const row of rows) {
    try {
      await deliver(
        c,
        { ...row, delivery: row.id, manual: false },
        registered,
        post,
      );
    } catch {
      /* busy or unverified; the durable row remains */
    }
  }
  return { collected, checked: rows.length };
}
export async function deliveryHistory(c: TenantContext, p: SenderPresence) {
  return queryMany<{
    id: string;
    subscription: string;
    eventId: string | null;
    envelopeId: string;
    state: Delivery["state"];
    attempts: number;
    lastStatus: number | null;
    detail: string | null;
    publishedAt: number;
    acknowledgedAt: number | null;
    completion: {
      object_id: string;
      completion_action_id: string;
      state_change_id: string;
      state_hash: string;
      sealed_pdf_sha256: string;
    } | null;
    history: { attempt: number; status: number | null; outcome: string }[];
  }>(
    c.database,
    `select d.id,d.subscription_id as subscription,d.event_id as "eventId",d.envelope_id as "envelopeId",d.state,d.attempts,
    d.last_status as "lastStatus",d.last_detail as detail,d.published_at as "publishedAt",d.acknowledged_at as "acknowledgedAt",
    (d.payload::jsonb)->'data' as completion,
    coalesce((select jsonb_agg(jsonb_build_object('attempt',t.attempt,'status',t.status,'outcome',t.outcome) order by t.attempt desc) from (select attempt,status,outcome from dual_completion_attempts where delivery_id=d.id order by attempt desc limit 20) t),'[]'::jsonb) as history
   from dual_completion_deliveries d join dual_completion_subscriptions s on s.id=d.subscription_id where s.workspace_id=$1
   order by d.published_at desc,d.id limit 50`,
    [p.workspace.id],
  );
}
