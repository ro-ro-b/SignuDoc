import { z } from "zod";

import { emailSchema, nameSchema, optionalTrimmedString } from "./common.ts";

/** One person the sender saved: what they type in the form. */
export const addressBookContactInputSchema = z.object({
  email: emailSchema,
  name: nameSchema,
  organization: z.preprocess(
    (value) =>
      typeof value === "string" && value.trim().length === 0 ? null : value,
    z.string().trim().min(1).max(120).nullable().optional(),
  ),
});

export const addressBookListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  search: optionalTrimmedString(160),
});

export type AddressBookContactInput = z.input<
  typeof addressBookContactInputSchema
>;

export type AddressBookContact = {
  createdAt: number;
  email: string;
  id: string;
  name: string;
  organization: string | null;
  updatedAt: number;
};

export type AddressBookPage = {
  contacts: AddressBookContact[];
  /** How many of the sender's contacts match, in all. */
  total: number;
};
