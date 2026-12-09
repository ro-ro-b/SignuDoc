import type { RateRule, ReviewBatch, ShipmentRow } from "./analysis.ts";

const effectiveFrom = "2026-11-01";
const reference = "Fictional Northline rate card, November 2026";

const baseRates: RateRule[] = [
  {
    lane: "Sydney–Brisbane",
    chargeType: "Base freight",
    amountCents: 31_500,
    effectiveFrom,
    reference,
  },
  {
    lane: "Melbourne–Adelaide",
    chargeType: "Base freight",
    amountCents: 29_500,
    effectiveFrom,
    reference,
  },
  {
    lane: "Brisbane–Cairns",
    chargeType: "Base freight",
    amountCents: 35_000,
    effectiveFrom,
    reference,
  },
];

const surcharge: RateRule = {
  lane: "Sydney–Melbourne",
  chargeType: "Rural surcharge",
  amountCents: 0,
  effectiveFrom,
  reference,
};

const exampleDisputes = [
  { rate: surcharge, difference: 9_200 },
  { rate: surcharge, difference: 9_200 },
  { rate: baseRates[0], difference: 23_600 },
  { rate: baseRates[0], difference: 22_800 },
  { rate: baseRates[1], difference: 21_400 },
  { rate: baseRates[1], difference: 20_800 },
  { rate: baseRates[2], difference: 19_800 },
  { rate: baseRates[2], difference: 19_200 },
];

export const northlineExample: ReviewBatch = {
  label: "Northline November freight review",
  carrier: "Northline (fictional)",
  source: "example",
  shipments: Array.from({ length: 200 }, (_, index): ShipmentRow => {
    const dispute = exampleDisputes[index];
    const rate = dispute?.rate ?? baseRates[index % baseRates.length];
    return {
      id: `EX-${String(index + 1).padStart(3, "0")}`,
      lane: rate.lane,
      shipmentDate: `2026-11-${String((index % 28) + 1).padStart(2, "0")}`,
      chargeType: rate.chargeType,
      billedCents: rate.amountCents + (dispute?.difference ?? 0),
    };
  }),
  rates: [...baseRates, surcharge],
};

export const northlineExampleRevision: RateRule = {
  ...surcharge,
  amountCents: 9_200,
  reference: "Fictional Northline rate amendment, November 2026",
};

function csvLine(fields: string[]): string {
  return fields
    .map((field) =>
      /[",\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field,
    )
    .join(",");
}

export const northlineExampleCsv = {
  shipmentsCsv: [
    "Shipment ID,Lane,Shipment date,Charge type,Billed amount",
    ...northlineExample.shipments.map((row) =>
      csvLine([
        row.id,
        row.lane,
        row.shipmentDate,
        row.chargeType,
        (row.billedCents / 100).toFixed(2),
      ]),
    ),
  ].join("\n"),
  ratesCsv: [
    "Lane,Charge type,Rate,Effective from,Reference",
    ...northlineExample.rates.map((rate) =>
      csvLine([
        rate.lane,
        rate.chargeType,
        (rate.amountCents / 100).toFixed(2),
        rate.effectiveFrom,
        rate.reference ?? "",
      ]),
    ),
  ].join("\n"),
};
