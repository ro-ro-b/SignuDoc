import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { createServer, type Server } from "node:http";

import { canonicalJson } from "../utils/canonical-json.ts";
import { FAUCET_COOLDOWN_MS, type WorkspaceNetwork } from "./protocol.ts";

// A stand-in for the parts of Dual that workspaces use, for tests and for a
// build run on this machine (DUAL_WORKSPACE_STAND_IN_URL). Nothing in it
// reaches the network. It follows the generated SDK's wire format and the
// behaviour its documentation describes:
//
// - POST /organizations/wallets makes a network-scope account (409 if the
//   email has one) and "sends" a confirmation code to `outbox`.
// - POST /auth/otp always answers the same; POST /auth/login with the code
//   signs in and confirms the email.
// - Refresh tokens work once; a spent one presented again ends that account's
//   sessions (401 from then on).
// - POST /organizations needs a confirmed email (403) and an account that
//   owns no organization yet (409); the fqdn must be unique (409).
// - POST /organizations/switch needs an accepted membership; the refresh
//   token carries the organization from then on.
// - Organization reads need a token scoped to that organization, of an
//   account that is (still) an accepted member of it; GET /myrole answers
//   "owner" for its owner and the member's own role otherwise.
// - POST /organizations/{id}/members (its owner only) adds a pending
//   member and "emails" Dual's invitation link to `outbox`; GET
//   /organizations/{id}/invite?member_id&token, with no credential,
//   accepts it once within seven days, makes the account if there is none,
//   and answers with tokens scoped to the organization.
// - Balances and the faucet are per platform: the Sandbox faucet credits
//   10,000 DUAL once per seven days (429 otherwise); production answers 404.
//
// Failures can be injected before or after a request is processed, so a
// test can lose an answer to a write that did happen.
//
// For tenant sending (src/lib/dual-tenant) it also answers, on Sandbox:
//
// - POST /templates (unique names per organization), GET /templates/{id}
//   and ?name=, and the public view GET /public/templates/{id};
// - POST /api-keys (a key can never do more than its creator, at most ten
//   per wallet, the secret shown once), GET /api-keys?name=, and DELETE
//   /api-keys/{id} by the wallet that made it; keys authenticate with
//   x-api-key and carry only their own permissions;
// - POST /ebus/prepare and POST /ebus/execute for mint and update, signed
//   by Dual for the custodial wallet behind the token or key, at the
//   wallet's current action number (GET /ebus/nonce), which an explicit
//   number in the request must equal; the fee comes off the Sandbox
//   balance;
// - GET /public/objects/{id} and GET /public/action-logs (by id, or by
//   account and object), each action "pending" for `pendingReads` reads
//   before it is "completed";
// - GET /public/objects/{id}/state-changes: every change to the object,
//   newest first, `next` only when there are more than the limit, the
//   newest `historyLag` not listed yet. A mint goes from nonce 0 and an
//   all-zero state hash; each row's id is the state_change_id its action's
//   log names.
//
// Templates keep their actions exactly as sent. As live Sandbox answered,
// an update under an action that sets access "private" is refused (HTTP 400,
// "action not allowed") even for the object's owner; with no access of its
// own, Dual's default owner rule applies: the object's current owner, or a
// permit that owner granted (src/lib/dual-tenant/protocol.ts,
// owner-update-v1). `issuePermit` and `transferObject` act as the owner
// account itself, at its next action number, each as one more change in the
// object's history.

export const FAUCET_GRANT_BASE_UNITS = "10000000000000000000000";

/** What one action costs on the stand-in, in base units. */
export const STAND_IN_FEE_BASE_UNITS = "10000000000000000";

type StandInPermission = {
  crud: { create: boolean; delete: boolean; read: boolean; update: boolean };
  resource: string;
};

type StandInApiKey = {
  expiresAt: number;
  id: string;
  name: string;
  orgId: string;
  permissions: StandInPermission[];
  secretHash: string;
  walletId: string;
  when: number;
};

type StandInTemplate = {
  /** Exactly as sent: an action with no access of its own follows the owner rule. */
  actions: Array<{ access?: { type: string }; name: string }>;
  custom: Record<string, unknown>;
  id: string;
  maxSupply: number | null;
  metadata: Record<string, unknown>;
  minted: number;
  name: string;
  orgId: string;
  owner: string;
  publicCustom: string[];
  when: number;
};

type StandInStateChange = {
  action_id: string;
  action_name: string;
  current_owner: string;
  id: string;
  next_nonce: number;
  next_state_hash: string;
  object_id: string;
  prev_nonce: number;
  prev_state_hash: string;
};

type StandInObject = {
  custom: Record<string, unknown>;
  /** Every change, oldest first. */
  history: StandInStateChange[];
  id: string;
  orgId: string;
  owner: string;
  /** Accounts (lower case) the owner granted a permit to. */
  permits: string[];
  stateHash: string;
  templateId: string;
  /** The object's nonce: one per change. */
  version: number;
  when: number;
};

/** The state "before" a mint, as Dual states it. */
const NO_STATE = `0x${"0".repeat(64)}`;

type StandInActionLog = {
  account: string;
  affected: Array<{
    change_type?: "create";
    id: string;
    next_state_hash: string;
    prev_state_hash: string | null;
    state_change_id: string;
    template_id: string;
  }>;
  id: string;
  name: string;
  nonce: number;
  orgId: string;
  params: Record<string, unknown>;
  pendingReadsLeft: number;
  status: "completed" | "failed" | "pending";
  when: number;
};

const OWNER_PERMISSIONS: StandInPermission[] = [
  "api-keys",
  "ebus.action-logs",
  "ebus.actions",
  "objects",
  "organizations",
  "organizations.members",
  "templates",
].map((resource) => ({
  crud: { create: true, delete: true, read: true, update: true },
  resource,
}));

/**
 * Dual's default member role, as verified: it reads its organization, makes
 * and reads templates and runs actions there, and nothing more (no keys, no
 * members, no changes to the organization).
 */
const MEMBER_PERMISSIONS: StandInPermission[] = [
  {
    crud: { create: false, delete: false, read: true, update: false },
    resource: "organizations",
  },
  {
    crud: { create: true, delete: false, read: true, update: false },
    resource: "templates",
  },
  {
    crud: { create: true, delete: false, read: false, update: false },
    resource: "ebus.actions",
  },
  {
    crud: { create: true, delete: false, read: false, update: false },
    resource: "objects",
  },
];

/** The host Dual's invitation emails link to, whatever the stand-in's own. */
const INVITE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Plane = "identity" | WorkspaceNetwork;

type StandInAccount = {
  address: string;
  confirmCode: string | null;
  disabled: boolean;
  email: string;
  id: string;
  otp: string | null;
  passwordHash?: Buffer;
  revoked: boolean;
  verified: boolean;
};

type StandInMember = {
  email: string;
  id: string;
  /** A pending invitation's own expiry and one-time token. */
  inviteExpiresAt: number | null;
  inviteStatus: "accepted" | "pending";
  inviteToken: string | null;
  roleName: string;
  /** Empty until the invitation is accepted. */
  walletId: string;
};

type StandInOrganization = {
  actions: Array<{ id: string; name: string; status: string; when: number }>;
  balances: Record<Plane, bigint>;
  createdAt: number;
  faucetClaimedAt: number | null;
  fqdn: string;
  id: string;
  members: StandInMember[];
  name: string;
  objects: Array<{
    id: string;
    name: string;
    templateId: string;
    when: number;
  }>;
  omitOwnerId?: boolean;
  ownerId: string;
  templates: Array<{ id: string; name: string; when: number }>;
};

