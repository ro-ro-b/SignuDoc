export type Clause = { title: string; text: string };
export const workOrderTerms: Clause[] = [
  {
    title: "Scope of work",
    text: "Prepare a written summary of the agreed project requirements.",
  },
  {
    title: "Delivery",
    text: "Deliver the summary within ten business days of receiving the project brief.",
  },
  {
    title: "Fees",
    text: "Confirm the fixed fee in writing before work begins.",
  },
];

/** Match unchanged clauses in order before pairing edits. An insertion or
 * deletion leaves later clauses aligned with their exact prior text. */
export function compareClauses(before: Clause[], after: Clause[]) {
  type Row = { before: Clause | undefined; after: Clause | undefined };
  const rows: Row[] = [];
  const equal = (a: Clause, b: Clause) =>
    a.title === b.title && a.text === b.text;
  const lengths = Array.from({ length: before.length + 1 }, () =>
    Array<number>(after.length + 1).fill(0),
  );
  for (let i = before.length - 1; i >= 0; i--)
    for (let j = after.length - 1; j >= 0; j--) {
      lengths[i]![j] = equal(before[i]!, after[j]!)
        ? 1 + lengths[i + 1]![j + 1]!
        : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    }
  let i = 0,
    j = 0,
    oldStart = 0,
    newStart = 0;
  function changedUntil(oldEnd: number, newEnd: number) {
    for (let k = 0; k < Math.max(oldEnd - oldStart, newEnd - newStart); k++) {
      rows.push({
        before: oldStart + k < oldEnd ? before[oldStart + k] : undefined,
        after: newStart + k < newEnd ? after[newStart + k] : undefined,
      });
    }
  }
  while (i < before.length && j < after.length) {
    if (equal(before[i]!, after[j]!)) {
      changedUntil(i, j);
      rows.push({ before: before[i], after: after[j] });
      oldStart = ++i;
      newStart = ++j;
    } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) i++;
    else j++;
  }
  changedUntil(before.length, after.length);
  return rows;
}
