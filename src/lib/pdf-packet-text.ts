// Text that came from the sender's browser (file names, the names given to
// documents) as it may appear in a page, a timeline or a PDF, and the name
// given to a combined file. Free of dependencies, so a page can use it
// without loading pdf-lib or zod.

/** Without control characters or the bidirectional ones that disguise names. */
export function cleanPacketText(value: string): string {
  return value
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();
}

/** A name to give the combined file: "Agreement + Appendix A.pdf". */
export function buildPacketFileName(names: readonly string[]): string {
  const cleaned = names
    .map((name) =>
      cleanPacketText(name)
        .replace(/\.pdf$/i, "")
        .replace(/[\\/:*?"<>|]+/g, "-")
        .trim(),
    )
    .filter((name) => name.length > 0);
  const [first, second] = cleaned;
  let stem =
    cleaned.length === 0
      ? "Combined document"
      : cleaned.length === 1
        ? `${first!} (selected pages)`
        : cleaned.length === 2
          ? `${first!} + ${second!}`
          : `${first!} + ${String(cleaned.length - 1)} more`;

  if (stem.length > 120) {
    stem = `${stem.slice(0, 119).trimEnd()}…`;
  }

  return `${stem}.pdf`;
}