type AccessGrant = { exp: number; orgId: string | null; walletId: string };
type RefreshGrant = { orgId: string | null; used: boolean; walletId: string };

export type StandInRequest = {
  apiKey: string | null;
  authorization: string | null;
  body: unknown;
  hasBody: boolean;
  method: string;
  path: string;
  plane: Plane | "unknown";
  search: string;
};

export type StandInFailure =
  | "network"
  | { body?: unknown; headers?: Record<string, string>; status: number };

type Injection = {
  afterProcessing: boolean;
  /** Only requests made with an API key, or only with an access token. */
  credential: "key" | "session" | null;
  failure: StandInFailure;
  method: string | null;
  path: RegExp;
  plane: Plane | null;
  /** Matching requests to let through before failing. */
  skip: number;
  times: number;
};

const hex = (bytes: number) => randomBytes(bytes).toString("hex");
const sixDigits = () =>
  String(100000 + (randomBytes(3).readUIntBE(0, 3) % 900000));
const json = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
    status,
  });
const error = (status: number, code: number, message: string) =>
  json(status, { code, message });

function canonicalEmail(email: string): string {
  return email.trim().toLowerCase();
}

export class DualStandIn {
  readonly bases: {
    identity: string;
    mainnet: string;
    sandbox: string;
    network: WorkspaceNetwork;
  };
  /** For "invite", `code` is the whole link Dual's email carries. */
  readonly outbox: Array<{
    code?: string;
    email: string;
    kind: "confirm" | "invite" | "otp" | "reset";
  }> = [];
  /** GET /organizations answers without each organization's members. */
  listOmitsMembers = false;
  readonly requests: StandInRequest[] = [];
  now: () => number;
  /** Access token lifetime, in milliseconds. */
  accessLifetimeMs = 15 * 60 * 1000;

  private readonly fixtureOwner?: { address: string; organizationId: string };
  private readonly accounts = new Map<string, StandInAccount>();
  private readonly access = new Map<string, AccessGrant>();
  private readonly refresh = new Map<string, RefreshGrant>();
  private readonly organizations = new Map<string, StandInOrganization>();
  private injections: Injection[] = [];
  private readonly apiKeys = new Map<string, StandInApiKey>();
  private readonly nonces = new Map<string, number>();
  readonly richTemplates = new Map<string, StandInTemplate>();
  readonly smartObjects = new Map<string, StandInObject>();
  readonly actionLogs: StandInActionLog[] = [];
  /** Public reads of a new action that still show it as pending. */
  pendingReads = 0;
  /** The newest changes to each object its public history does not list yet. */
  historyLag = 0;
  /**
   * An update under an action that sets access "private" is refused, even
   * for the object's owner, as live Sandbox answered. Off: allowed for the
   * owner, as the stand-in answered before that was known.
   */
  refuseExplicitPrivateUpdate = true;
  /** Called with each request before it is answered, for a test to act between steps. */
  beforeRequest: ((request: StandInRequest) => void) | null = null;
  /** The account's custody, as GET /wallets/me reports it. */
  custody: "custodial" | "self-custodial" = "custodial";

  /** Every API key Dual holds now (ids and names; never a secret). */
  liveApiKeys(): Array<{ id: string; name: string; permissions: unknown }> {
    return [...this.apiKeys.values()].map((key) => ({
      id: key.id,
      name: key.name,
      permissions: key.permissions,
    }));
  }

  /** Changes an object behind the app's back, as another member might. */
  tamperObject(objectId: string, custom: Record<string, unknown>): void {
    const object = this.smartObjects.get(objectId);

    if (object) {
      object.custom = { ...object.custom, ...custom };
    }
  }

  /** The object's owner grants `grantee` a permit: one more change to it. */
  issuePermit(objectId: string, grantee: string): void {
    this.ownerChange(objectId, "permit", (object) => {
      object.permits.push(grantee.toLowerCase());
    });
  }

  /** The object's owner transfers it to `to`: one more change to it. */
  transferObject(objectId: string, to: string): void {
    this.ownerChange(objectId, "transfer", (object) => {
      object.owner = to;
    });
  }

  /**
   * A native action of the object's owner account, settled at once: it takes
   * that account's next action number, and is one more change in the
   * object's history, with a state of its own.
   */
  private ownerChange(
    objectId: string,
    name: string,
    apply: (object: StandInObject) => void,
  ): void {
    const object = this.smartObjects.get(objectId);

    if (!object) {
      return;
    }

    const actor = object.owner;
    const nonce = this.nonceOf(actor);
    const actionId = hex(12);
    const changeId = hex(12);
    const previous = object.stateHash;

    apply(object);
    object.version += 1;
    object.stateHash = `0x${sha256(`${object.id}|${String(object.version)}|${name}|${object.owner}|${canonicalJson(object.custom)}`)}`;
    object.history.push({
      action_id: actionId,
      action_name: name,
      current_owner: object.owner,
      id: changeId,
      next_nonce: object.version,
      next_state_hash: object.stateHash,
      object_id: object.id,
      prev_nonce: object.version - 1,
      prev_state_hash: previous,
    });
    this.nonces.set(actor.toLowerCase(), nonce + 1);
    this.actionLogs.push({
      account: actor,
      affected: [
        {
          id: object.id,
          next_state_hash: object.stateHash,
          prev_state_hash: previous,
          state_change_id: changeId,
          template_id: object.templateId,
        },
      ],
      id: actionId,
      name,
      nonce,
      orgId: object.orgId,
      params: { id: object.id },
      pendingReadsLeft: 0,
      status: "completed",
      when: this.now(),
    });
  }

  /** The address's next action number, moved on as another action would. */
  bumpNonce(address: string): void {
    const key = address.toLowerCase();

    this.nonces.set(key, (this.nonces.get(key) ?? 0) + 1);
  }

  private nonceOf(address: string): number {
    return this.nonces.get(address.toLowerCase()) ?? 0;
  }

  private keyGrant(secret: string | null): StandInApiKey | null {
    if (!secret) {
      return null;
    }

    const hash = sha256(secret);
    const key = [...this.apiKeys.values()].find(
      (candidate) => candidate.secretHash === hash,
    );

    return key && key.expiresAt > this.now() ? key : null;
  }

  private templateJson(template: StandInTemplate, publicView: boolean) {
    const custom = publicView
      ? Object.fromEntries(
          Object.entries(template.custom).filter(([key]) =>
            template.publicCustom.includes(key),
          ),
        )
      : template.custom;

    return {
      actions: template.actions,
      factory:
        template.maxSupply === null
          ? undefined
          : { max_supply: template.maxSupply, minted_count: template.minted },
      id: template.id,
      name: template.name,
      object: { custom, metadata: template.metadata },
      ...(publicView
        ? {}
        : {
            owner: template.owner,
            public_access: { custom: template.publicCustom },
          }),
      when_created: new Date(template.when).toISOString(),
      when_modified: new Date(template.when).toISOString(),
    };
  }

  private actionLogJson(log: StandInActionLog, countRead: boolean) {
    let status = log.status;

    if (status === "pending" && countRead) {
      if (log.pendingReadsLeft <= 0) {
        log.status = "completed";
        status = "completed";
      } else {
        log.pendingReadsLeft -= 1;
      }
    }

    return {
      account: log.account,
      affected_objects: log.affected,
      id: log.id,
      name: log.name,
      nonce: log.nonce,
      params: log.params,
      status,
      total_fee_wei: STAND_IN_FEE_BASE_UNITS,
      when_created: new Date(log.when).toISOString(),
    };
  }

