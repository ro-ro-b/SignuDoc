import { randomUUID } from "node:crypto";
import { z } from "zod";
import { proveSender, type SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import { parseOrganization } from "./contract.ts";
import { policyFor, policySchema, storedPolicy, wallet } from "./enterprise.ts";
import {
  subjectSchema,
  providerSettings,
  subjectActive,
  unavailable,
} from "./enterprise-provider.ts";
import { WorkspaceError } from "./protocol.ts";

const bad = () =>
  new WorkspaceError(
    "invalid_request",
    "Choose an accepted teammate and a unique enterprise user ID.",
    400,
  );
const conflict = () =>
  new WorkspaceError(
    "wrong_step",
    "The enterprise policy changed. Reload and try again.",
    409,
  );
async function ownerRoster(c: TenantContext, p: SenderPresence) {
  await proveSender(c, p);
  const orgData = await p.access.read(
    "readOrganization",
    { params: { organizationId: p.workspace.organizationId } },
    parseOrganization,
    "the enterprise member roster",
  );
  if (
    orgData.state !== "ok" ||
    orgData.data.id !== p.workspace.organizationId ||
    orgData.data.ownerId !== p.workspace.walletId ||
    !orgData.data.members
  )
    throw unavailable();
  return orgData.data.members.filter(
    (m) =>
      m.inviteStatus === "accepted" &&
      m.roleName === "member" &&
      m.walletId &&
      m.walletId !== p.workspace.walletId,
  );
}

export async function getEnterprisePolicy(c: TenantContext, p: SenderPresence) {
  if (
    p.workspace.enterprisePolicy == null &&
    process.env.DUAL_ENTERPRISE_ORGANIZATION_ID !== p.workspace.organizationId
  )
    return { available: false as const };
  const members = await ownerRoster(c, p);
  const policy =
    p.workspace.enterprisePolicy == null ? null : storedPolicy(p.workspace);
  const issuer =
    policy?.issuer ?? providerSettings(p.workspace.organizationId).issuer;
  return {
    available: true as const,
    issuer,
    revision: policy?.revision ?? null,
    members: members.map((m) => ({
      walletId: m.walletId!,
      email: m.email,
      subject:
        policy?.bindings.find((b) => b.walletId === m.walletId)?.subject ??
        null,
    })),
    bindings: policy?.bindings ?? [],
  };
}

export type EnterpriseAccessStatus =
  | "not_member"
  | "dual_only"
  | "binding_required"
  | "provider_active"
  | "provider_inactive";

const accessCheck = z.strictObject({ walletId: wallet });

export async function checkEnterpriseMemberAccess(
  c: TenantContext,
  p: SenderPresence,
  input: unknown,
) {
  const target = accessCheck.safeParse(input);
  if (!target.success)
    throw new WorkspaceError("invalid_request", "Choose a teammate.", 400);

  const current = await getEnterprisePolicy(c, p);
  if (!current.available) throw unavailable();
  const matches = current.members.filter(
    (member) => member.walletId === target.data.walletId,
  );
  if (matches.length > 1) throw unavailable();

  const member = matches[0];
  let status: EnterpriseAccessStatus;
  if (!member) {
    status = "not_member";
  } else if (current.revision === null) {
    status = "dual_only";
  } else if (!member.subject) {
    status = "binding_required";
  } else {
    const active = await subjectActive(
      policyFor(p.workspace).provider,
      member.subject,
      c.now(),
      c.workspace.enterpriseFetch ?? fetch,
    );
    status = active ? "provider_active" : "provider_inactive";
  }

  const unchanged = await c.database.query(
    `select 1 from dual_workspaces where id=$1 and organization_id=$2 and wallet_id=$3
     and status='active' and (enterprise_policy->>'revision') is not distinct from $4`,
    [
      p.workspace.id,
      p.workspace.organizationId,
      p.workspace.walletId,
      current.revision,
    ],
  );
  if (unchanged.rowCount !== 1) throw conflict();
  return { status, checkedAt: c.now() };
}

const mutation = z.strictObject({
  revision: z.uuid().nullable(),
  action: z.enum(["bind", "remove", "disable"]),
  walletId: wallet.optional(),
  subject: subjectSchema.optional(),
  confirm: z.literal(true),
});
export async function setEnterprisePolicy(
  c: TenantContext,
  p: SenderPresence,
  input: unknown,
) {
  const body = mutation.safeParse(input);
  if (!body.success) throw bad();
  const { action, walletId, subject, revision } = body.data;
  const current = await getEnterprisePolicy(c, p);
  if (!current.available) throw unavailable();
  if (current.revision !== revision) throw conflict();
  const pin =
    p.workspace.enterprisePolicy == null
      ? providerSettings(p.workspace.organizationId)
      : storedPolicy(p.workspace);
  let bindings = current.bindings;
  if (action === "bind") {
    const provider =
      p.workspace.enterprisePolicy == null
        ? providerSettings(p.workspace.organizationId)
        : policyFor(p.workspace).provider;
    if (
      !walletId ||
      !subject ||
      current.members.filter((m) => m.walletId === walletId).length !== 1 ||
      bindings.some((b) => b.subject === subject && b.walletId !== walletId) ||
      !(await subjectActive(
        provider,
        subject,
        c.now(),
        c.workspace.enterpriseFetch ?? fetch,
      ))
    )
      throw bad();
    bindings = [
      ...bindings.filter((b) => b.walletId !== walletId),
      { walletId, subject },
    ];
  } else if (action === "remove") {
    if (!walletId || !bindings.some((b) => b.walletId === walletId))
      throw bad();
    bindings = bindings.filter((b) => b.walletId !== walletId);
  }
  const value =
    action === "disable"
      ? null
      : policySchema.parse({
          version: 1,
          revision: randomUUID(),
          issuer: pin.issuer,
          clientId: pin.clientId,
          owner: p.workspace.walletId,
          organizationId: p.workspace.organizationId,
          bindings,
        });
  const result = await c.database.query(
    `update dual_workspaces set enterprise_policy=$4 where id=$1 and organization_id=$2 and wallet_id=$3 and status='active' and (enterprise_policy->>'revision') is not distinct from $5`,
    [
      p.workspace.id,
      p.workspace.organizationId,
      p.workspace.walletId,
      value,
      revision,
    ],
  );
  if (result.rowCount !== 1) throw conflict();
  return { enabled: value !== null };
}
