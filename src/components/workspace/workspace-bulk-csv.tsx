"use client";

import { useId, useRef, type ChangeEvent } from "react";
import { Download } from "lucide-react";
import {
  bulkCsvBlank,
  bulkCsvColumns,
  readBulkCsv,
} from "@/lib/dual-tenant/bulk-csv";
import type { BulkRowInput } from "@/lib/dual-tenant/bulk-send-ui";

const labelClass = "block space-y-1.5 text-sm font-semibold text-(--secondary)";

/**
 * A blank CSV for one template's roles, and a picker that fills the bulk-send
 * fields from a completed one. The file is read on this device and dropped:
 * nothing is uploaded, kept or requested. Render it keyed by template.
 */
export function WorkspaceBulkCsv({
  roleNames,
  templateName,
  onRows,
  onProblem,
}: {
  roleNames: string[];
  templateName: string;
  onRows: (rows: BulkRowInput[], fileName: string) => void;
  onProblem: (problem: string) => void;
}) {
  const hintId = useId();
  const picks = useRef(0);
  const columns = bulkCsvColumns(roleNames.length);
  const stem =
    templateName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 40)
      .replace(/^-|-$/g, "") || "template";

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // Keep no reference to the file, and let the same file be chosen again.
    input.value = "";
    if (!file) return;
    const pick = ++picks.current;
    const result = await readBulkCsv(file, roleNames.length);
    // A later choice wins, and a template change has replaced this picker.
    if (pick !== picks.current || !input.isConnected) return;
    if ("problem" in result) onProblem(result.problem);
    else onRows(result.rows, file.name);
  }

  return (
    <details className="well p-4 text-sm sm:p-5">
      <summary className="cursor-pointer font-semibold">
        Fill from a CSV file
      </summary>
      <div className="mt-4 space-y-4">
        <dl className="grid gap-1.5">
          <div className="flex flex-wrap gap-x-2">
            <dt>
              <code>{columns[0]}</code>
            </dt>
            <dd className="text-(--secondary)">Agreement title</dd>
          </div>
          {roleNames.map((role, index) => (
            <div className="flex flex-wrap gap-x-2" key={index}>
              <dt>
                <code>{columns[index * 2 + 1]}</code>,{" "}
                <code>{columns[index * 2 + 2]}</code>
              </dt>
              <dd className="font-semibold">
                {index + 1}. {role}
              </dd>
            </div>
          ))}
        </dl>
        <a
          className="btn-quiet"
          download={`${stem}-bulk-send.csv`}
          href={`data:text/csv;charset=utf-8,${encodeURIComponent(bulkCsvBlank(roleNames.length))}`}
        >
          <Download aria-hidden="true" className="size-4" /> Download blank
          CSV
        </a>
        <label className={labelClass}>
          <span>Completed CSV</span>
          <input
            accept=".csv,text/csv"
            aria-describedby={hintId}
            className="field-input"
            onChange={(event) => void choose(event)}
            type="file"
          />
        </label>
        <p className="text-xs leading-5 text-(--tertiary)" id={hintId}>
          One row per agreement, 2 to 10, in the columns above. The file is
          read on this device and is not uploaded or saved. Filling replaces
          the agreements below.
        </p>
      </div>
    </details>
  );
}
