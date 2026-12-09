import { createHash } from "node:crypto";
import { receiptMetadata } from "../dual-workspace/public-receipt-name.ts";

import { TenantError } from "../dual-tenant/protocol.ts";
import { tenantDataHash } from "../dual-tenant/snapshot.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { dayNumberOf } from "./due.ts";

export {
  calendarDateOf,
  dayNumberOf,
  DUE_SOON_DAYS,
  dueStateOf,
  type DueState,
} from "./due.ts";

// The signed agreement register's own rules: what an obligation or renewal
// is, what of it goes on Dual, and when it is due. Pure, for the server and
// the tests alike.
//
// An item is one object on a one-supply template of its own, in the
// organization of the agreement it belongs to. Its custom data commits to
// that organization and owner, the agreement's object, its completing action
// and its sealed PDF's SHA-256, the item's identity and kind, its revision,
// the transition that made it, its status, a salted digest of its private
// terms, and the action and state it continues from. No title, date, name,
// email address or document content: the title and due date stay in this
// app's database, and only their digest, salted per item and revision, is
// published.

export const CONTRACT_ITEM_SCHEMA = "signudoc-contract-item-v1";
export const CONTRACT_TERMS_SCHEMA = "signudoc-contract-terms-v1";

export const ITEM_KINDS = ["obligation", "renewal"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export type ItemStatus = "open" | "closed";
export type ItemTransition = "opened" | "rescheduled" | "closed";

/** Items one agreement may have: each costs a template and a mint. */
export const MAX_ITEMS_PER_AGREEMENT = 12;
/**
 * Changes one item may have. Its whole history is read back in one page of
 * at most 25 rows: every revision, and one more so that an extra one shows.
 */
export const MAX_ITEM_REVISION = 24;
export const TITLE_MAX_LENGTH = 160;
export const SEARCH_MAX_LENGTH = 160;

export const ITEM_ID_PATTERN = /^[0-9a-f]{32}$/;
export const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REF_PATTERN = /^SDT-[0-9A-Z]{12}$/;

const sha256Hex = (text: string) =>
  createHash("sha256").update(text, "utf8").digest("hex");

/** What an item is bound to on Dual, fixed when it is opened. */
export type ItemBinding = {
  agreementCompletionActionId: string;
  agreementFinalSha256: string;
  agreementObjectId: string;
  businessRef: string;
  itemId: string;
  kind: ItemKind;
  organizationId: string;
  ownerAddress: string;
};

/** One revision of an item, as its object's custom data holds it. */
export type ItemSnapshot = {
  schema: typeof CONTRACT_ITEM_SCHEMA;
  organization_id: string;
  owner_address: string;
  agreement_ref: string;
  agreement_object_id: string;
  agreement_completion_action_id: string;
  agreement_final_sha256: string;
  item_id: string;
  kind: ItemKind;
  revision: number;
  transition: ItemTransition | "";
  status: ItemStatus | "";
  terms_sha256: string;
  previous_action_id: string;
  previous_state_hash: string;
};

/** The template's starting custom data: the binding, nothing done yet. */
export function blankItemSnapshot(binding: ItemBinding): ItemSnapshot {
  return {
    schema: CONTRACT_ITEM_SCHEMA,
    organization_id: binding.organizationId,
    owner_address: binding.ownerAddress.toLowerCase(),
    agreement_ref: binding.businessRef,
    agreement_object_id: binding.agreementObjectId,
    agreement_completion_action_id: binding.agreementCompletionActionId,
    agreement_final_sha256: binding.agreementFinalSha256,
    item_id: binding.itemId,
    kind: binding.kind,
    revision: 0,
    transition: "",
    status: "",
    terms_sha256: "",
    previous_action_id: "",
    previous_state_hash: "",
  };
}

export function itemSnapshot(
  binding: ItemBinding,
  revision: {
    previousActionId: string | null;
    previousStateHash: string | null;
    revision: number;
    status: ItemStatus;
    termsSha256: string;
    transition: ItemTransition;
  },
): ItemSnapshot {
  return {
    ...blankItemSnapshot(binding),
    revision: revision.revision,
    transition: revision.transition,
    status: revision.status,
    terms_sha256: revision.termsSha256,
    previous_action_id: revision.previousActionId ?? "",
    previous_state_hash: revision.previousStateHash ?? "",
  };
}

/** The digest Dual commits to for a revision (data_hash). */
export function itemDataHash(snapshot: ItemSnapshot): string {
  return tenantDataHash(snapshot);
}

/** The item's template name: its organization, agreement and identity, hashed. */
export function itemTemplateName(binding: Pick<ItemBinding, "businessRef" | "itemId" | "organizationId">): string {
  return `sd-contract-item-${sha256Hex(
    `${CONTRACT_ITEM_SCHEMA}|${binding.organizationId}|${binding.businessRef}|${binding.itemId}`,
  ).slice(0, 32)}`;
}

export function itemTemplateMetadata(templateName: string) {
  return receiptMetadata(templateName, {
    category: "signudoc-contract-item",
    name: templateName,
    description:
      "One obligation or renewal of a signed agreement, kept by SignuDoc: digests and Dual identifiers only.",
  });
}

/**
 * The salted digest that binds a revision's private terms on Dual. The salt
 * is the item's own and stays private, so the digest says nothing about the
 * title or date, and each revision's differs even when they do not.
 */
export function termsDigest(input: {
  dueOn: string;
  itemId: string;
  revision: number;
  salt: string;
  title: string;
}): string {
  return sha256Hex(
    canonicalJson({
      due_on: input.dueOn,
      item_id: input.itemId,
      revision: input.revision,
      salt: input.salt,
      schema: CONTRACT_TERMS_SCHEMA,
      title: input.title,
    }),
  );
}

const invalid = (message: string) =>
  new TenantError("invalid_request", message, 400);

export function parseItemKind(value: unknown): ItemKind {
  if (value !== "obligation" && value !== "renewal") {
    throw invalid("Choose an obligation or a renewal.");
  }

  return value;
}

/** A title: trimmed, 1 to 160 characters, no control characters. */
export function parseItemTitle(value: unknown): string {
  const title = typeof value === "string" ? value.trim() : "";

  if (!title) {
    throw invalid("Give the item a title.");
  }

  if ([...title].length > TITLE_MAX_LENGTH) {
    throw invalid(`Keep the title to ${String(TITLE_MAX_LENGTH)} characters.`);
  }

  if (/[\u0000-\u001f\u007f]/.test(title)) {
    throw invalid("The title cannot contain control characters.");
  }

  return title;
}

/** A due date: a real calendar date from 2000 to 2100. */
export function parseDueOn(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const day = dayNumberOf(text);

  if (day === null) {
    throw invalid("Give the due date as a calendar date (YYYY-MM-DD).");
  }

  if (text < "2000-01-01" || text > "2100-12-31") {
    throw invalid("Give a due date between 2000 and 2100.");
  }

  return text;
}

/**
 * A register search: an exact reference (SDT-…, any letter case), or words
 * of a title. Empty for none.
 */
export function registerSearchOf(value: unknown): {
  reference: string | null;
  title: string | null;
} {
  const text =
    typeof value === "string" ? value.trim().slice(0, SEARCH_MAX_LENGTH) : "";

  if (!text) {
    return { reference: null, title: null };
  }

  const upper = text.toUpperCase();

  return {
    reference: REF_PATTERN.test(upper) ? upper : null,
    title: text,
  };
}

/** A LIKE pattern that matches the text literally, anywhere. */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}