  /** Templates, API keys and actions, for a session or a key. */
  private tenantRoute(
    method: string,
    path: string,
    query: URLSearchParams,
    input: Record<string, unknown>,
    who: {
      account: StandInAccount;
      key: StandInApiKey | null;
      may: (
        resource: string,
        action: keyof StandInPermission["crud"],
      ) => boolean;
      organization: StandInOrganization;
    },
    now: number,
  ): Response | null {
    const { account, key, may, organization } = who;
    const templateMatch = /^\/templates\/([0-9a-f]{24})$/.exec(path);
    const keyMatch = /^\/api-keys\/([A-Za-z0-9_-]{1,128})$/.exec(path);

    if (method === "POST" && path === "/templates") {
      if (!may("templates", "create")) {
        return error(401, 16, "not allowed");
      }

      const name = typeof input.name === "string" ? input.name : "";
      const object = (input.object ?? {}) as Record<string, unknown>;

      if (!name || typeof object.metadata !== "object") {
        return error(400, 3, "name and object.metadata are required");
      }

      if (
        [...this.richTemplates.values()].some(
          (template) =>
            template.orgId === organization.id && template.name === name,
        ) ||
        organization.templates.some((template) => template.name === name)
      ) {
        return error(400, 3, "a template with this name exists");
      }

      const factory = (input.factory ?? null) as {
        max_supply?: unknown;
      } | null;
      const template: StandInTemplate = {
        actions: Array.isArray(input.actions)
          ? (input.actions as StandInTemplate["actions"])
          : [
              { access: { type: "public" }, name: "mint" },
              { access: { type: "public" }, name: "transfer" },
              { access: { type: "public" }, name: "burn" },
            ],
        custom: (object.custom ?? {}) as Record<string, unknown>,
        id: hex(12),
        maxSupply:
          typeof factory?.max_supply === "number" ? factory.max_supply : null,
        metadata: object.metadata as Record<string, unknown>,
        minted: 0,
        name,
        orgId: organization.id,
        owner: account.address,
        publicCustom: Array.isArray(
          (input.public_access as { custom?: unknown } | undefined)?.custom,
        )
          ? (input.public_access as { custom: string[] }).custom
          : [],
        when: now,
      };

      this.richTemplates.set(template.id, template);
      organization.templates.unshift({ id: template.id, name, when: now });

      return json(200, { id: template.id });
    }

    if (
      method === "GET" &&
      (templateMatch || (path === "/templates" && query.has("name")))
    ) {
      if (!may("templates", "read")) {
        return error(401, 16, "not allowed");
      }

      const own = [...this.richTemplates.values()].filter(
        (template) => template.orgId === organization.id,
      );

      if (templateMatch) {
        const template = own.find(
          (candidate) => candidate.id === templateMatch[1],
        );

        return template
          ? json(200, this.templateJson(template, false))
          : error(404, 5, "not found");
      }

      return json(200, {
        templates: own
          .filter((template) => template.name === query.get("name"))
          .map((template) => this.templateJson(template, false)),
      });
    }

    if (method === "POST" && path === "/api-keys") {
      if (!may("api-keys", "create")) {
        return error(401, 16, "not allowed");
      }

      const permissions = Array.isArray(input.permissions)
        ? (input.permissions as StandInPermission[])
        : [];
      const ttlHours =
        typeof input.ttl_hours === "number" ? input.ttl_hours : 8760;

      if (
        typeof input.name !== "string" ||
        permissions.length === 0 ||
        ttlHours < 1 ||
        ttlHours > 8760
      ) {
        return error(400, 3, "name, permissions and ttl_hours are required");
      }

      // A key can never do more than its creator.
      for (const permission of permissions) {
        for (const action of ["create", "delete", "read", "update"] as const) {
          if (permission.crud?.[action] && !may(permission.resource, action)) {
            return error(403, 7, "a key cannot do more than its creator");
          }
        }
      }

      if (
        [...this.apiKeys.values()].filter(
          (candidate) =>
            candidate.walletId === account.id &&
            candidate.orgId === organization.id,
        ).length >= 10
      ) {
        return error(400, 3, "ten keys per wallet per platform");
      }

      const secret = `sk_${this.bases.network === "mainnet" ? "live" : "sandbox"}_${hex(24)}`;
      const created: StandInApiKey = {
        expiresAt: now + ttlHours * 60 * 60 * 1000,
        id: hex(12),
        name: input.name,
        orgId: organization.id,
        permissions: permissions.map((permission) => ({
          crud: {
            create: Boolean(permission.crud?.create),
            delete: Boolean(permission.crud?.delete),
            read: Boolean(permission.crud?.read),
            update: Boolean(permission.crud?.update),
          },
          resource: permission.resource,
        })),
        secretHash: sha256(secret),
        walletId: account.id,
        when: now,
      };

      this.apiKeys.set(created.id, created);

      return json(200, {
        id: created.id,
        platform: this.bases.network === "mainnet" ? "production" : "sandbox",
        secret,
      });
    }

    if (method === "GET" && path === "/api-keys") {
      if (!may("api-keys", "read")) {
        return error(401, 16, "not allowed");
      }

      const name = query.get("name");

      return json(200, {
        keys: [...this.apiKeys.values()]
          .filter(
            (candidate) =>
              candidate.walletId === account.id &&
              candidate.orgId === organization.id &&
              (name === null || candidate.name === name),
          )
          .map((candidate) => ({
            expires_at: new Date(candidate.expiresAt).toISOString(),
            id: candidate.id,
            name: candidate.name,
            permissions: candidate.permissions,
            platform:
              this.bases.network === "mainnet" ? "production" : "sandbox",
            when_created: new Date(candidate.when).toISOString(),
            when_modified: new Date(candidate.when).toISOString(),
          })),
      });
    }

    if (method === "DELETE" && keyMatch) {
      if (!may("api-keys", "delete")) {
        return error(401, 16, "not allowed");
      }

      const found = this.apiKeys.get(keyMatch[1] ?? "");

      if (
        !found ||
        found.walletId !== account.id ||
        found.orgId !== organization.id
      ) {
        return error(404, 5, "not found");
      }

      this.apiKeys.delete(found.id);

      return json(200, {});
    }

    if (
      method === "POST" &&
      (path === "/ebus/prepare" || path === "/ebus/execute")
    ) {
      if (!may("ebus.actions", "create")) {
        return error(401, 16, "not allowed");
      }

      const action = (input.action ?? null) as Record<string, unknown> | null;
      const mint = action?.mint as
        | {
            data?: { custom?: Record<string, unknown> };
            num?: unknown;
            template_id?: unknown;
            to?: unknown;
          }
        | undefined;
      const update = action?.update as
        | { data?: { custom?: Record<string, unknown> }; id?: unknown }
        | undefined;

      if (!action || Number(Boolean(mint)) + Number(Boolean(update)) !== 1) {
        return error(400, 3, "set exactly one action (mint or update)");
      }

      const current = this.nonceOf(account.address);

      if (path === "/ebus/prepare") {
        return json(200, {
          action,
          challenge: randomBytes(32).toString("base64url"),
          nonce: current,
        });
      }

      if (
        input.nonce !== undefined &&
        input.nonce !== null &&
        input.nonce !== current
      ) {
        return error(409, 10, "the action number has moved on");
      }

      if (
        organization.balances[this.bases.network] <
        BigInt(STAND_IN_FEE_BASE_UNITS)
      ) {
        return error(422, 3, "not enough balance for the fee");
      }

      const custom = (mint ?? update)?.data?.custom;
      const dataHash = `0x${sha256(canonicalJson({ custom }))}`;
      const actionId = hex(12);
      let affected: StandInActionLog["affected"];

      if (mint) {
        const template = this.richTemplates.get(String(mint.template_id));

        if (!template || template.orgId !== organization.id) {
          return error(404, 5, "template not found");
        }

        if (
          !template.actions.some(
            (candidate) =>
              candidate.name === "mint" &&
              (candidate.access?.type === "public" ||
                candidate.access?.type === "private"),
          )
        ) {
          return error(403, 7, "this template does not allow mint");
        }

        if (Number(mint.num) !== 1) {
          return error(400, 3, "the stand-in mints one at a time");
        }

        if (
          template.maxSupply !== null &&
          template.minted >= template.maxSupply
        ) {
          return error(422, 3, "the template's supply is used up");
        }

        const object: StandInObject = {
          custom: { ...template.custom, ...(custom ?? {}) },
          history: [],
          id: hex(12),
          orgId: organization.id,
          owner: typeof mint.to === "string" ? mint.to : account.address,
          permits: [],
          stateHash: "",
          templateId: template.id,
          version: 1,
          when: now,
        };
        const changeId = hex(12);

        object.stateHash = `0x${sha256(`${object.id}|1|${canonicalJson(object.custom)}`)}`;
        object.history.push({
          action_id: actionId,
          action_name: "mint",
          current_owner: object.owner,
          id: changeId,
          next_nonce: 1,
          next_state_hash: object.stateHash,
          object_id: object.id,
          prev_nonce: 0,
          prev_state_hash: NO_STATE,
        });
        template.minted += 1;
        this.smartObjects.set(object.id, object);
        organization.objects.unshift({
          id: object.id,
          name: String(template.metadata.name ?? template.name),
          templateId: template.id,
          when: now,
        });
        affected = [
          {
            change_type: "create",
            id: object.id,
            next_state_hash: object.stateHash,
            prev_state_hash: null,
            state_change_id: changeId,
            template_id: template.id,
          },
        ];
      } else {
        const object = this.smartObjects.get(String(update!.id));
        const template = object
          ? this.richTemplates.get(object.templateId)
          : undefined;

        if (!object || !template || object.orgId !== organization.id) {
          return error(404, 5, "object not found");
        }

        const rule = template.actions.find(
          (candidate) => candidate.name === "update",
        );

        if (!rule) {
          return error(403, 7, "this template does not allow update");
        }

        if (
          rule.access?.type === "private" &&
          this.refuseExplicitPrivateUpdate
        ) {
          return error(400, 3, "action not allowed");
        }

        const actor = account.address.toLowerCase();
        // Dual's default owner rule: the current owner, or a permit it granted.
        const permitted = !rule.access && object.permits.includes(actor);

        if (object.owner.toLowerCase() !== actor && !permitted) {
          return error(403, 7, "this object is not yours");
        }

        const previous = object.stateHash;
        const changeId = hex(12);

        object.custom = { ...object.custom, ...(custom ?? {}) };
        object.version += 1;
        object.stateHash = `0x${sha256(`${object.id}|${String(object.version)}|${canonicalJson(object.custom)}`)}`;
        object.history.push({
          action_id: actionId,
          action_name: "update",
          current_owner: object.owner,
          id: changeId,
          next_nonce: object.version,
          next_state_hash: object.stateHash,
          object_id: object.id,
          prev_nonce: object.version - 1,
          prev_state_hash: previous,
        });
        affected = [
          {
            id: object.id,
            next_state_hash: object.stateHash,
            prev_state_hash: previous,
            state_change_id: changeId,
            template_id: template.id,
          },
        ];
      }

      organization.balances[this.bases.network] -= BigInt(
        STAND_IN_FEE_BASE_UNITS,
      );
      this.nonces.set(account.address.toLowerCase(), current + 1);
      this.actionLogs.push({
        account: account.address,
        affected,
        id: actionId,
        name: mint ? "mint" : "update",
        nonce: current,
        orgId: organization.id,
        params: mint
          ? {
              data_hash: dataHash,
              num: 1,
              template_id: String(mint.template_id),
              ...(typeof mint.to === "string" ? { to: mint.to } : {}),
            }
          : { data_hash: dataHash, id: String(update!.id) },
        pendingReadsLeft: this.pendingReads,
        status: this.pendingReads > 0 ? "pending" : "completed",
        when: now,
      });
      organization.actions.unshift({
        id: actionId,
        name: mint ? "mint" : "update",
        status: "pending",
        when: now,
      });

      return json(200, {
        action_id: actionId,
        steps: [
          {
            action: mint ? "mint" : "update",
            output: mint ? { ids: affected.map((object) => object.id) } : {},
          },
        ],
      });
    }

    // Nothing else is open to a key.
    if (key && (templateMatch || keyMatch)) {
      return error(401, 16, "not allowed");
    }

    return null;
  }

