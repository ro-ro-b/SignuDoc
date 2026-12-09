import { receiptCheck, receiptReadContext, reviewReceipt } from "./submitted-receipt.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { queryOne, type DbExecutor } from "../db/connection.ts";
import { readAgreementFacts } from "../dual-human/agreement.ts";
import { emailSchema } from "../schemas/common.ts";
import { proveSender, type SenderPresence } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import {
  digest,
  proveEvent,
  publishEvent,
  readEvent,
  reconcileNativeEvent,
  type IntakeScope,
} from "./delegation-native.ts";
import { intakeDraftDigest, type IntakeOrigin } from "./intake-origin.ts";
import { TenantError } from "./protocol.ts";
import {
  createTenantDraftFromTemplate,
  listTenantTemplates,
} from "./templates.ts";

const schema = "signudoc-request-form-v1" as const;
const uuid = z.uuid();
const createSchema = z.object({
  templateId: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(120),
  expiresInDays: z.number().int().min(1).max(60),
  requestKey: uuid,
  confirm: z.literal(true),
});
const submissionSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: emailSchema,
  application: z.string().trim().min(1).max(1500),
  requestKey: uuid,
});
const closed = () =>
  new TenantError("not_ready", "This request form is unavailable.", 409);
const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);
const notFound = () =>
  new TenantError("not_found", "This request form is unavailable.", 404);
const conflict = (message: string) => new TenantError("conflict", message, 409);
type Form = {
  id: string;
  workspace_id: string;
  template_id: string;
  template_sha256: string;
  title: string;
  public_token: string;
  organization_id: string;
  owner_address: string;
  request_key: string;
  expires_at: number;
  created_at: number;
  revoke_requested: boolean;
};
type Application = {
  id: string;
  form_id: string;
  request_key: string;
  name: string;
  email: string;
  application: string;
  salt: string;
  created_at: number;
};

function scope(form: Form, application?: Application): IntakeScope {
  return {
    schema,
    scope: application ? "accepted_request" : "request_form",
    grant_id: application?.id ?? form.id,
    form_id: form.id,
    organization_id: form.organization_id,
    workspace_sha256: digest(form.workspace_id),
    template_sha256: form.template_sha256,
    form_sha256: digest({ token: form.public_token, title: form.title }),
    expires_at: form.expires_at,
    application_sha256: application
      ? digest({
          form: form.id,
          id: application.id,
          salt: application.salt,
          name: application.name,
          email: application.email,
          application: application.application,
        })
      : "",
  };
}

/** Pin all saved roles, placements, routing, role assignments and PDF bytes. */
export async function singleRoleTemplateDigest(
  db: DbExecutor,
  workspace: string,
  id: string,
  lock = false,
) {
  const row = await queryOne<{
    definition: Record<string, unknown>;
    approver: unknown;
    route: unknown;
  }>(
    db,
    `select case when to_jsonb(t)->>'tenant_document_package' is null
      then to_jsonb(t)-'tenant_document_package' else to_jsonb(t) end as definition,to_jsonb(a) as approver,to_jsonb(r) as route
    from dual_tenant_agreement_templates t left join dual_tenant_template_approvers a on a.template_id=t.id and a.workspace_id=t.workspace_id
    left join dual_tenant_template_approval_routes r on r.template_id=t.id and r.workspace_id=t.workspace_id
    where t.workspace_id=$1 and t.id=$2 ${lock ? "for share of t" : ""}`,
    [workspace, id],
  );
  if (
    !row ||
    row.definition.tenant_record_version !== 2 ||
    !Array.isArray(row.definition.roles) ||
    row.definition.roles.length !== 1 ||
    !(
      row.definition.routing === "ordered" ||
      row.definition.routing === "parallel"
    )
  )
    throw closed();
  return digest(row);
}

