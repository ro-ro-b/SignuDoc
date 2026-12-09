// How the roles of an agreement template (src/lib/dual-tenant/templates.ts)
// are called unless the sender labels them, by their place in the signing
// order. Plain data, so the workspace's pages and the server say the same.

/** The places of the signing order, from the first to the tenth. */
export const SIGNING_ORDINALS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
] as const;

/** "First", "Second" and so on: the place at `index` (from 0). */
export function signingPlace(index: number): string {
  const ordinal = SIGNING_ORDINALS[index];

  if (!ordinal) {
    throw new RangeError(`No signing place ${String(index + 1)}.`);
  }

  return `${ordinal[0]!.toUpperCase()}${ordinal.slice(1)}`;
}

/** "First signer", "Second signer" and so on: the role at `index` (from 0). */
export function defaultTemplateRoleName(index: number): string {
  return `${signingPlace(index)} signer`;
}

/** The default labels of `count` roles, in signing order. */
export function defaultTemplateRoleNames(count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    defaultTemplateRoleName(index),
  );
}
