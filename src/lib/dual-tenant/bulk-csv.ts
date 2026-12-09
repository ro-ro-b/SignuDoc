// Browser-side CSV fill for the bulk-send form. The owner's file is read in
// memory on their device; nothing is uploaded, stored or requested. Imported
// values only fill the editable fields, so bulkPlanProblem and the server
// still check the plan they become.
import type { BulkRowInput } from "./bulk-send-ui.ts";

/** Ample for 10 agreements of 10 roles. A larger file is refused, never cut. */
export const BULK_CSV_MAX_BYTES = 64 * 1024;

const QUOTING =
  'Put quotes around the whole value and write each quote inside it twice ("").';

export type BulkCsvRead = { rows: BulkRowInput[] } | { problem: string };

type Line = { row: number; cells: string[] };

/** Header literals in the template's role order. Role labels never enter the file. */
export function bulkCsvColumns(roleCount: number): string[] {
  const columns = ["title"];
  for (let role = 1; role <= roleCount; role++)
    columns.push(`role_${role}_name`, `role_${role}_email`);
  return columns;
}

/** A blank file: the header after a byte order mark, so spreadsheets keep UTF-8. */
export function bulkCsvBlank(roleCount: number): string {
  return `\u{feff}${bulkCsvColumns(roleCount).join(",")}\r\n`;
}

/** Every agreement row in role order, or one located problem. A file is never partly used. */
export async function readBulkCsv(
  file: Blob,
  roleCount: number,
): Promise<BulkCsvRead> {
  if (!Number.isInteger(roleCount) || roleCount < 1 || roleCount > 10)
    return { problem: "This template's roles cannot be used." };
  if (file.size > BULK_CSV_MAX_BYTES)
    return {
      problem: `This file is ${kb(file.size)}; a bulk-send CSV can be at most ${kb(BULK_CSV_MAX_BYTES)}.`,
    };
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch {
    return { problem: "The file could not be read. Choose it again." };
  }
  let text: string;
  try {
    // Fatal, so another encoding is refused rather than garbled. A leading BOM is dropped.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return {
      problem:
        "This file is not UTF-8 text. Save it from your spreadsheet as CSV UTF-8, then choose it again.",
    };
  }
  return parse(text, roleCount);
}

function parse(text: string, roleCount: number): BulkCsvRead {
  const columns = bulkCsvColumns(roleCount);
  const at = (row: number, index: number) =>
    `Row ${row}, column ${index + 1}${index < columns.length ? ` (${columns[index]})` : ""}`;
  const lines = split(text, at);
  if (typeof lines === "string") return { problem: lines };
  // A row with no values, such as a spreadsheet's trailing ",,,,", is not an agreement.
  const [header, ...data] = lines.filter((line) =>
    line.cells.some((cell) => cell.trim()),
  );
  if (!header)
    return {
      problem:
        "This file is empty. Download the blank CSV and fill 2 to 10 rows, one per agreement.",
    };
  const problem = headerProblem(header, roleCount);
  if (problem) return { problem };
  for (const { row, cells } of data) {
    if (cells.length !== columns.length)
      return {
        problem: `Row ${row} has ${cells.length} columns; it needs ${columns.length}, like the header.${
          cells.length > columns.length
            ? " Put quotes around any value that contains a comma."
            : ""
        }`,
      };
    for (const [index, cell] of cells.entries()) {
      const value = cell.trim();
      const limit = limitOf(columns[index]);
      if (/[\u0000-\u001f\u007f]/.test(value))
        return {
          problem: `${at(row, index)} has a line break or control character; each value must be one line.`,
        };
      if (value.length > limit)
        return {
          problem: `${at(row, index)} has ${value.length} characters; the limit is ${limit}.`,
        };
    }
  }
  if (data.length < 2 || data.length > 10)
    return {
      problem:
        data.length > 10
          ? `This file has ${data.length} agreements; a batch takes at most 10. Split it into separate files.`
          : `Fill 2 to 10 rows under the header, one per agreement; this file has ${data.length}.`,
    };
  return {
    rows: data.map(({ cells }) => {
      const values = cells.map((cell) => cell.trim());
      return {
        title: values[0],
        guests: Array.from({ length: roleCount }, (_, role) => ({
          name: values[role * 2 + 1],
          email: values[role * 2 + 2],
        })),
      };
    }),
  };
}

/** RFC 4180 records numbered from 1; a quoted value may hold commas, quotes and line breaks. */
function split(
  text: string,
  at: (row: number, index: number) => string,
): Line[] | string {
  const lines: Line[] = [];
  let cells: string[] = [];
  let i = 0;
  for (;;) {
    const row = lines.length + 1;
    // Spaces around a value are trimmed anyway, so a quote may follow them.
    while (text[i] === " " || text[i] === "\t") i++;
    if (text[i] === '"') {
      let value = "";
      i += 1;
      for (;;) {
        const quote = text.indexOf('"', i);
        if (quote < 0)
          return `${at(row, cells.length)} opens a quote that is never closed. ${QUOTING}`;
        value += text.slice(i, quote);
        i = quote + 1;
        if (text[i] !== '"') break;
        value += '"';
        i += 1;
      }
      while (text[i] === " " || text[i] === "\t") i++;
      if (i < text.length && !",\r\n".includes(text[i]))
        return `${at(row, cells.length)} has text after its closing quote. ${QUOTING}`;
      cells.push(value);
    } else {
      const start = i;
      while (i < text.length && !",\r\n".includes(text[i])) i++;
      const value = text.slice(start, i);
      if (value.includes('"'))
        return `${at(row, cells.length)} has a quote inside a value that does not start with one. ${QUOTING}`;
      cells.push(value);
    }
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    lines.push({ row, cells });
    cells = [];
    // LF or CRLF; a final line break ends the file without adding a row.
    i += text.startsWith("\r\n", i) ? 2 : 1;
    if (i >= text.length) return lines;
  }
}

/** Only this template's literals, in order. A header for another role count says so. */
function headerProblem({ row, cells }: Line, roleCount: number): string | null {
  const columns = bulkCsvColumns(roleCount);
  const found = cells.map((cell) => cell.trim());
  const roles = (found.length - 1) / 2;
  if (
    roles !== roleCount &&
    Number.isInteger(roles) &&
    roles > 0 &&
    bulkCsvColumns(roles).every((name, index) => found[index] === name)
  )
    return `This CSV has columns for ${plural(roles)}, but the selected template has ${plural(roleCount)}. Download the blank CSV for this template.`;
  for (let index = 0; index < Math.max(found.length, columns.length); index++) {
    if (found[index] === columns[index]) continue;
    const seen =
      index >= found.length
        ? "missing"
        : found[index]
          ? `“${shown(found[index])}”`
          : "empty";
    return `Row ${row} (the header), column ${index + 1} ${
      index < columns.length
        ? `should be ${columns[index]} but is ${seen}`
        : `is extra (${seen})`
    }. Use the header from this template's blank CSV.`;
  }
  return null;
}

/** Each field's own limit: the form's maxLength and the plan schemas' maximum. */
function limitOf(column: string): number {
  if (column === "title") return 160;
  return column.endsWith("_name") ? 120 : 320;
}

/** A found value, short enough to quote back. */
function shown(value: string): string {
  const chars = Array.from(value);
  return chars.length > 40 ? `${chars.slice(0, 40).join("")}…` : value;
}

const plural = (roles: number) => `${roles} ${roles === 1 ? "role" : "roles"}`;

const kb = (bytes: number) => `${Math.ceil(bytes / 1024)} KB`;
