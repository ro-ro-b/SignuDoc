import { randomUUID } from "node:crypto";
import {
  queryOne,
  withTransaction,
  type DbExecutor,
  type DbPool,
} from "../db/connection.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import {
  type DeskRoute,
  type DeskAction,
  type DeskConfirmation,
  type DraftDelivery,
  type ReceivedApprovalDetails,
} from "./contracts.ts";
import { outcomeDeskRecordUrl } from "./installation.ts";
import type { OutcomeIdentity } from "./dual.ts";
import { conflict, lockActiveOwner, type OutcomeOwner } from "./records.ts";

type Issuer = {
  workspace_id: string;
  code: string;
  identity: OutcomeIdentity;
  name: string;
};
export type RouteBinding = {
  id: string;
  deskId: string;
  desk: string;
  ownerId: string;
  issuerId: string;
  sender: string;
  issuer: OutcomeIdentity;
  destination: OutcomeIdentity;
  action: DeskAction;
  active: boolean;
};
export const denied = () =>
  new TenantError(
    "forbidden",
    "This receiving permission is unavailable.",
    403,
  );
const bindingSql = `select p.id,d.id as "deskId",d.name as desk,d.workspace_id as "ownerId",
  i.workspace_id as "issuerId",i.name as sender,p.issuer_identity as issuer,d.identity as destination,p.action,
  (p.revoked_at is null and sw.status='active' and dw.status='active' and i.identity=p.issuer_identity
   and i.identity->>'organizationId'=sw.organization_id and lower(i.identity->>'address')=lower(sw.wallet_address)
   and d.identity->>'organizationId'=dw.organization_id and lower(d.identity->>'address')=lower(dw.wallet_address)) as active
  from agent_receiving_permissions p join agent_receiving_desks d on d.id=p.desk_id
  join agent_outcome_issuers i on i.workspace_id=p.issuer_id join dual_workspaces sw on sw.id=i.workspace_id
  join dual_workspaces dw on dw.id=d.workspace_id`;