  /** The public routes of Sandbox: no credential, nothing changes. */
  private publicRoute(
    method: string,
    path: string,
    query: URLSearchParams,
  ): Response | null {
    if (method !== "GET") {
      return null;
    }

    if (path === "/ebus/nonce") {
      const address = query.get("address") ?? "";

      return /^0x[0-9a-fA-F]{40}$/.test(address)
        ? json(200, { nonce: this.nonceOf(address) })
        : error(400, 3, "address is invalid");
    }

    if (path === "/public/objects") {
      const templateId = query.get("template_id");
      const limit = Number(query.get("limit") ?? "25");
      const matches = [...this.smartObjects.values()].filter(
        (object) => object.templateId === templateId,
      );
      return json(200, {
        objects: matches.slice(0, limit).map((object) => ({
          id: object.id,
          template_id: object.templateId,
        })),
        ...(matches.length > limit ? { next: `after-${String(limit)}` } : {}),
      });
    }

    const historyMatch =
      /^\/public\/objects\/([0-9a-f]{24})\/state-changes$/.exec(path);

    if (historyMatch) {
      const object = this.smartObjects.get(historyMatch[1] ?? "");

      if (!object) {
        return error(404, 5, "not found");
      }

      const limit = Math.max(
        1,
        Math.min(25, Number(query.get("limit") ?? "25") || 25),
      );
      const listed = object.history
        .slice(0, Math.max(0, object.history.length - this.historyLag))
        .reverse();

      return json(200, {
        state_changes: listed.slice(0, limit),
        ...(listed.length > limit ? { next: `after-${String(limit)}` } : {}),
      });
    }

    const objectMatch = /^\/public\/objects\/([0-9a-f]{24})$/.exec(path);

    if (objectMatch) {
      const object = this.smartObjects.get(objectMatch[1] ?? "");
      const template = object
        ? this.richTemplates.get(object.templateId)
        : undefined;

      if (!object || !template) {
        return error(404, 5, "not found");
      }

      return json(200, {
        content_hash: `0x${sha256(canonicalJson(object.custom))}`,
        custom: Object.fromEntries(
          Object.entries(object.custom).filter(([key]) =>
            template.publicCustom.includes(key),
          ),
        ),
        id: object.id,
        integrity_hash: object.stateHash,
        metadata: template.metadata,
        nonce: object.version,
        owner: object.owner,
        prev_integrity_hash: object.stateHash,
        state_hash: object.stateHash,
        template_id: object.templateId,
        version: 1,
        when_created: new Date(object.when).toISOString(),
        when_modified: new Date(object.when).toISOString(),
      });
    }

    const templateMatch = /^\/public\/templates\/([0-9a-f]{24})$/.exec(path);

    if (templateMatch) {
      const template = this.richTemplates.get(templateMatch[1] ?? "");

      return template
        ? json(200, this.templateJson(template, true))
        : error(404, 5, "not found");
    }

    if (path === "/public/action-logs") {
      const id = query.get("id");
      const account = query.get("account")?.toLowerCase() ?? null;
      const objectId = query.get("object_id");
      const limit = Number(query.get("limit") ?? "25");
      const matches = this.actionLogs
        .filter(
          (log) =>
            (id === null || log.id === id) &&
            (account === null || log.account.toLowerCase() === account) &&
            (objectId === null ||
              log.affected.some((object) => object.id === objectId)),
        )
        .sort((left, right) => right.nonce - left.nonce)
        .slice(0, Math.max(1, Math.min(25, limit)));

      return json(200, {
        action_logs: matches.map((log) => this.actionLogJson(log, id !== null)),
      });
    }

    return null;
  }

