import {
  planOutcomeGoal,
  type OutcomeInput,
  type OutcomeSource,
} from "./analysis.ts";

const harbourLoftQuote: OutcomeSource = {
  id: "harbour-loft-quote",
  name: "Harbour Loft venue quote",
  optionId: "harbour-loft",
  content: [
    "Harbour Loft • fictional venue quote",
    "The main hall seats 120 people.",
    "Availability: 12 December 2026, afternoon",
    "Cost: 1,200 AUD",
  ].join("\n"),
};

export const venueRevisedSource: OutcomeSource = {
  ...harbourLoftQuote,
  content: [
    "Harbour Loft • fictional venue quote",
    "The main hall seats 90 people.",
    "Availability: 12 December 2026, afternoon",
    "Cost: 1,200 AUD",
    "Revised capacity reflects the seated room layout.",
  ].join("\n"),
};

const venueGoal = planOutcomeGoal(
  "Book a venue for 120 people for our community briefing with a budget of AUD 2,200.",
);

export const venueOutcomeExample: OutcomeInput = {
  ...venueGoal,
  deliverable:
    "Prepare a booking enquiry for 12 December 2026 in the afternoon with a seated presentation layout.",
  criteria: [
    ...venueGoal.criteria,
    {
      id: "availability",
      label: "Availability",
      operator: "equals",
      target: "12 December 2026, afternoon",
      required: true,
    },
    {
      id: "preferred-price",
      label: "Cost",
      operator: "at_most",
      target: "1,800",
      unit: "AUD",
      required: false,
    },
    {
      id: "lowest-price-band",
      label: "Cost",
      operator: "at_most",
      target: "1,400",
      unit: "AUD",
      required: false,
    },
  ],
  options: [
    { id: "harbour-loft", name: "Harbour Loft" },
    { id: "banksia-hall", name: "Banksia Hall" },
    { id: "paperbark-centre", name: "Paperbark Centre" },
  ],
  sources: [
    harbourLoftQuote,
    {
      id: "banksia-hall-quote",
      name: "Banksia Hall venue quote",
      optionId: "banksia-hall",
      content: [
        "Banksia Hall • fictional venue quote",
        "Capacity: 125 people",
        "Availability: 12 December 2026, afternoon",
        "Cost: 1,550 AUD",
      ].join("\n"),
    },
    {
      id: "paperbark-centre-quote",
      name: "Paperbark Centre venue quote",
      optionId: "paperbark-centre",
      content: [
        "Paperbark Centre • fictional venue quote",
        "Capacity: 130 people",
        "Availability: 12 December 2026, afternoon",
        "Cost: 1,950 AUD",
      ].join("\n"),
    },
  ],
};

export const publishingOutcomeExample: OutcomeInput = {
  ...planOutcomeGoal("Publish a portrait with the staff newsletter profile."),
  deliverable:
    "Prepare a publishing clearance request for the internal newsletter.",
  criteria: [
    {
      id: "rights-status",
      label: "Rights status",
      operator: "equals",
      target: "cleared",
      required: true,
    },
    {
      id: "image-width",
      label: "Image width",
      operator: "at_least",
      target: "1200",
      unit: "px",
      required: true,
    },
  ],
  options: [
    { id: "editorial-portrait", name: "Editorial portrait" },
    { id: "archive-photo", name: "Archive photo" },
  ],
  sources: [
    {
      id: "editorial-portrait-register",
      name: "Editorial portrait rights register",
      optionId: "editorial-portrait",
      content: [
        "Fictional staff newsletter rights register",
        "The rights desk records this review as cleared.",
        "Image width: 1,800 px",
      ].join("\n"),
      facts: [
        {
          criterionId: "rights-status",
          value: "cleared",
          excerpt: "The rights desk records this review as cleared.",
          line: 2,
        },
      ],
    },
    {
      id: "archive-photo-register",
      name: "Archive photo rights register",
      optionId: "archive-photo",
      content: [
        "Fictional staff newsletter rights register",
        "Rights status: pending",
        "Image width: 2,400 px",
      ].join("\n"),
    },
  ],
};
