import { z } from "zod";

import {
  ACTION_ID_PATTERN,
  API_KEY_ID_PATTERN,
  DUAL_ADDRESS_PATTERN,
  DUAL_ID_PATTERN,
  TenantError,
} from "./protocol.ts";

// What tenant sending reads from Dual's answers, checked against the
// generated SDK (dual-wallet/api/web-sdk, source 1fb9784e) field by field.
// Only the fields used are kept and anything Dual adds is ignored, as its
// contract asks; an answer missing something relied on is refused, never
// guessed at.
//
//   Wallet            { id, email_verified, disabled, account{ address,
//                       controller{ address, custody } } }
//   Organization      { id, owner_id?, members?[] }
//   Role              { name, permissions[{ resource, crud }] }
//   InlineObject      { id }                          POST /templates
//   Template          { id, name, owner?, object{ custom? }, factory?,
//                       public_access?, actions[] }
//   ListTemplatesOut  { templates[], next? }
//   ApiKeyCreateOut   { id, platform?, secret }
//   ListApiKeysOut    { keys[{ id, name, platform?, expires_at, permissions }] }
//   PrepareExecuteOut { nonce, challenge, action }
//   NonceOut          { nonce }
//   ExecuteResult     { action_id, steps[{ action, output? }] }
//   PublicSmartObject { id, template_id, owner, custom?, nonce, state_hash }
//   PublicTemplate    { id, name, object{ custom?, metadata? }, factory?,
//                       actions[] }
//   ActionLog         { id, name, status, account, nonce, params{ id?,
//                       template_id?, num?, to?, data_hash? },
//                       affected_objects[{ id, template_id, prev_state_hash,
//                       next_state_hash, state_change_id }] }
//   StateChanges      { state_changes[{ id, object_id, action_id,
//                       action_name, current_owner, prev_nonce, next_nonce,
//                       prev_state_hash, next_state_hash }], next? }
//                       (GET /public/objects/{id}/state-changes, newest
//                       first; `next` only when more rows exist; on a mint
//                       prev_nonce is 0 and prev_state_hash all zeros; the
//                       provider response shape
//                       reads from live Sandbox)
//
// A template's actions are also kept exactly as Dual states them, every key,
// for the agreements whose rule depends on what is absent from them.

const idSchema = z.string().regex(DUAL_ID_PATTERN);
const addressSchema = z.string().regex(DUAL_ADDRESS_PATTERN);
const looseIdSchema = z.string().min(1).max(128);
// An action number, as Dual writes it: a number, or the same in decimal text.
const nonceSchema = z.union([
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  z.string().regex(/^(?:0|[1-9][0-9]{0,14})$/),
]);

const toNonce = (value: number | string): number => Number(value);

function invalid(what: string): TenantError {
  return new TenantError(
    "dual_unavailable",
    `Dual answered with ${what} this app does not recognise, so nothing was relied on.`,
    502,
  );
}

function parse<T>(schema: z.ZodType<T>, json: unknown, what: string): T {
  const result = schema.safeParse(json);

  if (!result.success) {
    throw invalid(what);
  }

  return result.data;
}

const crudSchema = z.object({
  create: z.boolean(),
  delete: z.boolean(),
  read: z.boolean(),
  update: z.boolean(),
});

const permissionSchema = z.object({
  crud: crudSchema,
  resource: z.string().min(1).max(120),
});

// ---------------------------------------------------------------- identity

const walletSchema = z.object({
  account: z.object({
    address: addressSchema,
    controller: z.object({
      address: addressSchema.optional(),
      custody: z.string().max(40),
    }),
  }),
  disabled: z.boolean(),
  email: z.string().max(320).optional(),
  email_verified: z.boolean(),
  id: looseIdSchema,
});

export type ProvedAccount = {
  address: string;
  custody: string;
  disabled: boolean;
  email: string | null;
  emailVerified: boolean;
  id: string;
};

export function parseProvedAccount(json: unknown): ProvedAccount {
  const wallet = parse(walletSchema, json, "an account");

  return {
    address: wallet.account.address,
    custody: wallet.account.controller.custody,
    disabled: wallet.disabled,
    email: wallet.email ?? null,
    emailVerified: wallet.email_verified,
    id: wallet.id,
  };
}

const organizationSchema = z.object({
  id: idSchema,
  members: z
    .array(
      z.object({
        invite_status: z.string().max(32),
        role_name: z.string().max(120),
        wallet_id: looseIdSchema.optional(),
      }),
    )
    .max(1000)
    .optional(),
  owner_id: looseIdSchema.optional(),
});