  constructor(
    options: {
      bases?: { identity: string; mainnet?: string; sandbox: string };
      network?: WorkspaceNetwork;
      fixtureOwner?: { address: string; organizationId: string };
      now?: () => number;
    } = {},
  ) {
    this.bases = {
      identity: "https://identity.dual-stand-in.test",
      mainnet: "https://mainnet.dual-stand-in.test",
      sandbox: "https://sandbox.dual-stand-in.test",
      ...options.bases,
      network: options.network ?? "sandbox",
    };
    this.now = options.now ?? (() => Date.now());
    this.fixtureOwner = options.fixtureOwner;
  }

  /** A fetch that answers as Dual would. Pass it as the transport's fetch. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);

    return this.handle(request);
  };

  /** Makes the next matching request(s) fail, before or after Dual acts on them. */
  inject(
    match: {
      credential?: "key" | "session";
      method?: string;
      path: RegExp;
      plane?: Plane;
    },
    failure: StandInFailure,
    options: { afterProcessing?: boolean; skip?: number; times?: number } = {},
  ): void {
    this.injections.push({
      afterProcessing: options.afterProcessing ?? false,
      credential: match.credential ?? null,
      failure,
      method: match.method ?? null,
      path: match.path,
      plane: match.plane ?? null,
      skip: options.skip ?? 0,
      times: options.times ?? 1,
    });
  }

  count(plane: Plane, method: string, path: RegExp): number {
    return this.requests.filter(
      (request) =>
        request.plane === plane &&
        request.method === method &&
        path.test(request.path),
    ).length;
  }

  /** Takes a member out of an organization, as its owner would in Dual Console. */
  removeMember(organizationId: string, email: string): void {
    const organization = this.organizations.get(organizationId);

    if (organization) {
      organization.members = organization.members.filter(
        (member) => canonicalEmail(member.email) !== canonicalEmail(email),
      );
    }
  }

  /** Changes a member's role, as Dual Console could. */
  setMemberRole(organizationId: string, email: string, roleName: string): void {
    const member = this.organizations
      .get(organizationId)
      ?.members.find(
        (candidate) =>
          canonicalEmail(candidate.email) === canonicalEmail(email),
      );

    if (member) {
      member.roleName = roleName;
    }
  }

  latestCode(email: string, kind: "confirm" | "invite" | "otp"): string | null {
    const wanted = canonicalEmail(email);

    for (let index = this.outbox.length - 1; index >= 0; index -= 1) {
      const message = this.outbox[index];

      if (
        message &&
        message.kind === kind &&
        canonicalEmail(message.email) === wanted
      ) {
        return message.code ?? null;
      }
    }

    return null;
  }

  account(email: string): Readonly<StandInAccount> | null {
    return this.accounts.get(canonicalEmail(email)) ?? null;
  }

  organization(id: string): Readonly<StandInOrganization> | null {
    return this.organizations.get(id) ?? null;
  }

  organizationsOwnedBy(walletId: string): StandInOrganization[] {
    return [...this.organizations.values()].filter(
      (organization) => organization.ownerId === walletId,
    );
  }

  /** An account made somewhere else (Dual Console), confirmed. */
  seedAccount(email: string): StandInAccount {
    const account: StandInAccount = {
      address: `0x${hex(20)}`,
      confirmCode: null,
      disabled: false,
      email,
      id: hex(12),
      otp: null,
      revoked: false,
      verified: true,
    };

    this.accounts.set(canonicalEmail(email), account);

    return account;
  }

  /** An organization this account owns that was not created by the app. */
  seedOrganization(
    email: string,
    input: { fqdn: string; name: string },
  ): StandInOrganization {
    const account =
      this.accounts.get(canonicalEmail(email)) ?? this.seedAccount(email);

    return this.makeOrganization(account, input.name, input.fqdn);
  }

  /** Spends Sandbox balance, as fees for actions do. */
  spend(
    organizationId: string,
    baseUnits: string,
    plane: Plane = "sandbox",
  ): void {
    const organization = this.organizations.get(organizationId);

    if (organization) {
      organization.balances[plane] -= BigInt(baseUnits);
      organization.actions.unshift({
        id: hex(12),
        name: "mint",
        status: "pending",
        when: this.now(),
      });
    }
  }

  addTemplate(organizationId: string, name: string): void {
    this.organizations.get(organizationId)?.templates.unshift({
      id: hex(12),
      name,
      when: this.now(),
    });
  }

  /** Ends every session of an account, as a password reset or logout-all would. */
  revokeSessions(email: string): void {
    const account = this.accounts.get(canonicalEmail(email));

    if (account) {
      for (const [token, grant] of this.access) {
        if (grant.walletId === account.id) {
          this.access.delete(token);
        }
      }

      for (const grant of this.refresh.values()) {
        if (grant.walletId === account.id) {
          grant.used = true;
        }
      }
    }
  }

  /** Expires every access token now, so the next call has to refresh. */
  expireAccessTokens(): void {
    for (const grant of this.access.values()) {
      grant.exp = this.now() - 1;
    }
  }

  private makeOrganization(
    account: StandInAccount,
    name: string,
    fqdn: string,
  ): StandInOrganization {
    const organization: StandInOrganization = {
      actions: [],
      balances: { identity: BigInt(0), mainnet: BigInt(0), sandbox: BigInt(0) },
      createdAt: this.now(),
      faucetClaimedAt: null,
      fqdn,
      id: this.fixtureOwner?.organizationId ?? hex(12),
      members: [
        {
          email: account.email,
          id: hex(12),
          inviteExpiresAt: null,
          inviteStatus: "accepted",
          inviteToken: null,
          roleName: "owner",
          walletId: account.id,
        },
      ],
      name,
      objects: [],
      ownerId: account.id,
      templates: [],
    };

    this.organizations.set(organization.id, organization);

    return organization;
  }

  private issueTokens(
    account: StandInAccount,
    orgId: string | null,
  ): { access_token: string; refresh_token: string } {
    const exp = this.now() + this.accessLifetimeMs;
    const payload = Buffer.from(
      JSON.stringify({
        exp: Math.floor(exp / 1000),
        jti: hex(8),
        sub: account.id,
      }),
    ).toString("base64url");
    const accessToken = `eyJhbGciOiJub25lIn0.${payload}.${hex(16)}`;
    const refreshToken = `rt_${hex(24)}`;

    this.access.set(accessToken, { exp, orgId, walletId: account.id });
    this.refresh.set(refreshToken, {
      orgId,
      used: false,
      walletId: account.id,
    });

    return { access_token: accessToken, refresh_token: refreshToken };
  }