const summary = (r: RouteBinding): DeskRoute => ({
  id: r.id,
  desk: r.desk,
  action: r.action,
  self: r.issuerId === r.ownerId,
  sender: r.sender,
});
export async function routeBinding(db: DbExecutor, id: string, lock = false) {
  const row = await queryOne<RouteBinding>(
    db,
    bindingSql + " where p.id=$1" + (lock ? " for share of p,d,i,sw,dw" : ""),
    [id],
  );
  if (!row?.active) throw denied();
  return row;
}
export async function registerIssuer(
  db: DbExecutor,
  owner: OutcomeOwner,
  identity: OutcomeIdentity,
) {
  if (
    identity.workspaceId !== owner.id ||
    identity.organizationId !== owner.organizationId
  )
    throw denied();
  const row = await queryOne<Issuer>(
    db,
    `insert into agent_outcome_issuers(workspace_id,code,identity,name)
    values($1,$2,$3,$4) on conflict(workspace_id) do update set name=excluded.name
    where agent_outcome_issuers.identity=excluded.identity returning *`,
    [owner.id, randomUUID(), JSON.stringify(identity), owner.organizationName],
  );
  if (!row)
    throw conflict(
      "The workspace identity has changed. Review the receiving connection.",
    );
  return row;
}
export async function allowDelivery(
  pool: DbPool,
  owner: OutcomeOwner,
  identity: OutcomeIdentity,
  settings: { code?: string; action: DeskAction; deskName: string },
) {
  return withTransaction(async (db) => {
    await lockActiveOwner(db, owner);
    if (
      identity.workspaceId !== owner.id ||
      identity.organizationId !== owner.organizationId
    )
      throw denied();
    const issuer = settings.code
      ? await queryOne<Issuer>(
          db,
          "select * from agent_outcome_issuers where code=$1",
          [settings.code],
        )
      : await registerIssuer(db, owner, identity);
    if (!issuer)
      throw new TenantError(
        "not_found",
        "No registered sender matches that connection code.",
        404,
      );
    const deskId = randomUUID();
    const desk = await queryOne<{ id: string; identity: OutcomeIdentity }>(
      db,
      `insert into agent_receiving_desks(id,workspace_id,name,identity) values($1,$2,$3,$4)
      on conflict(workspace_id) do update set workspace_id=excluded.workspace_id returning id,identity`,
      [
        deskId,
        owner.id,
        settings.deskName,
        JSON.stringify({ ...identity, workspaceId: deskId }),
      ],
    );
    if (
      !desk ||
      canonicalJson(desk.identity) !==
        canonicalJson({ ...identity, workspaceId: desk.id })
    )
      throw denied();
    const p = await queryOne<{ id: string }>(
      db,
      `insert into agent_receiving_permissions(id,desk_id,issuer_id,issuer_identity,action) values($1,$2,$3,$4,$5)
      on conflict(desk_id,issuer_id,action) where revoked_at is null do update set action=excluded.action returning id`,
      [
        randomUUID(),
        desk.id,
        issuer.workspace_id,
        JSON.stringify(issuer.identity),
        settings.action,
      ],
    );
    return summary(await routeBinding(db, p!.id));
  }, pool);
}
export async function revokeDelivery(
  db: DbExecutor,
  owner: OutcomeOwner,
  id: string,
) {
  const response = await db.query(
    `update agent_receiving_permissions p set revoked_at=coalesce(revoked_at,now()) from agent_receiving_desks d
    where p.id=$1 and p.desk_id=d.id and d.workspace_id=$2 and d.identity->>'organizationId'=$3`,
    [id, owner.id, owner.organizationId],
  );
  if (!response.rowCount) throw denied();
}
export function deskConfirmation(
  id: string,
  ordinal: number | string,
  action: DeskAction,
): DeskConfirmation {
  const prefix = {
    booking_request: "BOOK",
    purchase_request: "PUR",
    publishing_review: "PUB",
    maintenance_ticket: "MNT",
    custom_request: "REQ",
  }[action];
  return {
    id,
    number: prefix + "-" + String(ordinal).padStart(5, "0"),
    recordUrl: outcomeDeskRecordUrl(id),
    action,
  };
}
export async function deskOverview(db: DbExecutor, owner: OutcomeOwner) {
  const [registered, desk, routes, requests] = await Promise.all([
    queryOne<{ code: string }>(
      db,
      "select code from agent_outcome_issuers where workspace_id=$1",
      [owner.id],
    ),
    queryOne<{ id: string; name: string }>(
      db,
      "select id,name from agent_receiving_desks where workspace_id=$1",
      [owner.id],
    ),
    db.query<RouteBinding>(
      bindingSql +
        " where (i.workspace_id=$1 or d.workspace_id=$1) and p.revoked_at is null order by d.name,p.action",
      [owner.id],
    ),
    db.query<{
      id: string;
      ordinal: number;
      action: DeskAction;
      deliverable: DraftDelivery;
      createdAt: Date;
      objectId: string;
      approvalDetails: ReceivedApprovalDetails | null;
    }>(
      `select r.id,r.ordinal,r.action,r.deliverable,r.created_at as "createdAt",r.receipt->>'objectId' as "objectId",
        coalesce(r.receipt->'approvalDetails', case when a.id is not null then jsonb_build_object(
          'sender', i.name, 'organizationId', a.approval->'issuer'->>'organizationId',
          'version', a.version, 'approvedAt', a.approval->'approvedAt',
          'deliverableSha256', a.approval->>'deliverableSha256') end) as "approvalDetails"
      from agent_receiving_requests r join agent_receiving_desks d on d.id=r.desk_id
      left join agent_outcome_approvals a on a.id=r.approval_id and a.permission_id=r.permission_id
      left join agent_receiving_permissions p on p.id=r.permission_id
      left join agent_outcome_issuers i on i.workspace_id=p.issuer_id
      where d.workspace_id=$1 order by r.ordinal desc`,
      [owner.id],
    ),
  ]);
  const usable = routes.rows.filter((r) => r.active);
  return {
    issuerCode: registered?.code ?? null,
    desk,
    routes: usable.filter((r) => r.issuerId === owner.id).map(summary),
    permissions: usable.filter((r) => r.ownerId === owner.id).map(summary),
    requests: requests.rows.map((r) => ({
      ...deskConfirmation(r.id, r.ordinal, r.action),
      deliverable: r.deliverable,
      createdAt: r.createdAt,
      objectId: r.objectId,
      approvalDetails: r.approvalDetails,
    })),
  };
}
