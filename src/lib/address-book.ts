import { randomUUID } from "node:crypto";

import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryMany,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import {
  addressBookContactInputSchema,
  addressBookListQuerySchema,
  type AddressBookContact,
  type AddressBookPage,
} from "./schemas/address-book.ts";
import { MAX_ADDRESS_BOOK_CONTACTS } from "./types/domain.ts";

// A sender's own address book. Everything is scoped to one account by
// user_id in SQL: no query here can read, change or delete another
// account's contacts, and a contact id that belongs to someone else is
// answered exactly like one that does not exist.
//
// Nothing here is called on its own: contacts are saved only when the
// sender asks, never from the people on an envelope.

export class AddressBookError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "AddressBookError";
    this.statusCode = statusCode;
  }
}

const NOT_FOUND_MESSAGE = "That contact is not in your address book.";

const CONTACT_COLUMNS = `
  id,
  name,
  email,
  organization,
  created_at AS "createdAt",
  updated_at AS "updatedAt"
`;

function escapeLike(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

function parseContact(input: unknown) {
  const parsed = addressBookContactInputSchema.safeParse(input);

  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path[0];

    throw new AddressBookError(
      field === "email"
        ? "Enter a valid email address."
        : field === "name"
          ? "Enter a name of up to 120 characters."
          : field === "organization"
            ? "Keep the organization to 120 characters."
            : "Check the contact's details and try again.",
    );
  }

  return {
    email: parsed.data.email,
    name: parsed.data.name,
    organization: parsed.data.organization ?? null,
  };
}

function duplicateMessage(email: string): string {
  return `${email} is already in your address book.`;
}

/** The sender's contacts, by name, optionally only those matching a search. */
export async function listAddressBookContacts(
  userId: string,
  query: unknown = {},
  database: DbExecutor = getDb(),
): Promise<AddressBookPage> {
  const { limit, offset, search } = addressBookListQuerySchema.parse(
    query ?? {},
  );
  const values: unknown[] = [userId];
  let filter = "";

  if (search) {
    values.push(`%${escapeLike(search.toLowerCase())}%`);
    filter = `AND (
      lower(name) LIKE $2 ESCAPE '\\'
      OR lower(email) LIKE $2 ESCAPE '\\'
      OR lower(coalesce(organization, '')) LIKE $2 ESCAPE '\\'
    )`;
  }

  const [rows, count] = await Promise.all([
    queryMany<AddressBookContact>(
      database,
      `
        SELECT ${CONTACT_COLUMNS}
        FROM sender_contacts
        WHERE user_id = $1 ${filter}
        ORDER BY lower(name) ASC, lower(email) ASC, id ASC
        LIMIT ${String(limit)} OFFSET ${String(offset)}
      `,
      values,
    ),
    queryOne<{ total: number }>(
      database,
      `SELECT count(*)::int AS total FROM sender_contacts WHERE user_id = $1 ${filter}`,
      values,
    ),
  ]);

  return { contacts: rows, total: count?.total ?? 0 };
}

/** Saves one person to the sender's address book. */
export async function createAddressBookContact(
  userId: string,
  input: unknown,
  database: DbPool = getDb(),
): Promise<AddressBookContact> {
  const contact = parseContact(input);

  try {
    return await withTransaction(async (client) => {
      // One save at a time per account, so two at once cannot pass the limit.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 11))",
        [userId],
      );

      const existing = await queryOne<{ total: number }>(
        client,
        `SELECT count(*)::int AS total FROM sender_contacts WHERE user_id = $1`,
        [userId],
      );

      if ((existing?.total ?? 0) >= MAX_ADDRESS_BOOK_CONTACTS) {
        throw new AddressBookError(
          `Your address book holds ${String(MAX_ADDRESS_BOOK_CONTACTS)} contacts, which is the most an account can keep. Remove one to add another.`,
          409,
        );
      }

      const now = Math.floor(Date.now() / 1000);
      const created = await queryOne<AddressBookContact>(
        client,
        `
          INSERT INTO sender_contacts (id, user_id, name, email, organization, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $6)
          RETURNING ${CONTACT_COLUMNS}
        `,
        [
          randomUUID(),
          userId,
          contact.name,
          contact.email,
          contact.organization,
          now,
        ],
      );

      return created!;
    }, database);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AddressBookError(duplicateMessage(contact.email), 409);
    }

    throw error;
  }
}

/** Changes a contact the sender saved. */
export async function updateAddressBookContact(
  userId: string,
  contactId: string,
  input: unknown,
  database: DbExecutor = getDb(),
): Promise<AddressBookContact> {
  const contact = parseContact(input);

  try {
    const updated = await queryOne<AddressBookContact>(
      database,
      `
        UPDATE sender_contacts
        SET name = $3, email = $4, organization = $5,
            updated_at = extract(epoch from now())::bigint
        WHERE id = $1 AND user_id = $2
        RETURNING ${CONTACT_COLUMNS}
      `,
      [contactId, userId, contact.name, contact.email, contact.organization],
    );

    if (!updated) {
      throw new AddressBookError(NOT_FOUND_MESSAGE, 404);
    }

    return updated;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AddressBookError(duplicateMessage(contact.email), 409);
    }

    throw error;
  }
}

/** Removes a contact. Envelopes already sent to them are not touched. */
export async function deleteAddressBookContact(
  userId: string,
  contactId: string,
  database: DbExecutor = getDb(),
): Promise<void> {
  const result = await database.query(
    `DELETE FROM sender_contacts WHERE id = $1 AND user_id = $2`,
    [contactId, userId],
  );

  if (!result.rowCount) {
    throw new AddressBookError(NOT_FOUND_MESSAGE, 404);
  }
}
