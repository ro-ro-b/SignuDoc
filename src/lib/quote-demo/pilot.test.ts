import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { PDFDocument } from "pdf-lib";
import {
  participants,
  readWorksheet,
  saveObservation,
  summarize,
  type Observation,
} from "./pilot.ts";

function localStorageFixture() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

const unaided: Observation = {
  outcome: "unaided",
  step: "",
  note: "",
  nextQuote: "",
};
const stopped: Observation = {
  outcome: "stopped",
  step: "verify",
  note: "",
  nextQuote: "",
};
const helped: Observation = {
  outcome: "helped",
  step: "workspace",
  note: "Needed a hint.",
  nextQuote: "",
};

test("a new observer profile opens five empty anonymous slots and reports a pending decision", () => {
  const storage = localStorageFixture();
  const sheet = readWorksheet(storage);
  assert.deepEqual(sheet, readWorksheet());
  assert.equal(sheet.length, 5);
  assert.ok(
    sheet.every(
      (row) =>
        row.outcome === "unobserved" &&
        !row.step &&
        !row.note &&
        !row.nextQuote,
    ),
  );
  assert.equal(storage.items.size, 0);
  assert.deepEqual(summarize(sheet), {
    unaided: 0,
    helped: 0,
    stopped: 0,
    observed: 0,
    decision: "pending",
  });
});

test("a closing answer stays with its participant and never counts as a session", () => {
  const storage = localStorageFixture();
  const empty = readWorksheet(storage);
  saveObservation(storage, 2, {
    ...empty[1],
    nextQuote: "A kitchen renovation",
  });
  const reopened = readWorksheet(storage);
  assert.deepEqual(
    reopened.map((row) => row.nextQuote),
    ["", "A kitchen renovation", "", "", ""],
  );
  assert.deepEqual(summarize(reopened), summarize(empty));

  saveObservation(storage, 2, { ...reopened[1], nextQuote: "" });
  assert.deepEqual(readWorksheet(storage), empty);
});

test("an earlier saved session keeps its result and starts with an empty closing answer", () => {
  const storage = localStorageFixture();
  storage.setItem(
    "signudoc.first-quote-pilot.v1.3",
    JSON.stringify({
      outcome: "helped",
      step: "workspace",
      note: "Needed a hint.",
    }),
  );
  const reopened = readWorksheet(storage);
  assert.deepEqual(reopened[2], helped);
  assert.equal(summarize(reopened).helped, 1);
});

test("reopening preserves each person's outcome, first difficulty and note across independent slot edits", () => {
  const storage = localStorageFixture();
  const tabOne = readWorksheet(storage);
  const tabTwo = readWorksheet(storage);
  saveObservation(storage, 1, { ...tabOne[0], ...helped });
  saveObservation(storage, 4, { ...tabTwo[3], ...stopped });
  const reopened = readWorksheet(storage);
  assert.deepEqual(reopened[0], helped);
  assert.deepEqual(reopened[3], stopped);
  assert.deepEqual(summarize(reopened), {
    unaided: 0,
    helped: 1,
    stopped: 1,
    observed: 2,
    decision: "pending",
  });
  saveObservation(storage, 1, unaided);
  assert.deepEqual(summarize(readWorksheet(storage)), {
    unaided: 1,
    helped: 0,
    stopped: 1,
    observed: 2,
    decision: "pending",
  });
  assert.deepEqual(readWorksheet(localStorageFixture()), readWorksheet());
});

test("an assisted completion or stop needs its observation point to count", () => {
  const storage = localStorageFixture();
  saveObservation(storage, 1, { ...helped, step: "" });
  saveObservation(storage, 2, { ...stopped, step: "" });
  assert.equal(summarize(readWorksheet(storage)).observed, 0);
  saveObservation(storage, 1, helped);
  saveObservation(storage, 2, stopped);
  const result = summarize(readWorksheet(storage));
  assert.equal(result.observed, 2);
  assert.equal(result.unaided, 0);
});

test("four early successes stay pending until the fifth observation is complete", () => {
  const storage = localStorageFixture();
  for (const participant of participants.slice(0, 4))
    saveObservation(storage, participant, unaided);
  assert.deepEqual(summarize(readWorksheet(storage)), {
    unaided: 4,
    helped: 0,
    stopped: 0,
    observed: 4,
    decision: "pending",
  });
  saveObservation(storage, 5, { ...helped, step: "" });
  assert.equal(summarize(readWorksheet(storage)).decision, "pending");
  saveObservation(storage, 5, helped);
  assert.deepEqual(summarize(readWorksheet(storage)), {
    unaided: 4,
    helped: 1,
    stopped: 0,
    observed: 5,
    decision: "widen",
  });
  saveObservation(storage, 5, unaided);
  assert.equal(summarize(readWorksheet(storage)).decision, "widen");
  saveObservation(storage, 3, stopped);
  saveObservation(storage, 4, helped);
  assert.deepEqual(summarize(readWorksheet(storage)), {
    unaided: 3,
    helped: 1,
    stopped: 1,
    observed: 5,
    decision: "retest",
  });
});

test("unreadable or unrecognised saved entries cannot create observed results", () => {
  const storage = localStorageFixture();
  saveObservation(storage, 1, unaided);
  saveObservation(storage, 2, stopped);
  saveObservation(storage, 3, helped);
  saveObservation(storage, 4, helped);
  const keys = [...storage.items.keys()];
  storage.setItem(keys[0], "{");
  storage.setItem(keys[1], JSON.stringify({ outcome: "other" }));
  storage.setItem(keys[2], JSON.stringify({ ...helped, step: "other" }));
  const reopened = readWorksheet(storage);
  assert.deepEqual(reopened[3], helped);
  assert.equal(summarize(reopened).observed, 1);
});

test("the downloadable file is the reviewed unsigned fictional QS-1048", async () => {
  const file = await readFile(
    new URL(
      "../../../public/quote-demo/first-quote-QS-1048-unsigned.pdf",
      import.meta.url,
    ),
  );
  assert.equal(
    createHash("sha256").update(file).digest("hex"),
    "d75be5eab2aad565246bf6908281a95d0412163e80911a5245f781a3b115c9bf",
  );
  const pdf = await PDFDocument.load(file);
  assert.equal(pdf.getPageCount(), 1);
  assert.equal(pdf.getAuthor(), "Wattle Studio (fictional)");
  assert.equal(
    pdf.getSubject(),
    "Unsigned fictional service quote for Banksia Goods",
  );
  assert.equal(pdf.getForm().getFields().length, 0);
});