  private wallet(account: StandInAccount) {
    return {
      account: {
        address: account.address,
        controller: {
          address: account.address,
          custody: this.custody,
          type: "SECP256K1",
        },
        smart_account: {},
        type: "SMART_WALLET",
      },
      activated: account.verified,
      disabled: account.disabled,
      email: account.email,
      email_verified: account.verified,
      fqdn: "network.dual.test",
      id: account.id,
      language: "en",
      when_created: new Date(this.now()).toISOString(),
      when_modified: new Date(this.now()).toISOString(),
    };
  }

  private organizationJson(organization: StandInOrganization) {
    return {
      fqdn: organization.fqdn,
      id: organization.id,
      members: organization.members.map((member) => ({
        email: member.email,
        id: member.id,
        invite_status: member.inviteStatus,
        role_name: member.roleName,
        ...(member.walletId ? { wallet_id: member.walletId } : {}),
        when_created: new Date(organization.createdAt).toISOString(),
      })),
      name: organization.name,
      ...(organization.omitOwnerId ? {} : { owner_id: organization.ownerId }),
      roles: [],
      when_created: new Date(organization.createdAt).toISOString(),
      when_modified: new Date(organization.createdAt).toISOString(),
    };
  }

  private bearer(header: string | null): string | null {
    const match = /^Bearer (.+)$/.exec(header ?? "");

    return match?.[1] ?? null;
  }

  private accessGrant(header: string | null): AccessGrant | null {
    const token = this.bearer(header);
    const grant = token ? this.access.get(token) : undefined;

    if (!grant || grant.exp <= this.now()) {
      return null;
    }

    const account = [...this.accounts.values()].find(
      (candidate) => candidate.id === grant.walletId,
    );

    return account && !account.revoked && !account.disabled ? grant : null;
  }

  private accountById(id: string): StandInAccount | null {
    return (
      [...this.accounts.values()].find((account) => account.id === id) ?? null
    );
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const href = `${url.origin}${url.pathname}`;
    let plane: Plane | "unknown" = "unknown";
    let path = url.pathname;

    for (const candidate of ["identity", "sandbox", "mainnet"] as const) {
      const base = this.bases[candidate];

      if (href.startsWith(`${base}/`)) {
        plane = candidate;
        path = href.slice(base.length);
      }
    }

    const text = request.body ? await request.text() : "";
    let body: unknown = null;

    try {
      body = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      body = null;
    }

    const record: StandInRequest = {
      apiKey: request.headers.get("x-api-key"),
      authorization: request.headers.get("authorization"),
      body:
        body && typeof body === "object" && "password" in body
          ? { ...body, password: "[redacted]" }
          : body,
      hasBody: text.length > 0,
      method: request.method,
      path,
      plane,
      search: url.search,
    };

    this.requests.push(record);
    this.beforeRequest?.(record);

    let injection = this.injections.find(
      (candidate) =>
        candidate.times > 0 &&
        (candidate.method === null || candidate.method === request.method) &&
        (candidate.plane === null || candidate.plane === plane) &&
        (candidate.credential === null ||
          (candidate.credential === "key"
            ? record.apiKey !== null
            : record.authorization !== null)) &&
        candidate.path.test(path),
    );

    if (injection && injection.skip > 0) {
      injection.skip -= 1;
      injection = undefined;
    } else if (injection) {
      injection.times -= 1;
    }

    const fail = (failure: StandInFailure): Response => {
      if (failure === "network") {
        throw new TypeError("fetch failed (stand-in)");
      }

      return json(failure.status, failure.body ?? {}, failure.headers ?? {});
    };

    if (injection && !injection.afterProcessing) {
      return fail(injection.failure);
    }

    if (plane === "unknown" && path === "/health") {
      return json(200, { ok: true });
    }

    // For an end-to-end test on this machine: the codes Dual would email.
    if (plane === "unknown" && path === "/outbox" && request.method === "GET") {
      const wanted = url.searchParams.get("email");

      return json(200, {
        messages: this.outbox.filter(
          (message) =>
            !wanted || canonicalEmail(message.email) === canonicalEmail(wanted),
        ),
      });
    }

    const response =
      plane === "unknown"
        ? error(404, 5, "Not found")
        : this.route(
            plane,
            request.method,
            path,
            url.searchParams,
            body,
            record,
          );

    if (injection) {
      return fail(injection.failure);
    }

    return response;
  }

