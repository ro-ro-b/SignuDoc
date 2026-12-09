export type ShipmentRow = {
  id: string;
  lane: string;
  shipmentDate: string;
  chargeType: string;
  billedCents: number;
};

export type RateRule = {
  lane: string;
  chargeType: string;
  amountCents: number;
  effectiveFrom: string;
  reference?: string;
};

export type ReviewBatch = {
  label: string;
  carrier: string;
  source: "imported" | "example";
  shipments: ShipmentRow[];
  rates: RateRule[];
};

type MatchedRow = ShipmentRow & {
  expectedCents: number;
  disputeCents: number;
  rate: RateRule;
};

type RateAssumption = {
  rate: RateRule;
  disputeCents: number;
  shipmentCount: number;
  evidenceNeeded: string;
};

export type ReviewAnalysis = {
  shipmentCount: number;
  chargeCount: number;
  matchedRows: MatchedRow[];
  disputedShipmentCount: number;
  disputeCents: number;
  disputedRows: MatchedRow[];
  unratedRows: ShipmentRow[];
  highestImpactAssumption: RateAssumption | null;
};

export type RatePreview = {
  current: ReviewAnalysis;
  preview: ReviewAnalysis;
  affectedRows: (ShipmentRow & {
    currentExpectedCents: number | null;
    previewExpectedCents: number | null;
    currentDisputeCents: number | null;
    previewDisputeCents: number | null;
  })[];
  disputeDeltaCents: number;
  estimatedEffectCents: number;
};

const maxRows = 5_000;
const maxCsvLength = 400_000;
const maxAmountCents = Math.floor(Number.MAX_SAFE_INTEGER / maxRows);

const wholeDollars = new Intl.NumberFormat("en-AU");

export class ReviewValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewValidationError";
  }
}

export function formatReviewCurrency(cents: number): string {
  const amount = Math.abs(cents);
  const fraction = amount % 100;
  const dollars = (amount - fraction) / 100;
  return `${cents < 0 ? "-" : ""}A$${wholeDollars.format(dollars)}.${String(fraction).padStart(2, "0")}`;
}

