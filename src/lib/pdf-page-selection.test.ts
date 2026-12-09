import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describePageSpan,
  formatPageSelection,
  isEveryPageInOrder,
  MAX_PAGE_SELECTION_LENGTH,
  parsePageSelection,
} from "./pdf-page-selection.ts";

function pages(text: string, pageCount: number): number[] {
  const result = parsePageSelection(text, pageCount);

  assert.equal(result.ok, true, result.ok ? "" : result.message);

  return result.ok ? result.pages : [];
}

function problem(text: string, pageCount: number): string {
  const result = parsePageSelection(text, pageCount);

  assert.equal(result.ok, false);

  return result.ok ? "" : result.message;
}

test("an empty selection, or 'all', is every page in order", () => {
  assert.deepEqual(pages("", 3), [1, 2, 3]);
  assert.deepEqual(pages("   ", 2), [1, 2]);
  assert.deepEqual(pages("All", 2), [1, 2]);
});

test("pages and ranges come out in the order written", () => {
  assert.deepEqual(pages("1-3, 5", 6), [1, 2, 3, 5]);
  assert.deepEqual(pages("5, 1-3", 6), [5, 1, 2, 3]);
  assert.deepEqual(pages("4-2", 6), [4, 3, 2]);
  // En dash from a word processor, and semicolons, are read too.
  assert.deepEqual(pages("1–2; 6", 6), [1, 2, 6]);
});

test("a page outside the document, a repeat or nonsense is refused with a reason", () => {
  assert.match(problem("7", 6), /Page 7 is not in this PDF, which has 6 pages/);
  assert.match(problem("0", 6), /Page 0 is not in this PDF/);
  assert.match(problem("1-3, 2", 6), /Page 2 is listed more than once/);
  assert.match(problem("one", 6), /"one" is not a page or a range/);
  assert.match(problem("1-", 6), /is not a page or a range/);
  assert.match(problem("1", 0), /no pages/);
  assert.match(problem("1,".repeat(MAX_PAGE_SELECTION_LENGTH), 6), /too long/);
});

test("a list of pages is written back in its shortest form", () => {
  assert.equal(formatPageSelection([1, 2, 3, 5]), "1-3, 5");
  assert.equal(formatPageSelection([5, 4, 3, 1]), "5-3, 1");
  assert.equal(formatPageSelection([2]), "2");
  assert.equal(formatPageSelection([1, 2]), "1-2");
  assert.equal(formatPageSelection([1, 3, 5]), "1, 3, 5");

  // What is written reads back as the same pages.
  for (const list of [[1, 2, 3, 5], [5, 4, 3, 1], [9, 1, 2, 8, 7], [3]]) {
    assert.deepEqual(pages(formatPageSelection(list), 9), list);
  }
});

test("only every page in its own order counts as the whole document", () => {
  assert.equal(isEveryPageInOrder([1, 2, 3], 3), true);
  assert.equal(isEveryPageInOrder([1, 3, 2], 3), false);
  assert.equal(isEveryPageInOrder([1, 2], 3), false);
  assert.equal(describePageSpan(4, 4), "page 4");
  assert.equal(describePageSpan(4, 6), "pages 4–6");
});
