"use client";

import type {
  AddressBookContact,
  AddressBookPage,
} from "@/lib/schemas/address-book";

// The browser's side of the address book API. Every call is a same-origin
// JSON request, which is what the routes accept for changes.

export class AddressBookRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "AddressBookRequestError";
    this.status = status;
  }
}

const GENERIC_ERROR = "Something went wrong. Please try again.";

async function readJson<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as
    (T & { error?: string }) | null;

  if (!response.ok || !payload) {
    throw new AddressBookRequestError(
      (payload && typeof payload.error === "string" && payload.error) ||
        GENERIC_ERROR,
      response.status,
    );
  }

  return payload;
}

export async function fetchAddressBook(
  input: { limit?: number; offset?: number; search?: string },
  signal?: AbortSignal,
): Promise<AddressBookPage> {
  const params = new URLSearchParams();

  if (input.search?.trim()) params.set("search", input.search.trim());
  if (input.limit) params.set("limit", String(input.limit));
  if (input.offset) params.set("offset", String(input.offset));

  const response = await fetch(`/api/address-book?${params.toString()}`, {
    cache: "no-store",
    signal,
  });

  return readJson<AddressBookPage>(response);
}

export type ContactDraft = {
  email: string;
  name: string;
  organization?: string | null;
};

export async function saveContact(
  draft: ContactDraft,
): Promise<AddressBookContact> {
  const response = await fetch("/api/address-book", {
    body: JSON.stringify(draft),
    headers: { "content-type": "application/json" },
    method: "POST",
  });

  return (await readJson<{ contact: AddressBookContact }>(response)).contact;
}

export async function updateContact(
  id: string,
  draft: ContactDraft,
): Promise<AddressBookContact> {
  const response = await fetch(`/api/address-book/${encodeURIComponent(id)}`, {
    body: JSON.stringify(draft),
    headers: { "content-type": "application/json" },
    method: "PATCH",
  });

  return (await readJson<{ contact: AddressBookContact }>(response)).contact;
}

export async function deleteContact(id: string): Promise<void> {
  const response = await fetch(`/api/address-book/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });

  await readJson<{ deletedContactId: string }>(response);
}
