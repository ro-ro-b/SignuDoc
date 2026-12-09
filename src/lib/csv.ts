// CSV for people to open in a spreadsheet. Every cell is text the
// spreadsheet must show, never run: a cell that a spreadsheet would take as
// a formula gets a leading apostrophe (the OWASP advice for CSV injection).
// Leading spaces and the full-width forms of the formula characters are
// caught too, since some spreadsheets read past or fold them.

const FORMULA_START =
  /^[\s\u00a0\u3000]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r\n]/;

/** Starts a file so that Excel reads it as UTF-8. */
export const CSV_BYTE_ORDER_MARK = "\ufeff";

export function csvCell(value: unknown): string {
  let text =
    value === null || value === undefined
      ? ""
      : typeof value === "object"
        ? JSON.stringify(value)
        : String(value);

  // A NUL cuts some readers off mid-file.
  text = text.replaceAll("\u0000", "");

  if (FORMULA_START.test(text)) {
    text = `'${text}`;
  }

  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One line of a CSV file, ending in CRLF as RFC 4180 has it. */
export function csvLine(cells: readonly unknown[]): string {
  return `${cells.map(csvCell).join(",")}\r\n`;
}
