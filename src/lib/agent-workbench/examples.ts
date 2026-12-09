import type { WorkFact, WorkPlan } from "./model.ts";

export const workExamples: {
  id: string;
  title: string;
  description: string;
  plan: WorkPlan;
  facts: WorkFact[];
}[] = [
  {
    id: "supplier-quote",
    title: "Supplier quote",
    description:
      "Fictional quote for display cabinets. Check the quoted cost, delivery date, warranty and scope against a buyer’s requirements.",
    plan: {
      name: "Display cabinet quote",
      question:
        "Does the quote satisfy the requirements for the library refit?",
      checks: [
        {
          id: "quote-total",
          label: "Total including tax",
          kind: "at_most",
          expected: "7500.00",
          unit: "AUD",
        },
        {
          id: "delivery-date",
          label: "Delivery date",
          kind: "on_or_before",
          expected: "2027-02-12",
        },
        {
          id: "warranty",
          label: "Warranty",
          kind: "at_least",
          expected: "12",
          unit: "months",
        },
        {
          id: "installation-scope",
          label: "Installation",
          kind: "equals",
          expected: "Included",
        },
      ],
    },
    facts: [
      {
        checkId: "quote-total",
        value: "7280.00",
        source: "Sample quote CAB-117 rev 2, p. 2, Total including tax",
      },
      {
        checkId: "delivery-date",
        value: "2027-02-19",
        source: "Sample quote CAB-117 rev 2, p. 1, Delivery window",
      },
      {
        checkId: "warranty",
        value: "18",
        source: "Sample quote CAB-117 rev 2, p. 3, Warranty",
      },
      {
        checkId: "installation-scope",
        value: "Included",
        source: "Sample quote CAB-117 rev 2, p. 2, Line item 4",
      },
    ],
  },
  {
    id: "release-readiness",
    title: "Release readiness",
    description:
      "Fictional software release. Compare the build results with release criteria and see which recovery evidence is still needed.",
    plan: {
      name: "Fern 2.4 release review",
      question: "Does the available evidence satisfy the release checklist?",
      checks: [
        {
          id: "test-rate",
          label: "Smoke test pass rate",
          kind: "at_least",
          expected: "100",
          unit: "%",
        },
        {
          id: "open-defects",
          label: "Open critical defects",
          kind: "at_most",
          expected: "0",
        },
        {
          id: "staging-build",
          label: "Build tested in staging",
          kind: "equals",
          expected: "Fern 2.4.0 build 217",
        },
        {
          id: "rollback",
          label: "Rollback rehearsal record",
          kind: "present",
        },
      ],
    },
    facts: [
      {
        checkId: "test-rate",
        value: "100",
        source: "Sample pipeline run 217, Smoke tests summary, 36 of 36 passed",
      },
      {
        checkId: "open-defects",
        value: "0",
        source: "Sample release triage report 217, Critical column, Open row",
      },
      {
        checkId: "staging-build",
        value: "Fern 2.4.0 build 217",
        source: "Sample staging test report, build manifest",
      },
      { checkId: "rollback", value: "Rehearsal completed", source: "" },
    ],
  },
  {
    id: "research-review",
    title: "Research evidence review",
    description:
      "Fictional research brief. Check whether a recommendation has enough observations, acknowledges its limits and cites the measurement method.",
    plan: {
      name: "Library hours recommendation",
      question:
        "Does the evidence support including this finding in the brief?",
      checks: [
        {
          id: "observation-period",
          label: "Completed observation days",
          kind: "at_least",
          expected: "10",
          unit: "days",
        },
        {
          id: "method-note",
          label: "Measurement method",
          kind: "present",
        },
        {
          id: "limits",
          label: "Limitations section",
          kind: "equals",
          expected: "Included",
        },
      ],
    },
    facts: [
      {
        checkId: "observation-period",
        value: "12",
        source: "Sample footfall register, rows 2–13",
      },
      {
        checkId: "method-note",
        value: "Counted entries at both doors during weekday opening hours",
        source: "Sample field protocol, p. 1, Counting method",
      },
      {
        checkId: "limits",
        value: "Included",
        source: "Sample library hours brief v3, section 5, Limitations",
      },
    ],
  },
];