  private route(
    plane: Plane,
    method: string,
    path: string,
    query: URLSearchParams,
    body: unknown,
    record: StandInRequest,
  ): Response {
    const input = (body ?? {}) as Record<string, unknown>;
    const now = this.now();

    if (plane === "identity") {
      if (method === "POST" && path === "/organizations/wallets") {
        const email = typeof input.email === "string" ? input.email : "";

        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          return error(400, 3, "email is invalid");
        }

        if (this.accounts.has(canonicalEmail(email))) {
          return error(409, 10, "an account with this email already exists");
        }

        const confirmCode = sixDigits();
        const account: StandInAccount = {
          address: this.fixtureOwner?.address ?? `0x${hex(20)}`,
          confirmCode,
          disabled: false,
          email,
          id: hex(12),
          otp: null,
          revoked: false,
          verified: false,
        };
        if (typeof input.password === "string") {
          account.passwordHash = scryptSync(input.password, account.id, 32);
        }

        this.accounts.set(canonicalEmail(email), account);
        this.outbox.push({ code: confirmCode, email, kind: "confirm" });

        return json(200, {
          wallet: this.wallet(account),
          ...this.issueTokens(account, null),
        });
      }

      if (method === "POST" && path === "/auth/verify") {
        const account = this.accounts.get(
          canonicalEmail(typeof input.email === "string" ? input.email : ""),
        );

        if (
          !account ||
          !account.confirmCode ||
          input.code !== account.confirmCode
        ) {
          return error(400, 3, "invalid code");
        }

        account.verified = true;
        account.confirmCode = null;

        return json(200, {});
      }

      if (method === "POST" && path === "/auth/verification-code") {
        const grant = this.accessGrant(record.authorization);
        const account = grant ? this.accountById(grant.walletId) : null;

        if (!account) {
          return error(401, 16, "not signed in");
        }

        if (account.verified) {
          return error(409, 10, "already confirmed");
        }

        const confirmCode = sixDigits();

        account.confirmCode = confirmCode;
        this.outbox.push({
          code: confirmCode,
          email: account.email,
          kind: "confirm",
        });

        return json(200, {});
      }

      if (method === "POST" && path === "/auth/otp") {
        const account = this.accounts.get(
          canonicalEmail(typeof input.email === "string" ? input.email : ""),
        );

        if (account && input.organization_id === undefined) {
          // Exercise the provider's case-sensitive alphanumeric codes.
          const otp = `aB${sixDigits().slice(0, 4)}`;

          account.otp = otp;
          this.outbox.push({ code: otp, email: account.email, kind: "otp" });
        }

        return json(200, {});
      }

      if (method === "POST" && path === "/auth/password") {
        const email = canonicalEmail(
          typeof input.email === "string" ? input.email : "",
        );
        if (this.accounts.has(email) && input.organization_id === undefined) {
          this.outbox.push({ email, kind: "reset" });
        }
        return json(200, {});
      }

      if (method === "POST" && path === "/auth/login") {
        const account = this.accounts.get(
          canonicalEmail(typeof input.email === "string" ? input.email : ""),
        );

        const byCode = Boolean(
          account?.otp &&
          input.otp === account.otp &&
          input.password === undefined,
        );
        const byPassword =
          account?.passwordHash &&
          typeof input.password === "string" &&
          input.otp === undefined &&
          timingSafeEqual(
            account.passwordHash,
            scryptSync(input.password, account.id, 32),
          );
        if (!account || account.disabled || (!byCode && !byPassword)) {
          return error(401, 16, "invalid credentials");
        }

        if (byCode) {
          account.otp = null;
          account.verified = true;
        }
        account.revoked = false;

        return json(200, {
          wallet: this.wallet(account),
          ...this.issueTokens(account, null),
        });
      }

      if (method === "POST" && path === "/auth/refresh-token") {
        const token = this.bearer(record.authorization);
        const grant = token ? this.refresh.get(token) : undefined;

        if (!grant) {
          return error(401, 16, "not signed in");
        }

        const account = this.accountById(grant.walletId);

        if (grant.used || !account || account.revoked) {
          // A spent refresh token presented again: treated as stolen.
          if (account) {
            account.revoked = true;
          }

          return error(401, 16, "session ended");
        }

        grant.used = true;

        return json(200, this.issueTokens(account, grant.orgId));
      }

      if (method === "POST" && path === "/auth/logout") {
        const token = this.bearer(record.authorization);
        const grant = token ? this.refresh.get(token) : undefined;

        if (grant) {
          grant.used = true;
        }

        return json(200, {});
      }

      // The invitation link: no credential, works once, may make the account.
      const invite = /^\/organizations\/([0-9a-f]{24})\/invite$/.exec(path);

      if (method === "GET" && invite) {
        const organization = this.organizations.get(invite[1] ?? "");
        const member = organization?.members.find(
          (candidate) => candidate.id === query.get("member_id"),
        );

        if (!organization || !member) {
          return error(404, 5, "not found");
        }

        if (
          member.inviteStatus !== "pending" ||
          !member.inviteToken ||
          query.get("token") !== member.inviteToken ||
          (member.inviteExpiresAt ?? 0) <= now
        ) {
          return error(400, 3, "the invitation is not valid");
        }

        const account =
          this.accounts.get(canonicalEmail(member.email)) ??
          this.seedAccount(member.email);

        // Opening the emailed link proves the address.
        account.verified = true;
        member.walletId = account.id;
        member.inviteStatus = "accepted";
        member.inviteToken = null;
        member.inviteExpiresAt = null;

        return json(200, {
          wallet: this.wallet(account),
          ...this.issueTokens(account, organization.id),
        });
      }

      const grant = this.accessGrant(record.authorization);

      if (!grant) {
        return error(401, 16, "not signed in");
      }

      const account = this.accountById(grant.walletId);

      if (!account) {
        return error(401, 16, "not signed in");
      }

      if (method === "GET" && path === "/wallets/me") {
        return json(200, this.wallet(account));
      }

      if (method === "GET" && path === "/organizations") {
        const role = query.get("role_name");
        const organizations = [...this.organizations.values()].filter(
          (organization) =>
            organization.members.some(
              (member) =>
                member.walletId === account.id &&
                member.inviteStatus === "accepted" &&
                (role === null || member.roleName === role),
            ),
        );

        return json(200, {
          organizations: organizations.map((organization) =>
            this.listOmitsMembers
              ? Object.fromEntries(
                  Object.entries(this.organizationJson(organization)).filter(
                    ([key]) => key !== "members",
                  ),
                )
              : this.organizationJson(organization),
          ),
        });
      }

      if (method === "POST" && path === "/organizations") {
        if (!account.verified) {
          return error(403, 7, "email not verified");
        }

        if (this.organizationsOwnedBy(account.id).length > 0) {
          return error(409, 10, "this account already owns an organization");
        }

        const fqdn = typeof input.fqdn === "string" ? input.fqdn : "";
        const name = typeof input.name === "string" ? input.name : "";

        if (!fqdn || !name) {
          return error(400, 3, "fqdn and name are required");
        }

        if (
          [...this.organizations.values()].some(
            (organization) => organization.fqdn === fqdn,
          )
        ) {
          return error(409, 10, "fqdn is taken");
        }

        return json(200, { id: this.makeOrganization(account, name, fqdn).id });
      }

      if (method === "POST" && path === "/organizations/switch") {
        const organization = this.organizations.get(
          typeof input.id === "string" ? input.id : "",
        );
        const member = organization?.members.find(
          (candidate) =>
            candidate.walletId === account.id &&
            candidate.inviteStatus === "accepted",
        );

        if (!organization || !member) {
          return error(404, 5, "not found");
        }

        // The refresh tokens this account holds now carry the organization.
        for (const refreshGrant of this.refresh.values()) {
          if (refreshGrant.walletId === account.id && !refreshGrant.used) {
            refreshGrant.orgId = organization.id;
          }
        }

        const tokens = this.issueTokens(account, organization.id);

        // Only the access token is handed back; the new refresh token is
        // not part of the answer.
        this.refresh.delete(tokens.refresh_token);

        return json(200, {
          access_token: tokens.access_token,
          organization: this.organizationJson(organization),
        });
      }

      const membersPath = /^\/organizations\/([0-9a-f]{24})\/members$/.exec(
        path,
      );

      if (method === "POST" && membersPath) {
        const organization = this.organizations.get(membersPath[1] ?? "");

        if (!organization || grant.orgId !== organization.id) {
          return error(404, 5, "not found");
        }

        if (organization.ownerId !== account.id) {
          return error(401, 16, "not allowed");
        }

        const email = typeof input.email === "string" ? input.email : "";

        if (
          !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
          input.role_name !== "member"
        ) {
          return error(400, 3, "email and role_name are required");
        }

        if (
          organization.members.some(
            (member) => canonicalEmail(member.email) === canonicalEmail(email),
          )
        ) {
          return error(409, 10, "already a member or invited");
        }

        const member: StandInMember = {
          email,
          id: hex(12),
          inviteExpiresAt: now + INVITE_LIFETIME_MS,
          inviteStatus: "pending",
          inviteToken: hex(24),
          roleName: "member",
          walletId: "",
        };

        organization.members.push(member);
        const invitation = new URL("https://console.dual.network/invite");
        invitation.search = new URLSearchParams({
          org_id: organization.id,
          member_id: member.id,
          token: member.inviteToken ?? "",
          org_name: organization.name,
          onboarding: String(
            ![...this.accounts.values()].some(
              (wallet) =>
                canonicalEmail(wallet.email) === canonicalEmail(email),
            ),
          ),
        }).toString();
        this.outbox.push({ code: invitation.href, email, kind: "invite" });

        return json(200, { id: member.id });
      }

      const organizationMatch =
        /^\/organizations\/([0-9a-f]{24})(\/myrole)?$/.exec(path);

      if (method === "GET" && organizationMatch) {
        const organization = this.organizations.get(organizationMatch[1] ?? "");

        if (!organization || grant.orgId !== organization.id) {
          return error(404, 5, "not found");
        }

        // Only while the account still belongs to it.
        const membership = organization.members.find(
          (member) =>
            member.walletId === account.id &&
            member.inviteStatus === "accepted",
        );

        if (!membership) {
          return error(401, 16, "not a member");
        }

        if (organizationMatch[2]) {
          const owner = organization.ownerId === account.id;

          return json(200, {
            id: hex(12),
            name: owner ? "owner" : membership.roleName,
            permissions: owner ? OWNER_PERMISSIONS : MEMBER_PERMISSIONS,
            when_created: new Date(organization.createdAt).toISOString(),
            when_modified: new Date(organization.createdAt).toISOString(),
          });
        }

        return json(200, this.organizationJson(organization));
      }

      // Production has no faucet.
      if (/^\/organizations\/[0-9a-f]{24}\/faucet$/.test(path)) {
        return error(404, 5, "not found");
      }

      const balance = /^\/organizations\/([0-9a-f]{24})\/balance$/.exec(path);

      if (method === "GET" && balance) {
        const organization = this.organizations.get(balance[1] ?? "");

        if (!organization || grant.orgId !== organization.id) {
          return error(404, 5, "not found");
        }

        return json(200, { amount: organization.balances.identity.toString() });
      }

      return error(404, 5, "not found");
    }

