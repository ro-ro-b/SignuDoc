import assert from "node:assert/strict";
import { test } from "node:test";
import { BULK_CSV_MAX_BYTES, bulkCsvBlank, readBulkCsv } from "./bulk-csv.ts";

const header = bulkCsvBlank(2);
const rowA = "Lease A,Ada,ada@example.test,Ben,ben@example.test\r\n";
const rowB = "Lease B,Cy,cy@example.test,Dee,dee@example.test\r\n";
const file = (...parts: BlobPart[]) => new Blob(parts);

async function problem(csv: Blob, roleCount = 2): Promise<string> {
  const result = await readBulkCsv(csv, roleCount);
  assert.ok("problem" in result, "the file should be refused");
  return result.problem;
}

test("CSV fill reads RFC 4180 quotes, a BOM and LF or CRLF into the template's role order", async () => {
  assert.equal(
    header,
    "﻿title,role_1_name,role_1_email,role_2_name,role_2_email\r\n",
  );
  assert.deepEqual(
    await readBulkCsv(
      file(
        header,
        '"Lease, ""Unit 4""",Zoë,ada@example.test, "Ben" ,ben@example.test\r\n',
        ",,,,\n",
        'Lease B,"Cy",cy@example.test,Dee,dee@example.test\n\n',
      ),
      2,
    ),
    {
      rows: [
        {
          title: 'Lease, "Unit 4"',
          guests: [
            { name: "Zoë", email: "ada@example.test" },
            { name: "Ben", email: "ben@example.test" },
          ],
        },
        {
          title: "Lease B",
          guests: [
            { name: "Cy", email: "cy@example.test" },
            { name: "Dee", email: "dee@example.test" },
          ],
        },
      ],
    },
  );
  // A quoted line break parses, but a one-line field cannot hold it.
  assert.match(
    await problem(
      file(header, '"Lease\r\nA",Ada,ada@example.test,Ben,ben@example.test\r\n'),
    ),
    /^Row 2, column 1 \(title\) has a line break/,
  );
  // Rows count records, not physical lines.
  assert.match(
    await problem(
      file(header, '"Lease\nA",Ada,a@example.test,Ben,b@example.test\n', 'Lease "B"'),
    ),
    /^Row 3, column 1 \(title\) has a quote inside a value/,
  );
  assert.match(
    await problem(file(header, rowA, '"Lease B,Cy,cy@example.test\r\n')),
    /^Row 3, column 1 \(title\) opens a quote that is never closed/,
  );
  assert.match(
    await problem(file(header, rowA, '"Lease" B,Cy,cy@example.test\r\n')),
    /^Row 3, column 1 \(title\) has text after its closing quote/,
  );
  assert.match(
    await problem(file(header, "Lease A,Zo", new Uint8Array([0xeb]), rowB)),
    /not UTF-8/,
  );
});

test("CSV fill refuses files outside the batch bounds instead of truncating them", async () => {
  assert.match(await problem(file(header, rowA)), /2 to 10 rows.*has 1\.$/);
  const eleven = Array.from({ length: 11 }, (_, row) =>
    rowA.replace("Lease A", `Lease ${row + 1}`),
  );
  assert.match(
    await problem(file(header, ...eleven)),
    /has 11 agreements; a batch takes at most 10/,
  );
  assert.match(
    await problem(file("x".repeat(BULK_CSV_MAX_BYTES + 1))),
    /at most 64 KB/,
  );
  assert.match(
    await problem(file(header, rowA.replace("Lease A", "T".repeat(161)), rowB)),
    /^Row 2, column 1 \(title\) has 161 characters; the limit is 160\.$/,
  );
  assert.match(
    await problem(file(header, rowA, rowB.replace("Cy", "N".repeat(121)))),
    /^Row 3, column 2 \(role_1_name\) has 121 characters; the limit is 120\.$/,
  );
  assert.match(
    await problem(file(header, rowA, rowB.replace("Cy", "Cy, Jr."))),
    /^Row 3 has 6 columns; it needs 5.*quotes/,
  );
  for (const roleCount of [0, 11])
    assert.match(
      await problem(file(header, rowA, rowB), roleCount),
      /roles cannot be used/,
    );
  const tenByTen = Array.from(
    { length: 10 },
    (_, row) =>
      [
        `Lease ${row + 1}`,
        ...Array.from({ length: 10 }, (_, role) => [
          `Guest ${role + 1}`,
          `guest${role + 1}@example.test`,
        ]).flat(),
      ].join(",") + "\r\n",
  );
  const largest = await readBulkCsv(file(bulkCsvBlank(10), ...tenByTen), 10);
  assert.ok("rows" in largest);
  assert.equal(largest.rows.length, 10);
  assert.deepEqual(largest.rows[9].guests[9], {
    name: "Guest 10",
    email: "guest10@example.test",
  });
});

test("CSV header must be the selected template's literals, so a file for other roles is refused", async () => {
  const threeRoles = rowA.replace("\r\n", ",Eve,eve@example.test\r\n");
  assert.match(
    await problem(file(bulkCsvBlank(3), threeRoles, threeRoles)),
    /columns for 3 roles, but the selected template has 2 roles/,
  );
  assert.match(
    await problem(
      file(bulkCsvBlank(1), "Lease A,Ada,ada@example.test\r\n", rowB),
    ),
    /columns for 1 role, but the selected template has 2 roles/,
  );
  assert.match(
    await problem(
      file(
        "title,Buyer name,Buyer email,Seller name,Seller email\r\n",
        rowA,
        rowB,
      ),
    ),
    /^Row 1 \(the header\), column 2 should be role_1_name but is “Buyer name”/,
  );
  assert.match(
    await problem(file(rowA, rowB, rowA)),
    /^Row 1 \(the header\), column 1 should be title but is “Lease A”/,
  );
  assert.match(
    await problem(file(header.replace("\r\n", ",notes\r\n"), rowA, rowB)),
    /^Row 1 \(the header\), column 6 is extra \(“notes”\)/,
  );
});
