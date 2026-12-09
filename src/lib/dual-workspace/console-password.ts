// Dual Console counts Unicode characters for the minimum and UTF-8 bytes
// for the maximum. Preserve the exact password, including whitespace.
export function consolePasswordProblem(value: unknown): string | null {
  if (typeof value !== "string" || [...value].length < 8) {
    return "Use at least 8 characters for your Dual Console password.";
  }
  if (new TextEncoder().encode(value).byteLength > 72) {
    return "Dual accepts up to 72 bytes. Shorten your password, especially if it contains emoji.";
  }
  return null;
}