function asRecord(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ReviewValidationError(`${context} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function asText(value: unknown, field: string, limit = 160): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > limit
  ) {
    throw new ReviewValidationError(
      `${field} must contain 1 to ${limit} characters.`,
    );
  }
  const cleaned = value.trim();
  if (/[\r\n\t]/.test(cleaned) || cleaned.includes("\0")) {
    throw new ReviewValidationError(`${field} must be on one line.`);
  }
  return cleaned;
}

function asDate(value: unknown, field: string): string {
  if (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !value.startsWith("0000")
  ) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (
      !Number.isNaN(date.getTime()) &&
      date.toISOString().slice(0, 10) === value
    )
      return value;
  }
  throw new ReviewValidationError(
    `${field} must be a valid date written as YYYY-MM-DD.`,
  );
}

function asCents(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > maxAmountCents
  ) {
    throw new ReviewValidationError(
      `${field} must be a non-negative amount in whole cents within the supported range.`,
    );
  }
  return value;
}

function asDollars(value: string, field: string): number {
  const match =
    /^(?:AUD\s*|A\$\s*|\$\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/i.exec(
      value,
    );
  if (!match)
    throw new ReviewValidationError(
      `${field} must be an AUD amount such as 92.00.`,
    );
  const dollars = Number(match[1].replaceAll(",", ""));
  const cents = Number((match[2] ?? "").padEnd(2, "0"));
  return asCents(dollars * 100 + cents, field);
}

function asRows(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxRows) {
    throw new ReviewValidationError(
      `${field} must contain 1 to ${maxRows.toLocaleString("en-AU")} rows.`,
    );
  }
  return value;
}

function matchingKey(lane: string, chargeType: string): string {
  return JSON.stringify([lane.toLowerCase(), chargeType.toLowerCase()]);
}

function datedRateKey(rate: RateRule): string {
  return `${matchingKey(rate.lane, rate.chargeType)}:${rate.effectiveFrom}`;
}

function shipmentKey(row: ShipmentRow): string {
  return JSON.stringify([row.id, row.chargeType.toLowerCase()]);
}

function parseRateRule(value: unknown, context: string): RateRule {
  const rate = asRecord(value, context);
  const reference =
    rate.reference === undefined || rate.reference === ""
      ? undefined
      : asText(rate.reference, `${context} reference`, 500);

  return {
    lane: asText(rate.lane, `${context} lane`),
    chargeType: asText(rate.chargeType, `${context} charge type`),
    amountCents: asCents(rate.amountCents, `${context} rate`),
    effectiveFrom: asDate(rate.effectiveFrom, `${context} effective date`),
    ...(reference === undefined ? {} : { reference }),
  };
}

export function validateRateRule(value: unknown): RateRule {
  return parseRateRule(value, "Rate rule");
}

export function validateReviewBatch(value: unknown): ReviewBatch {
  const batch = asRecord(value, "Review batch");
  if (batch.source !== "imported" && batch.source !== "example") {
    throw new ReviewValidationError(
      "Review batch must identify whether it uses imported or example data.",
    );
  }
  const label = asText(batch.label, "Batch label");
  const carrier = asText(batch.carrier, "Carrier");
  const shipmentKeys = new Set<string>();
  const shipmentIdentity = new Map<string, string>();
  const shipments = asRows(batch.shipments, "Shipments").map((value, index) => {
    const context = `Shipment row ${index + 1}`;
    const row = asRecord(value, context);
    const shipment = {
      id: asText(row.id, `${context} ID`),
      lane: asText(row.lane, `${context} lane`),
      shipmentDate: asDate(row.shipmentDate, `${context} date`),
      chargeType: asText(row.chargeType, `${context} charge type`),
      billedCents: asCents(row.billedCents, `${context} billed amount`),
    };
    const key = shipmentKey(shipment);
    if (shipmentKeys.has(key))
      throw new ReviewValidationError(
        `${context} repeats the same shipment and charge type.`,
      );
    shipmentKeys.add(key);

    const identity = JSON.stringify([
      shipment.lane.toLowerCase(),
      shipment.shipmentDate,
    ]);
    const existingIdentity = shipmentIdentity.get(shipment.id);
    if (existingIdentity !== undefined && existingIdentity !== identity) {
      throw new ReviewValidationError(
        `${context} changes the lane or date for an existing shipment ID.`,
      );
    }
    shipmentIdentity.set(shipment.id, identity);
    return shipment;
  });
  const rateKeys = new Set<string>();
  const rates = asRows(batch.rates, "Rates").map((value, index) => {
    const context = `Rate row ${index + 1}`;
    const rate = parseRateRule(value, context);
    const key = datedRateKey(rate);
    if (rateKeys.has(key))
      throw new ReviewValidationError(
        `${context} repeats a lane, charge type and effective date.`,
      );
    rateKeys.add(key);
    return rate;
  });

  return { label, carrier, source: batch.source, shipments, rates };
}

function parseCsv(text: string, context: string): string[][] {
  if (typeof text !== "string" || !text.trim() || text.length > maxCsvLength) {
    throw new ReviewValidationError(
      `${context} must contain 1 to ${maxCsvLength.toLocaleString("en-AU")} characters.`,
    );
  }

  const lines: string[][] = [];
  let fields: string[] = [];
  let field = "";
  let state: "plain" | "quoted" | "closed" = "plain";
  const endField = () => {
    fields.push(field.trim());
    field = "";
    state = "plain";
  };
  const endRecord = () => {
    endField();
    if (fields.length > 1 || fields[0]) lines.push(fields);
    if (lines.length > maxRows + 1)
      throw new ReviewValidationError(
        `${context} exceeds ${maxRows.toLocaleString("en-AU")} data rows.`,
      );
    fields = [];
  };

  const content = text.replace(/^\uFEFF/, "");
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (state === "quoted") {
      if (char === '"' && content[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        state = "closed";
      } else {
        field += char;
      }
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      endRecord();
      if (char === "\r" && content[index + 1] === "\n") index++;
    } else if (char === '"' && state === "plain" && !field.trim()) {
      field = "";
      state = "quoted";
    } else if (char === '"' || (state === "closed" && char.trim())) {
      throw new ReviewValidationError(
        `${context} has an invalid quote near record ${lines.length + 1}.`,
      );
    } else if (state === "plain") {
      field += char;
    }
  }
  if (state === "quoted")
    throw new ReviewValidationError(`${context} has an unclosed quoted field.`);
  endRecord();
  if (lines.length < 2)
    throw new ReviewValidationError(
      `${context} needs a header and at least one data row.`,
    );
  return lines;
}

function csvTable(text: string, context: string) {
  const [headers, ...rows] = parseCsv(text, context);
  const names = headers.map((header) =>
    header.toLowerCase().replace(/[^a-z0-9]/g, ""),
  );
  const values = rows.map((row, index) => {
    if (row.length !== headers.length)
      throw new ReviewValidationError(
        `${context} record ${index + 2} has the wrong number of columns.`,
      );
    return row;
  });

  function column(label: string, aliases: string[], optional = false) {
    const mainName = label.toLowerCase().replace(/[^a-z0-9]/g, "");
    const options = [mainName, ...aliases];
    const matches = names.flatMap((name, index) =>
      options.includes(name) ? [index] : [],
    );
    if (matches.length > 1)
      throw new ReviewValidationError(
        `${context} has more than one ${label} column.`,
      );
    if (matches.length === 0 && !optional)
      throw new ReviewValidationError(
        `${context} requires a column named ${label}.`,
      );
    const position = matches[0];
    return (row: string[]) => row[position] ?? "";
  }

  return { values, column };
}

export function importReviewBatch({
  label,
  carrier,
  shipmentsCsv,
  ratesCsv,
}: {
  label: string;
  carrier: string;
  shipmentsCsv: string;
  ratesCsv: string;
}): ReviewBatch {
  const shipmentTable = csvTable(shipmentsCsv, "Shipments CSV");
  const shipmentId = shipmentTable.column("Shipment ID", [
    "shipment",
    "id",
    "consignmentid",
    "trackingnumber",
  ]);
  const shipmentLane = shipmentTable.column("Lane", ["route", "freightlane"]);
  const shipmentDate = shipmentTable.column("Shipment date", [
    "date",
    "shipdate",
  ]);
  const shipmentCharge = shipmentTable.column("Charge type", [
    "charge",
    "chargetypecode",
    "chargecode",
  ]);
  const shipmentBilled = shipmentTable.column("Billed amount", [
    "billed",
    "amount",
    "billedamountaud",
    "chargedamount",
  ]);

  const rateTable = csvTable(ratesCsv, "Rates CSV");
  const rateLane = rateTable.column("Lane", ["route", "freightlane"]);
  const rateCharge = rateTable.column("Charge type", [
    "charge",
    "chargetypecode",
    "chargecode",
  ]);
  const rateAmount = rateTable.column("Rate", [
    "amount",
    "rateamount",
    "rateaud",
    "expectedamount",
  ]);
  const rateDate = rateTable.column("Effective from", [
    "date",
    "effectivedate",
    "startdate",
  ]);
  const rateReference = rateTable.column(
    "Reference",
    ["documentreference", "ratereference", "source"],
    true,
  );

  return validateReviewBatch({
    label,
    carrier,
    source: "imported",
    shipments: shipmentTable.values.map((row, index) => ({
      id: shipmentId(row),
      lane: shipmentLane(row),
      shipmentDate: shipmentDate(row),
      chargeType: shipmentCharge(row),
      billedCents: asDollars(
        shipmentBilled(row),
        `Shipments CSV record ${index + 2} billed amount`,
      ),
    })),
    rates: rateTable.values.map((row, index) => ({
      lane: rateLane(row),
      chargeType: rateCharge(row),
      amountCents: asDollars(
        rateAmount(row),
        `Rates CSV record ${index + 2} rate`,
      ),
      effectiveFrom: rateDate(row),
      reference: rateReference(row),
    })),
  });
}

function groupRates(rates: RateRule[]): Map<string, RateRule[]> {
  const groups = new Map<string, RateRule[]>();
  for (const rate of rates) {
    const key = matchingKey(rate.lane, rate.chargeType);
    const group = groups.get(key) ?? [];
    group.push(rate);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom));
  }
  return groups;
}

function highestImpactAssumption(
  disputedRows: MatchedRow[],
): RateAssumption | null {
  const totals = new Map<
    string,
    { rate: RateRule; cents: number; shipments: Set<string> }
  >();
  for (const row of disputedRows) {
    const key = datedRateKey(row.rate);
    const total = totals.get(key) ?? {
      rate: row.rate,
      cents: 0,
      shipments: new Set<string>(),
    };
    total.cents += row.disputeCents;
    total.shipments.add(row.id);
    totals.set(key, total);
  }
  const highest = [...totals.values()].sort(
    (a, b) =>
      b.cents - a.cents ||
      datedRateKey(a.rate).localeCompare(datedRateKey(b.rate)),
  )[0];
  if (!highest) return null;
  return {
    rate: highest.rate,
    disputeCents: highest.cents,
    shipmentCount: highest.shipments.size,
    evidenceNeeded:
      "An approved rate card or amendment that shows this lane, charge type, amount, effective date and shipments covered.",
  };
}

function priceShipment(row: ShipmentRow, rate: RateRule): MatchedRow {
  return {
    ...row,
    expectedCents: rate.amountCents,
    disputeCents: Math.max(0, row.billedCents - rate.amountCents),
    rate,
  };
}

function summarizeRows(
  batch: ReviewBatch,
  matchedRows: MatchedRow[],
  unratedRows: ShipmentRow[],
): ReviewAnalysis {
  const disputedRows = matchedRows.filter((row) => row.disputeCents > 0);
  return {
    shipmentCount: new Set(batch.shipments.map((row) => row.id)).size,
    chargeCount: batch.shipments.length,
    matchedRows,
    disputedShipmentCount: new Set(disputedRows.map((row) => row.id)).size,
    disputeCents: disputedRows.reduce((sum, row) => sum + row.disputeCents, 0),
    disputedRows,
    unratedRows,
    highestImpactAssumption: highestImpactAssumption(disputedRows),
  };
}

export function analyzeReviewBatch(batch: ReviewBatch): ReviewAnalysis {
  const groups = groupRates(batch.rates);
  const matchedRows: MatchedRow[] = [];
  const unratedRows: ShipmentRow[] = [];
  for (const row of batch.shipments) {
    const rates = groups.get(matchingKey(row.lane, row.chargeType));
    const rate = rates?.find(
      (candidate) => candidate.effectiveFrom <= row.shipmentDate,
    );
    if (rate) matchedRows.push(priceShipment(row, rate));
    else unratedRows.push(row);
  }
  return summarizeRows(batch, matchedRows, unratedRows);
}

export function applyRateRevision(
  batch: ReviewBatch,
  value: RateRule,
): ReviewBatch {
  const rate = validateRateRule(value);
  const key = datedRateKey(rate);
  const rates = batch.rates.filter(
    (candidate) => datedRateKey(candidate) !== key,
  );
  if (rates.length === maxRows)
    throw new ReviewValidationError(
      "The revised batch would exceed the supported number of rates.",
    );
  return { ...batch, rates: [...rates, rate] };
}

export function previewRateRevision(
  batch: ReviewBatch,
  value: RateRule,
  current = analyzeReviewBatch(batch),
): RatePreview {
  const revised = applyRateRevision(batch, value);
  const rate = revised.rates[revised.rates.length - 1];
  const target = matchingKey(rate.lane, rate.chargeType);
  const matchedRows: MatchedRow[] = [];
  const unratedRows: ShipmentRow[] = [];
  const currentRows = new Map(
    current.matchedRows.map((row) => [shipmentKey(row), row]),
  );
  const affectedRows: RatePreview["affectedRows"] = [];
  let estimatedEffectCents = 0;
  for (const row of batch.shipments) {
    const key = shipmentKey(row);
    const before = currentRows.get(key);
    const applies =
      matchingKey(row.lane, row.chargeType) === target &&
      row.shipmentDate >= rate.effectiveFrom &&
      (!before || before.rate.effectiveFrom <= rate.effectiveFrom);
    const after = applies ? priceShipment(row, rate) : before;
    if (after) matchedRows.push(after);
    else unratedRows.push(row);
    if (before?.expectedCents === after?.expectedCents) continue;
    affectedRows.push({
      ...row,
      currentExpectedCents: before?.expectedCents ?? null,
      previewExpectedCents: after?.expectedCents ?? null,
      currentDisputeCents: before?.disputeCents ?? null,
      previewDisputeCents: after?.disputeCents ?? null,
    });
    if (before && after)
      estimatedEffectCents += before.disputeCents - after.disputeCents;
  }
  const preview = summarizeRows(batch, matchedRows, unratedRows);
  return {
    current,
    preview,
    affectedRows,
    disputeDeltaCents: preview.disputeCents - current.disputeCents,
    estimatedEffectCents,
  };
}