export function parseOwnedOrganization(json: unknown): {
  id: string;
  ownerId: string | null;
} {
  const organization = parse(organizationSchema, json, "an organization");

  return { id: organization.id, ownerId: organization.owner_id ?? null };
}

const roleSchema = z.object({
  name: z.string().max(120),
  permissions: z.array(permissionSchema).max(200),
});

export type TenantRole = {
  can: (resource: string, action: "create" | "delete" | "read" | "update") => boolean;
  name: string;
};

export function parseTenantRole(json: unknown): TenantRole {
  const role = parse(roleSchema, json, "a role");

  return {
    can: (resource, action) =>
      role.permissions.some(
        (permission) =>
          permission.resource === resource && permission.crud[action],
      ),
    name: role.name,
  };
}

export function parseBalanceAmount(json: unknown): bigint {
  return BigInt(
    parse(
      z.object({ amount: z.string().regex(/^-?[0-9]{1,78}$/) }),
      json,
      "a balance",
    ).amount,
  );
}

// ---------------------------------------------------------------- templates

export function parseCreatedId(json: unknown, what: string): string {
  return parse(z.object({ id: idSchema }), json, what).id;
}

const templateActionSchema = z.object({
  access: z
    .object({ type: z.string().max(40) })
    .optional(),
  name: z.string().max(60),
});

const factorySchema = z.object({
  max_supply: z.number().int(),
  minted_count: z.number().int().optional(),
});

