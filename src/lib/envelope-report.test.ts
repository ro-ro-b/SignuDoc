import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildReportFileName,
  buildReportQueryString,
  DEFAULT_REPORT_FILTERS,
  describeRelativeTime,
  hasActiveReportFilters,
  parseEnvelopeReportFilters,
} from "./envelope-report.ts";

test("filters come from the address bar and anything odd falls back", () => {
  assert.deepEqual(parseEnvelopeReportFilters({}), DEFAULT_REPORT_FILTERS);
  assert.deepEqual(DEFAULT_REPORT_FILTERS, {
    deadline: "any",
    page: 1,
    pageSize: 25,
    recipient: "",
    status: "all",
    title: "",
  });

  const parsed = parseEnvelopeReportFilters(
    new URLSearchParams(
      "status=waiting&deadline=next_7_days&recipient=%20Riley%00%20&title=NDA&page=3&pageSize=50",
    ),
  );

  assert.deepEqual(parsed, {
    deadline: "next_7_days",
    page: 3,
    pageSize: 50,
    recipient: "Riley",
    status: "waiting",
    title: "NDA",
  });

  assert.deepEqual(
    parseEnvelopeReportFilters({
      deadline: "tomorrow",
      page: "-4",
      pageSize: "1000",
      recipient: ["first", "second"],
      status: "sent'; drop table envelopes; --",
      title: "x".repeat(500),
    }),
    {
      deadline: "any",
      page: 1,
      pageSize: 25,
      recipient: "first",
      status: "all",
      title: "x".repeat(160),
    },
  );
});

test("links carry only what differs from the defaults", () => {
  assert.equal(buildReportQueryString(DEFAULT_REPORT_FILTERS), "");
  assert.equal(
    buildReportQueryString(DEFAULT_REPORT_FILTERS, {
      page: 2,
      recipient: "a&b",
      status: "expired",
    }),
    "?status=expired&recipient=a%26b&page=2",
  );
  assert.equal(hasActiveReportFilters(DEFAULT_REPORT_FILTERS), false);
  assert.equal(
    hasActiveReportFilters({ ...DEFAULT_REPORT_FILTERS, title: "x" }),
    true,
  );
  // The page number alone is not a filter.
  assert.equal(
    hasActiveReportFilters({ ...DEFAULT_REPORT_FILTERS, page: 4 }),
    false,
  );
});

test("deadlines read as a person would say them", () => {
  const now = 1_800_000_000;

  assert.equal(describeRelativeTime(now + 3 * 86_400 + 10, now), "in 3 days");
  assert.equal(describeRelativeTime(now + 86_400, now), "in 1 day");
  assert.equal(describeRelativeTime(now + 5 * 3600, now), "in 5 hours");
  assert.equal(describeRelativeTime(now + 600, now), "in less than an hour");
  assert.equal(describeRelativeTime(now - 2 * 86_400, now), "2 days ago");
  assert.equal(
    buildReportFileName(now),
    "envelope-status-report-2027-01-15.csv",
  );
});