async function locked<T>(
  context: TenantContext,
  id: string,
  run: (db: DbExecutor) => Promise<T>,
) {
  const db = await context.database.connect();
  let held = false;
  try {
    held =
      (
        await queryOne<{ ok: boolean }>(
          db,
          "select pg_try_advisory_lock(hashtextextended($1,0)) as ok",
          ["intake:" + id],
        )
      )?.ok === true;
    if (!held)
      throw conflict("This request is being checked. Try again in a moment.");
    return await run(db);
  } finally {
    try {
      if (held)
        await db.query("select pg_advisory_unlock(hashtextextended($1,0))", [
          "intake:" + id,
        ]);
    } finally {
      db.release();
    }
  }
}
async function owned(
  context: TenantContext,
  presence: SenderPresence,
  db: DbExecutor,
  id: string,
) {
  const form = uuid.safeParse(id).success
    ? await queryOne<Form>(
        db,
        "select * from dual_intake_forms where workspace_id=$1 and id=$2",
        [presence.workspace.id, id],
      )
    : null;
  if (!form) throw notFound();
  const actor = await proveSender(context, presence);
  if (
    actor.address !== form.owner_address ||
    actor.organizationId !== form.organization_id ||
    actor.walletId !== presence.workspace.walletId
  )
    throw notFound();
  return form;
}
async function publicForm(db: DbExecutor, token: string) {
  if (!/^[0-9a-form]{64}$/.test(token)) throw notFound();
  const form = await queryOne<Form>(
    db,
    "select * from dual_intake_forms where public_token=$1",
    [token],
  );
  if (!form) throw notFound();
  return form;
}
async function grantFor(db: DbExecutor, form: Form) {
  const grant = await readEvent(db, form.id, "grant", schema);
  if (
    !grant?.receipt ||
    grant.actor !== form.owner_address ||
    digest(grant.snapshot) !==
      digest({
        ...scope(form),
        event: "grant",
        grant_object_id: "",
        grant_action_id: "",
      })
  )
    throw closed();
  return grant;
}
async function eligible(context: TenantContext, db: DbExecutor, form: Form) {
  if (
    form.revoke_requested ||
    context.now() >= form.expires_at ||
    (await singleRoleTemplateDigest(db, form.workspace_id, form.template_id)) !==
      form.template_sha256
  )
    throw closed();
}

async function active(context: TenantContext, db: DbExecutor, form: Form) {
  await eligible(context, db, form);
  const grant = await grantFor(db, form);
  await proveEvent(context, grant, grant.receipt!);
  if (context.now() >= form.expires_at) throw closed();
  return grant;
}

export function parseIntakeCreation(body: unknown) {
  const parsed = createSchema.safeParse(body);
  if (!parsed.success)
    throw invalid(
      "Choose one template, a public title and an expiry of 1 to 60 days.",
    );
  return parsed.data;
}

export async function createIntake(
  context: TenantContext,
  presence: SenderPresence,
  body: unknown,
) {
  const value = parseIntakeCreation(body),
    actor = await proveSender(context, presence);
  const digestAtCreation = await singleRoleTemplateDigest(
    context.database,
    presence.workspace.id,
    value.templateId,
  );
  const now = context.now();
  await context.database.query(
    `insert into dual_intake_forms
    (id,workspace_id,template_id,template_sha256,title,public_token,organization_id,owner_address,request_key,expires_at,created_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict(workspace_id,request_key) do nothing`,
    [
      randomUUID(),
      presence.workspace.id,
      value.templateId,
      digestAtCreation,
      value.title,
      randomBytes(32).toString("hex"),
      actor.organizationId,
      actor.address,
      value.requestKey,
      now + value.expiresInDays * 86400000,
      now,
    ],
  );
  const form = (await queryOne<Form>(
    context.database,
    "select * from dual_intake_forms where workspace_id=$1 and request_key=$2",
    [presence.workspace.id, value.requestKey],
  ))!;
  if (
    form.template_id !== value.templateId ||
    form.title !== value.title ||
    form.expires_at - form.created_at !== value.expiresInDays * 86400000
  )
    throw conflict("That publication request already belongs to another form.");
  return publishIntake(context, presence, form.id);
}

export async function publishIntake(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
) {
  return locked(context, id, async (db) => {
    const form = await owned(context, presence, db, id);
    await eligible(context, db, form);
    const receipt = await publishEvent(context, db, presence, {
      actor: form.owner_address,
      scope: scope(form),
      kind: "grant",
      beforeDispatch: () => eligible(context, db, form),
    });
    await active(context, db, form);
    return {
      id: form.id,
      path: "/intake/" + form.public_token,
      objectId: receipt.objectId,
      actionId: receipt.actionId,
    };
  });
}
export async function revokeIntake(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
) {
  return locked(context, id, async (db) => {
    const form = await owned(context, presence, db, id);
    const grant = await grantFor(db, form);
    await db.query(
      "update dual_intake_forms set revoke_requested=true where id=$1",
      [id],
    );
    const revoking = await readEvent(db, id, "revoke", schema);
    if (revoking?.nonce == null)
      await proveEvent(context, grant, grant.receipt!);
    const receipt = await publishEvent(context, db, presence, {
      actor: form.owner_address,
      scope: scope(form),
      kind: "revoke",
      grant,
    });
    return {
      id: form.id,
      objectId: receipt.objectId,
      actionId: receipt.actionId,
    };
  });
}
export async function openIntake(context: TenantContext, token: string) {
  const form = await publicForm(context.database, token);
  await active(context, context.database, form);
  return { title: form.title, expiresAt: form.expires_at };
}

