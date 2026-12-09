import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import {
  AddressBookError,
  createAddressBookContact,
  deleteAddressBookContact,
  listAddressBookContacts,
  updateAddressBookContact,
} from "./address-book.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { MAX_ADDRESS_BOOK_CONTACTS } from "./types/domain.ts";

// The sender's address book against a real Postgres: what one account can
// see and change, and what it cannot. Run with `npm run test:db`.

let database: pg.Pool;
const createdUsers: string[] = [];

before(async () => {
  database = await openTestDatabase();
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
});

async function createUser(): Promise<string> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role) values ($1, 'Sam Sender', $2, 'user')`,
    [userId, `${userId}@example.test`],
  );

  return userId;
}

async function expectError(
  promise: Promise<unknown>,
  statusCode: number,
  message?: RegExp,
) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AddressBookError, String(error));
    assert.equal(error.statusCode, statusCode);

    if (message) {
      assert.match(error.message, message);
    }

    return true;
  });
}

test("a sender adds, finds, changes and removes their own contacts", async () => {
  const userId = await createUser();
  const riley = await createAddressBookContact(
    userId,
    {
      email: " riley@northwind.example ",
      name: " Riley Recipient ",
      organization: "Northwind",
    },
    database,
  );

  assert.equal(riley.name, "Riley Recipient");
  assert.equal(riley.email, "riley@northwind.example");
  assert.equal(riley.organization, "Northwind");

  await createAddressBookContact(
    userId,
    { email: "casey@aster.example", name: "Casey Current", organization: "  " },
    database,
  );

  const all = await listAddressBookContacts(userId, {}, database);

  assert.equal(all.total, 2);
  assert.deepEqual(
    all.contacts.map((contact) => contact.name),
    ["Casey Current", "Riley Recipient"],
  );
  assert.equal(all.contacts[0]?.organization, null);

  for (const search of ["NORTH", "riley@", "Recip"]) {
    const found = await listAddressBookContacts(userId, { search }, database);

    assert.deepEqual(
      found.contacts.map((contact) => contact.id),
      [riley.id],
    );
    assert.equal(found.total, 1);
  }

  // Wildcards typed into the search are plain characters.
  assert.equal(
    (await listAddressBookContacts(userId, { search: "%" }, database)).total,
    0,
  );

  const updated = await updateAddressBookContact(
    userId,
    riley.id,
    {
      email: "riley.r@northwind.example",
      name: "Riley R.",
      organization: null,
    },
    database,
  );

  assert.equal(updated.email, "riley.r@northwind.example");
  assert.equal(updated.organization, null);

  await deleteAddressBookContact(userId, riley.id, database);
  assert.equal((await listAddressBookContacts(userId, {}, database)).total, 1);
  await expectError(deleteAddressBookContact(userId, riley.id, database), 404);
});

test("an address is saved once per account, however it is written", async () => {
  const userId = await createUser();

  await createAddressBookContact(
    userId,
    { email: "Dana@Example.com", name: "Dana" },
    database,
  );
  await expectError(
    createAddressBookContact(
      userId,
      { email: "dana@example.COM", name: "Dana again" },
      database,
    ),
    409,
    /already in your address book/,
  );

  const other = await createAddressBookContact(
    userId,
    { email: "other@example.com", name: "Other" },
    database,
  );

  await expectError(
    updateAddressBookContact(
      userId,
      other.id,
      { email: "DANA@example.com", name: "Other" },
      database,
    ),
    409,
  );

  // Another account may keep the same person.
  const secondUser = await createUser();

  await createAddressBookContact(
    secondUser,
    { email: "dana@example.com", name: "Dana" },
    database,
  );
});

test("one account can neither see nor change another's contacts", async () => {
  const owner = await createUser();
  const stranger = await createUser();
  const contact = await createAddressBookContact(
    owner,
    { email: "private@example.com", name: "Private Person" },
    database,
  );

  assert.equal(
    (await listAddressBookContacts(stranger, {}, database)).total,
    0,
  );
  assert.equal(
    (await listAddressBookContacts(stranger, { search: "private" }, database))
      .total,
    0,
  );
  await expectError(
    updateAddressBookContact(
      stranger,
      contact.id,
      { email: "x@example.com", name: "Taken" },
      database,
    ),
    404,
  );
  await expectError(
    deleteAddressBookContact(stranger, contact.id, database),
    404,
  );

  const unchanged = await listAddressBookContacts(owner, {}, database);

  assert.deepEqual(
    unchanged.contacts.map((entry) => [entry.name, entry.email]),
    [["Private Person", "private@example.com"]],
  );
});

test("what is saved is checked, and the account's limit holds under racing saves", async () => {
  const userId = await createUser();

  for (const input of [
    { email: "not-an-email", name: "Nobody" },
    { email: "a@example.com", name: "" },
    { email: "a@example.com", name: "x".repeat(121) },
    { email: "a@example.com", name: "A", organization: "y".repeat(121) },
    null,
    "nonsense",
  ]) {
    await expectError(createAddressBookContact(userId, input, database), 400);
  }

  // Filled to one below the limit directly, then two saves at once.
  await database.query(
    `
      insert into sender_contacts (id, user_id, name, email)
      select gen_random_uuid()::text, $1, 'Bulk ' || n, 'bulk' || n || '@example.com'
      from generate_series(1, $2::int) as n
    `,
    [userId, MAX_ADDRESS_BOOK_CONTACTS - 1],
  );

  const results = await Promise.allSettled([
    createAddressBookContact(
      userId,
      { email: "last1@example.com", name: "Last 1" },
      database,
    ),
    createAddressBookContact(
      userId,
      { email: "last2@example.com", name: "Last 2" },
      database,
    ),
  ]);

  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );

  const refused = results.find((result) => result.status === "rejected");

  assert.ok(refused?.status === "rejected");
  assert.ok(refused.reason instanceof AddressBookError);
  assert.equal(refused.reason.statusCode, 409);
  assert.equal(
    (await listAddressBookContacts(userId, { limit: 1 }, database)).total,
    MAX_ADDRESS_BOOK_CONTACTS,
  );
});

test("contacts go when their account does", async () => {
  const userId = await createUser();

  await createAddressBookContact(
    userId,
    { email: "z@example.com", name: "Z" },
    database,
  );
  await database.query(`delete from public."user" where id = $1`, [userId]);

  const left = await database.query(
    `select 1 from sender_contacts where user_id = $1`,
    [userId],
  );

  assert.equal(left.rowCount, 0);
});