const templateSchema = z.object({
  actions: z.array(templateActionSchema).max(100),
  factory: factorySchema.optional(),
  id: idSchema,
  name: z.string().min(1).max(500),
  object: z.object({
    custom: z.record(z.string(), z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  owner: z.string().max(200).optional(),
  public_access: z
    .object({ custom: z.array(z.string().max(120)).max(200).optional() })
    .optional(),
});

export type TenantTemplateRead = {
  actions: Array<{ access: string | null; name: string }>;
  custom: Record<string, unknown> | null;
  id: string;
  maxSupply: number | null;
  metadata: Record<string, unknown> | null;
  mintedCount: number | null;
  name: string;
  owner: string | null;
  publicCustom: string[] | null;
  /** The actions exactly as Dual stated them, every key kept. */
  rawActions: unknown[];
};

function toTemplateRead(
  template: z.infer<typeof templateSchema>,
  raw: unknown,
): TenantTemplateRead {
  const rawActions = (raw as { actions?: unknown }).actions;

  return {
    actions: template.actions.map((action) => ({
      access: action.access?.type ?? null,
      name: action.name,
    })),
    custom: template.object.custom ?? null,
    id: template.id,
    maxSupply: template.factory?.max_supply ?? null,
    metadata: template.object.metadata ?? null,
    mintedCount: template.factory?.minted_count ?? null,
    name: template.name,
    owner: template.owner ?? null,
    publicCustom: template.public_access?.custom ?? null,
    // Already checked to be an array of objects; copied, so nothing else
    // holds on to Dual's answer.
    rawActions: Array.isArray(rawActions)
      ? (JSON.parse(JSON.stringify(rawActions)) as unknown[])
      : [],
  };
}

/** GET /templates/{id}: the organization's own view of its template. */
export function parseTemplate(json: unknown): TenantTemplateRead {
  return toTemplateRead(parse(templateSchema, json, "a template"), json);
}

/** GET /public/templates/{id}: what anyone sees. */
export function parsePublicTemplate(json: unknown): TenantTemplateRead {
  return toTemplateRead(
    parse(
      templateSchema.omit({ owner: true, public_access: true }),
      json,
      "a public template",
    ),
    json,
  );
}

export function parseTemplateList(json: unknown): TenantTemplateRead[] {
  const list = parse(
    z.object({ templates: z.array(templateSchema).max(100) }),
    json,
    "a template list",
  );
  const raw = (json as { templates: unknown[] }).templates;

  return list.templates.map((template, index) =>
    toTemplateRead(template, raw[index]),
  );
}

// ---------------------------------------------------------------- API keys

export function parseCreatedApiKey(json: unknown): {
  id: string;
  platform: string | null;
  secret: string;
} {
  const created = parse(
    z.object({
      id: z.string().regex(API_KEY_ID_PATTERN),
      platform: z.string().max(40).optional(),
      secret: z.string().min(16).max(4096),
    }),
    json,
    "a new API key",
  );

  return {
    id: created.id,
    platform: created.platform ?? null,
    secret: created.secret,
  };
}

export type ApiKeyRead = {
  expiresAt: number | null;
  id: string;
  name: string;
  permissions: Array<z.infer<typeof permissionSchema>>;
  platform: string | null;
};

export function parseApiKeyList(json: unknown): ApiKeyRead[] {
  return parse(
    z.object({
      keys: z
        .array(
          z.object({
            expires_at: z.string().max(64),
            id: z.string().regex(API_KEY_ID_PATTERN),
            name: z.string().max(200),
            permissions: z.array(permissionSchema).max(50),
            platform: z.string().max(40).optional(),
          }),
        )
        .max(100),
    }),
    json,
    "an API key list",
  ).keys.map((key) => {
    const at = Date.parse(key.expires_at);

    return {
      expiresAt: Number.isNaN(at) ? null : at,
      id: key.id,
      name: key.name,
      permissions: key.permissions,
      platform: key.platform ?? null,
    };
  });
}

// ---------------------------------------------------------------- actions

export function parsePrepared(json: unknown): {
  action: Record<string, unknown>;
  nonce: number;
} {
  const prepared = parse(
    z.object({
      action: z.record(z.string(), z.unknown()),
      challenge: z.string().min(1).max(4096),
      nonce: nonceSchema,
    }),
    json,
    "a prepared action",
  );

  return { action: prepared.action, nonce: toNonce(prepared.nonce) };
}

export function parseNonce(json: unknown): number {
  return toNonce(
    parse(z.object({ nonce: nonceSchema }), json, "an action number").nonce,
  );
}

export function parseExecuted(json: unknown): {
  actionId: string;
  objectIds: string[];
} {
  const result = parse(
    z.object({
      action_id: z.string().regex(ACTION_ID_PATTERN),
      steps: z
        .array(
          z.object({
            action: z.string().max(60),
            error: z.string().max(2000).optional(),
            output: z.unknown().optional(),
          }),
        )
        .max(20),
    }),
    json,
    "an action result",
  );
  const objectIds: string[] = [];

  for (const step of result.steps) {
    const output = step.output;

    if (typeof output === "object" && output !== null && "ids" in output) {
      const ids = (output as { ids: unknown }).ids;

      if (Array.isArray(ids)) {
        for (const id of ids) {
          if (typeof id === "string" && DUAL_ID_PATTERN.test(id)) {
            objectIds.push(id);
          }
        }
      }
    }
  }

  return { actionId: result.action_id, objectIds };
}

const publicObjectSchema = z.object({
  custom: z.record(z.string(), z.unknown()).optional(),
  id: idSchema,
  nonce: nonceSchema.optional(),
  owner: addressSchema,
  metadata: z.record(z.string(), z.unknown()).optional(),
  state_hash: z.string().max(200).optional(),
  template_id: idSchema,
});

export type PublicObjectRead = {
  custom: Record<string, unknown> | null;
  id: string;
  metadata: Record<string, unknown> | null;
  /** One per change Dual has made to the object: 1 after its mint. */
  nonce: number | null;
  owner: string;
  stateHash: string | null;
  templateId: string;
};

export function parsePublicObject(json: unknown): PublicObjectRead {
  const object = parse(publicObjectSchema, json, "a public object");

  return {
    custom: object.custom ?? null,
    id: object.id,
    metadata: object.metadata ?? null,
    nonce: object.nonce === undefined ? null : toNonce(object.nonce),
    owner: object.owner,
    stateHash: object.state_hash ?? null,
    templateId: object.template_id,
  };
}

// A state change's own id: Dual may write it as text or as a number.
const recordIdSchema = z.union([
  z.string().min(1).max(200),
  z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
]);

const stateChangeSchema = z.object({
  action_id: z.string().max(200).nullable().optional(),
  action_name: z.string().max(60).nullable().optional(),
  current_owner: z.string().max(200).nullable().optional(),
  id: recordIdSchema.nullable().optional(),
  next_nonce: nonceSchema.nullable().optional(),
  next_state_hash: z.string().max(200).nullable().optional(),
  object_id: z.string().max(200).nullable().optional(),
  prev_nonce: nonceSchema.nullable().optional(),
  prev_state_hash: z.string().max(200).nullable().optional(),
});

export type StateChangeRead = {
  actionId: string | null;
  actionName: string | null;
  currentOwner: string | null;
  id: string | null;
  nextNonce: number | null;
  nextStateHash: string | null;
  objectId: string | null;
  prevNonce: number | null;
  prevStateHash: string | null;
};

export type ObjectHistoryRead = {
  changes: StateChangeRead[];
  /** Dual holds more changes than it listed (a cursor to more). */
  more: boolean;
};

/** GET /public/objects/{id}/state-changes: the rows as listed, and whether there are more. */
export function parseObjectHistory(json: unknown): ObjectHistoryRead {
  const history = parse(
    z.object({
      next: z.union([z.string().max(2000), z.number(), z.null()]).optional(),
      state_changes: z.array(stateChangeSchema).max(100),
    }),
    json,
    "an object history",
  );
  const nonce = (value: number | string | null | undefined) =>
    value === undefined || value === null ? null : toNonce(value);

  return {
    changes: history.state_changes.map((row) => ({
      actionId: row.action_id ?? null,
      actionName: row.action_name ?? null,
      currentOwner: row.current_owner ?? null,
      id: row.id === undefined || row.id === null ? null : String(row.id),
      nextNonce: nonce(row.next_nonce),
      nextStateHash: row.next_state_hash ?? null,
      objectId: row.object_id ?? null,
      prevNonce: nonce(row.prev_nonce),
      prevStateHash: row.prev_state_hash ?? null,
    })),
    more:
      history.next !== undefined &&
      history.next !== null &&
      history.next !== "",
  };
}

const affectedObjectSchema = z.object({
  id: looseIdSchema,
  next_state_hash: z.string().max(200).nullable().optional(),
  prev_state_hash: z.string().max(200).nullable().optional(),
  state_change_id: z.string().max(200).nullable().optional(),
  template_id: looseIdSchema.optional(),
});

const actionLogSchema = z.object({
  account: z.string().max(200).optional(),
  affected_objects: z.array(affectedObjectSchema).max(100).optional(),
  id: z.string().regex(ACTION_ID_PATTERN),
  name: z.string().max(60).optional(),
  nonce: nonceSchema.optional(),
  params: z
    .object({
      data_hash: z.string().max(200).optional(),
      id: z.string().max(200).optional(),
      num: z.union([z.number(), z.string()]).optional(),
      template_id: z.string().max(200).optional(),
      to: z.string().max(320).optional(),
    })
    .optional(),
  status: z.string().max(32),
  total_fee_wei: z.unknown().optional(),
});

export type ActionLogRead = {
  account: string | null;
  affected: Array<{
    id: string;
    nextStateHash: string | null;
    prevStateHash: string | null;
    stateChangeId: string | null;
    templateId: string | null;
  }>;
  dataHash: string | null;
  id: string;
  name: string | null;
  nonce: number | null;
  params: {
    id: string | null;
    num: number | null;
    templateId: string | null;
    to: string | null;
  };
  status: string;
  /** Exact DUAL base units on the receipt, or null when the provider omits them. */
  totalFeeWei: string | null;
};

function toActionLog(entry: z.infer<typeof actionLogSchema>): ActionLogRead {
  return {
    account: entry.account ?? null,
    affected: (entry.affected_objects ?? []).map((object) => ({
      id: object.id,
      nextStateHash: object.next_state_hash ?? null,
      prevStateHash: object.prev_state_hash ?? null,
      stateChangeId: object.state_change_id ?? null,
      templateId: object.template_id ?? null,
    })),
    dataHash: entry.params?.data_hash ?? null,
    id: entry.id,
    name: entry.name ?? null,
    nonce: entry.nonce === undefined ? null : toNonce(entry.nonce),
    params: {
      id: entry.params?.id ?? null,
      num:
        entry.params?.num === undefined ? null : Number(entry.params.num),
      templateId: entry.params?.template_id ?? null,
      to: entry.params?.to ?? null,
    },
    status: entry.status,
    totalFeeWei:
      typeof entry.total_fee_wei === "string" && /^[0-9]{1,78}$/.test(entry.total_fee_wei)
        ? BigInt(entry.total_fee_wei).toString()
        : null,
  };
}

/**
 * GET /public/action-logs: the entries, whatever the list is called. The
 * SDK names it action_logs; a single bare entry or a bare list is taken too,
 * but an answer with more than one list is refused rather than guessed at.
 */
export function parseActionLogs(json: unknown): ActionLogRead[] {
  let entries: unknown = null;

  if (Array.isArray(json)) {
    entries = json;
  } else if (typeof json === "object" && json !== null) {
    const record = json as Record<string, unknown>;

    if (Array.isArray(record.action_logs)) {
      entries = record.action_logs;
    } else if (typeof record.id === "string") {
      entries = [record];
    } else {
      const lists = Object.values(record).filter(Array.isArray);

      entries = lists.length === 1 ? lists[0] : null;
    }
  }

  return parse(
    z.array(actionLogSchema).max(100),
    entries,
    "an action list",
  ).map(toActionLog);
}