export async function submitIntake(
  context: TenantContext,
  token: string,
  body: unknown,
) {
  const value = submissionSchema.safeParse(body);
  if (!value.success)
    throw invalid(
      "Enter your name, email address and a request of up to 1,500 characters.",
    );
  const form = await publicForm(context.database, token);
  return locked(context, form.id, async (db) => {
    const current = await publicForm(db, token);
    await active(context, db, current);
    const { requestKey, name, email, application } = value.data;
    const prior = await queryOne<Application>(
      db,
      "select * from dual_intake_requests where form_id=$1 and request_key=$2",
      [form.id, requestKey],
    );
    if (prior) {
      if (
        prior.name !== name ||
        prior.email !== email ||
        prior.application !== application
      )
        throw conflict("This request key was already used.");
    } else {
      const total = await queryOne<{ n: number }>(
        db,
        "select count(*)::int as n from dual_intake_requests where form_id=$1",
        [form.id],
      );
      if ((total?.n ?? 0) >= 100) throw closed();
      await db.query(
        `insert into dual_intake_requests(id,form_id,request_key,name,email,application,salt,created_at)
        values($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          randomUUID(),
          form.id,
          requestKey,
          name,
          email,
          application,
          randomBytes(32).toString("hex"),
          context.now(),
        ],
      );
    }
    return { received: true };
  });
}
export async function checkIntakeReceipt(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  body: Record<string, unknown>,
) {
  context = receiptReadContext(context);
  const { check, kind, reference } = body;
  if (
    !check ||
    (kind !== "exercise" && kind !== "grant") ||
    typeof reference !== "string" ||
    !uuid.safeParse(reference).success ||
    (kind === "grant" && reference !== id)
  )
    throw reviewReceipt();
  return locked(context, id, async (db) => {
    const form = await owned(context, presence, db, id);
    await eligible(context, db, form);
    const submission =
      kind === "exercise"
        ? await queryOne<Application>(
            db,
            "select * from dual_intake_requests where id=$1 and form_id=$2",
            [reference, id],
          )
        : undefined;
    if (kind === "exercise" && !submission) throw reviewReceipt();
    const grant = submission ? await active(context, db, form) : null;
    const event = await readEvent(db, reference, kind, schema);
    if (
      !event ||
      event.actor !== form.owner_address ||
      digest(event.snapshot) !==
        digest({
          ...scope(form, submission ?? undefined),
          event: kind,
          grant_object_id: grant?.receipt?.objectId ?? "",
          grant_action_id: grant?.receipt?.actionId ?? "",
        })
    )
      throw reviewReceipt();
    const ticket = receiptCheck(
      context,
      event,
      { area: "intake", id, kind, reference },
      check,
    );
    if (event.receipt) {
      if (event.action_id !== event.receipt.actionId) throw reviewReceipt();
      await proveEvent(context, event, event.receipt);
    } else
      await reconcileNativeEvent(
        context,
        db,
        event,
        grant?.receipt ?? undefined,
        ticket,
      );
    if (context.now() >= Math.min(ticket.until, form.expires_at))
      throw reviewReceipt();
    return { confirmed: true };
  });
}

export async function convertIntake(
  context: TenantContext,
  presence: SenderPresence,
  id: string,
  body: Record<string, unknown>,
  submittedCheck?: unknown,
) {
  if (submittedCheck !== undefined) context = receiptReadContext(context);
  if (body.confirm !== true || !uuid.safeParse(body.requestId).success)
    throw invalid(
      "Review the request and confirm the recipient before creating a draft.",
    );
  return locked(context, id, async (db) => {
    const form = await owned(context, presence, db, id);
    const grant = await active(context, db, form);
    const submission = await queryOne<Application>(
      db,
      "select * from dual_intake_requests where id=$1 and form_id=$2",
      [body.requestId, id],
    );
    if (!submission) throw notFound();
    const accepted = scope(form, submission);
    let finishBy = form.expires_at;
    async function acceptance(): Promise<IntakeOrigin> {
      async function confirmedReceipt() {
        const event = await readEvent(db, submission!.id, "exercise", schema);
        if (
          !event?.receipt ||
          event.receipt.actionId !== event.action_id ||
          event.actor !== form.owner_address ||
          digest(event.snapshot) !==
            digest({
              ...accepted,
              event: "exercise",
              grant_object_id: grant.receipt!.objectId,
              grant_action_id: grant.receipt!.actionId,
            })
        )
          throw reviewReceipt();
        finishBy = Math.min(
          finishBy,
          receiptCheck(
            context,
            event,
            { area: "intake", id, kind: "exercise", reference: submission!.id },
            submittedCheck,
          ).until,
        );
        await proveEvent(context, event, event.receipt);
        return event.receipt;
      }
      const receipt =
        submittedCheck !== undefined
          ? await confirmedReceipt()
          : await publishEvent(context, db, presence, {
              actor: form.owner_address,
              scope: accepted,
              kind: "exercise",
              beforeDispatch: async () => {
                await active(context, db, form);
              },
              grant,
            });
      await active(context, db, form);
      return {
        policy_object: grant.receipt!.objectId,
        policy_action: grant.receipt!.actionId,
        acceptance_object: receipt.objectId,
        acceptance_action: receipt.actionId,
        application_sha256: accepted.application_sha256,
        template_sha256: form.template_sha256,
      };
    }
    const prior = await queryOne<{
      envelope_id: string;
      live: boolean;
      origin: IntakeOrigin;
    }>(
      db,
      `select d.envelope_id,d.origin,e.id is not null as live from dual_intake_drafts d
      left join envelopes e on e.id=d.envelope_id and e.workspace_id=$2 where d.request_id=$1`,
      [submission.id, form.workspace_id],
    );
    if (prior) {
      const event = await readEvent(db, submission.id, "exercise", schema);
      if (!prior.live || !event?.receipt) throw closed();
      const origin = await acceptance();
      if (digest(prior.origin) !== digest(origin))
        throw conflict(
          "This request was already converted and its draft is unavailable.",
        );
      return { envelopeId: prior.envelope_id, origin };
    }
    let origin: IntakeOrigin | undefined;
    const made = await createTenantDraftFromTemplate(
      context,
      presence,
      form.template_id,
      {
        title: form.title,
        guests: [{ name: submission.name, email: submission.email }],
      },
      {
        beforeCreate: async () => {
          origin = await acceptance();
        },
        linkSource: async (tx, envelopeId) => {
          if (!origin) throw closed();
          if (
            (await singleRoleTemplateDigest(
              tx,
              form.workspace_id,
              form.template_id,
              true,
            )) !== form.template_sha256
          )
            throw closed();
          const current = await publicForm(tx, form.public_token);
          await active(context, tx, current);
          const evidence = await readAgreementFacts(envelopeId, tx);
          if (!evidence) throw closed();
          const draftDigest = await intakeDraftDigest(tx, evidence);
          if (context.now() >= Math.min(current.expires_at, finishBy))
            throw closed();
          await tx.query(
            "insert into dual_intake_drafts(request_id,envelope_id,origin,draft_sha256) values($1,$2,$3,$4)",
            [submission.id, envelopeId, origin, draftDigest],
          );
        },
      },
    );
    const link = await queryOne<{ origin: IntakeOrigin }>(
      db,
      "select origin from dual_intake_drafts where request_id=$1 and envelope_id=$2",
      [submission.id, made.envelopeId],
    );
    if (!link) throw closed();
    return { envelopeId: made.envelopeId, origin: link.origin };
  });
}

export async function intakeWorkspace(
  context: TenantContext,
  presence: SenderPresence,
) {
  await proveSender(context, presence);
  const wid = presence.workspace.id;
  const [templates, forms, applications] = await Promise.all([
    listTenantTemplates(context.database, wid),
    context.database.query(
      `select f.id,f.title,f.expires_at as "expiresAt",f.expires_at <= $2 as expired,f.revoke_requested as "revokeRequested",
      (g.nonce is not null and g.action_id is not null) as "publicationSubmitted",
      case when g.receipt is not null then '/intake/'||f.public_token end as path,g.receipt->>'objectId' as "objectId",r.receipt->>'actionId' as "revocationAction"
      from dual_intake_forms f left join dual_intake_actions g on g.grant_id=f.id and g.kind='grant'
      left join dual_intake_actions r on r.grant_id=f.id and r.kind='revoke' where f.workspace_id=$1 order by f.created_at desc`,
      [wid, context.now()],
    ),
    context.database.query(
      `select a.id,a.form_id as "formId",a.name,a.email,a.application,d.envelope_id as "envelopeId",x.receipt->>'objectId' as "acceptanceObject",(d.envelope_id is null and x.grant_id is not null) as "conversionPending",(x.nonce is not null and x.action_id is not null) as "conversionSubmitted"
      from dual_intake_requests a join dual_intake_forms f on f.id=a.form_id left join dual_intake_drafts d on d.request_id=a.id
      left join dual_intake_actions x on x.grant_id=a.id and x.kind='exercise'
      where f.workspace_id=$1 order by a.created_at desc`,
      [wid],
    ),
  ]);
  return {
    templates: templates
      .filter(
        (t) =>
          t.roleNames.length === 1 &&
          !t.approvalUnavailable &&
          t.conditionalThreshold === undefined,
      )
      .map((t) => ({ id: t.id, name: t.name })),
    forms: forms.rows,
    applications: applications.rows,
  };
}