    // The inactive network has a separate balance and no objects, templates
    // or actions. It cannot read or change the active fixture's ledger.
    if (plane !== this.bases.network) {
      const grant = this.accessGrant(record.authorization);
      const org = grant?.orgId ? this.organizations.get(grant.orgId) : null;
      if (!org) return error(401, 16, "no organization");
      if (method === "GET") {
        if (path === `/organizations/${org.id}/balance`)
          return json(200, { amount: org.balances[plane].toString() });
        if (path === "/ebus/action-logs") return json(200, { action_logs: [] });
        if (path === "/templates") return json(200, { templates: [] });
        if (path === "/objects") return json(200, { objects: [] });
      }
      return error(404, 5, "not found");
    }

    // The configured network's public reads need no credential.
    const publicAnswer = this.publicRoute(method, path, query);

    if (publicAnswer) {
      return publicAnswer;
    }

    const sessionGrant = this.accessGrant(record.authorization);
    const key = sessionGrant ? null : this.keyGrant(record.apiKey);

    if (!sessionGrant && !key) {
      return error(401, 16, "not signed in");
    }

    // A key acts as the wallet that made it, in its organization, and can do
    // only what it was created with.
    const grant: AccessGrant = sessionGrant ?? {
      exp: key!.expiresAt,
      orgId: key!.orgId,
      walletId: key!.walletId,
    };
    const scoped = grant.orgId
      ? this.organizations.get(grant.orgId)
      : undefined;
    // A session has its own role's rights in the organization it is scoped
    // to, as GET /myrole states them: the owner's for its owner, the member
    // role's for an accepted member, none for anyone else.
    const sessionPermissions = !scoped
      ? []
      : scoped.ownerId === grant.walletId
        ? OWNER_PERMISSIONS
        : scoped.members.some(
              (member) =>
                member.walletId === grant.walletId &&
                member.inviteStatus === "accepted",
            )
          ? MEMBER_PERMISSIONS
          : [];
    const may = (resource: string, action: keyof StandInPermission["crud"]) =>
      (key ? key.permissions : sessionPermissions).some(
        (permission) =>
          permission.resource === resource && permission.crud[action],
      );
    const orgPath = /^\/organizations\/([0-9a-f]{24})\/(balance|faucet)$/.exec(
      path,
    );

    if (orgPath && key) {
      return error(401, 16, "not allowed");
    }

    if (orgPath) {
      const organization = this.organizations.get(orgPath[1] ?? "");

      if (!organization || !scoped || scoped.id !== organization.id) {
        return error(404, 5, "not found");
      }

      if (orgPath[2] === "balance" && method === "GET") {
        return json(200, { amount: organization.balances[plane].toString() });
      }

      if (plane === "mainnet") return error(404, 5, "not found");

      const nextAt =
        organization.faucetClaimedAt === null
          ? null
          : organization.faucetClaimedAt + FAUCET_COOLDOWN_MS;
      const eligible = nextAt === null || now >= nextAt;

      if (orgPath[2] === "faucet" && method === "GET") {
        return json(200, {
          amount: FAUCET_GRANT_BASE_UNITS,
          eligible,
          ...(nextAt === null
            ? {}
            : { next_claim_at: new Date(nextAt).toISOString() }),
        });
      }

      if (orgPath[2] === "faucet" && method === "POST") {
        if (record.hasBody) {
          return error(400, 3, "no body is accepted");
        }

        if (!eligible) {
          return error(429, 8, "already claimed this week");
        }

        organization.faucetClaimedAt = now;
        organization.balances.sandbox += BigInt(FAUCET_GRANT_BASE_UNITS);

        return json(200, {
          amount: FAUCET_GRANT_BASE_UNITS,
          balance: organization.balances.sandbox.toString(),
          next_claim_at: new Date(now + FAUCET_COOLDOWN_MS).toISOString(),
        });
      }
    }

    if (!scoped) {
      return error(401, 16, "no organization");
    }

    const account = this.accountById(grant.walletId);

    if (!account) {
      return error(401, 16, "not signed in");
    }

    const tenantAnswer = this.tenantRoute(
      method,
      path,
      query,
      input,
      { account, key, may, organization: scoped },
      now,
    );

    if (tenantAnswer) {
      return tenantAnswer;
    }

    // The console's lists, for a key only with the permission to read them.
    if (
      key &&
      method === "GET" &&
      !may(
        path === "/ebus/action-logs" ? "ebus.action-logs" : path.slice(1),
        "read",
      )
    ) {
      return error(401, 16, "not allowed");
    }

    if (method === "GET" && path === "/ebus/action-logs") {
      return json(200, {
        action_logs: scoped.actions.map((action) => ({
          affected_objects: [],
          id: action.id,
          name: action.name,
          status: action.status,
          total_fee: "0.01",
          total_fee_wei: "10000000000000000",
          when_created: new Date(action.when).toISOString(),
        })),
      });
    }

    if (method === "GET" && path === "/objects") {
      return json(200, {
        objects: scoped.objects.map((object) => ({
          id: object.id,
          metadata: { name: object.name },
          owner: `0x${"0".repeat(40)}`,
          template_id: object.templateId,
          when_created: new Date(object.when).toISOString(),
          when_modified: new Date(object.when).toISOString(),
        })),
      });
    }

    if (method === "GET" && path === "/templates") {
      return json(200, {
        templates: scoped.templates.map((template) => ({
          actions: [],
          id: template.id,
          name: template.name,
          when_created: new Date(template.when).toISOString(),
          when_modified: new Date(template.when).toISOString(),
        })),
      });
    }

    return error(404, 5, "not found");
  }
}

/** The stand-in over HTTP, for a production build run on this machine. */
export async function startDualStandInServer(
  port: number,
  network: WorkspaceNetwork = process.env.DUAL_WORKSPACE_NETWORK === "mainnet"
    ? "mainnet"
    : "sandbox",
): Promise<{ close: () => Promise<void>; standIn: DualStandIn; url: string }> {
  const url = `http://127.0.0.1:${String(port)}`;
  const standIn = new DualStandIn({
    bases: {
      identity: `${url}/identity`,
      mainnet: `${url}/mainnet`,
      sandbox: `${url}/sandbox`,
    },
    network,
  });
  const server: Server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];

    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      const headers = new Headers();

      for (const [name, value] of Object.entries(incoming.headers)) {
        if (typeof value === "string") {
          headers.set(name, value);
        }
      }

      void standIn
        .fetch(`${url}${incoming.url ?? "/"}`, {
          body: body.length > 0 ? body : undefined,
          headers,
          method: incoming.method,
        })
        .then(async (response) => {
          outgoing.writeHead(
            response.status,
            Object.fromEntries(response.headers),
          );
          outgoing.end(Buffer.from(await response.arrayBuffer()));
        })
        .catch(() => {
          outgoing.destroy();
        });
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );

  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    standIn,
    url,
  };
}
