#!/usr/bin/env node
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const VERSION = "signudoc-agent-pilot/v1";
const PURPOSE = "portable-pilot-exchange";
const ROLES = ["buyer", "seller"];
const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const tidy = (v) =>
  String(v ?? "")
    .trim()
    .replace(/\s+/g, " ");
const sort = (v) =>
  Array.isArray(v)
    ? v.map(sort)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, sort(v[k])]),
        )
      : v;
export const canonical = (v) => JSON.stringify(sort(v));
export const hash = (v) => sha256(canonical(v));
const exact = (v, keys, name) => {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    canonical(Object.keys(v).sort()) !== canonical([...keys].sort())
  )
    throw new Error(`${name} has unknown, missing, or duplicate fields`);
};
const hex = (v, n) => {
  if (typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))
    throw new Error(`${n} must be SHA-256 hex`);
};
const strip = (e) =>
  Object.fromEntries(
    Object.entries(e).filter(([k]) => !["signature", "eventHash"].includes(k)),
  );
const readJson = async (f) => JSON.parse(await readFile(resolve(f), "utf8"));
const writeJson = async (f, v, mode = 0o600) =>
  writeFile(resolve(f), `${JSON.stringify(v, null, 2)}\n`, { mode });
const req = (v, n) => {
  if (!v) throw new Error(`Missing --${n}`);
  return v;
};
const args = (a) => {
  const r = { _: [] };
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].startsWith("--")) r[a[i].slice(2)] = a[++i];
    else r._.push(a[i]);
  }
  return r;
};
const catalogueIds = Array.from(
  { length: 100 },
  (_, i) => `CAT-${String(i + 1).padStart(3, "0")}`,
);
const deliverable = {
  csvColumns: ["input_id", "title", "attribution"],
  exceptionsColumns: ["input_id", "reason"],
  correctionReasons: ["blank-attribution", "conflicting-attribution"],
};
export const BRIEFS = {
  "museum-attribution": {
    jobId: "museum-attribution",
    title: "Unpaid museum attribution",
    payment: { amountCents: 0, currency: "AUD", status: "not-applicable" },
    inputIds: ["MUS-001", "MUS-002", "MUS-003", "MUS-004", "MUS-005"],
    sourceDigest:
      "58adf02c1600f31954efd268fd71b6b5f3584d3a397f148618504cb627c6e4db",
    deliverable,
  },
  "catalogue-100": {
    jobId: "catalogue-100",
    title: "Paid synthetic catalogue of 100 records",
    payment: {
      amountCents: 1800,
      currency: "AUD",
      status: "payment-proof-verified-separately",
    },
    inputIds: catalogueIds,
    sourceDigest:
      "971153014d129b361336e7ac0347600ed47c1e28a0198ca6191ac7ac74c2580c",
    deliverable,
  },
};
export const FLOW = {
  "museum-attribution": [
    { type: "brief-sent", role: "buyer" },
    { type: "scope-acknowledgement", role: "seller" },
    { type: "delivery", role: "seller" },
    { type: "acceptance", role: "buyer" },
  ],
  "catalogue-100": [
    { type: "brief-sent", role: "buyer" },
    { type: "offer", role: "seller" },
    { type: "order-accepted", role: "buyer" },
    { type: "delivery", role: "seller" },
    { type: "acceptance", role: "buyer" },
  ],
};
export function createPilotBrief(jobId, pilotRunId) {
  const b = BRIEFS[jobId];
  if (!b || !pilotRunId)
    throw new Error("Known job ID and pilotRunId required");
  const deliverableSpecHash = hash(b.deliverable);
  return {
    ...b,
    pilotRunId,
    datasetDigest: b.sourceDigest,
    deliverableSpecHash,
    termsHash: hash({
      pilotRunId,
      jobId: b.jobId,
      title: b.title,
      payment: b.payment,
      datasetDigest: b.sourceDigest,
      deliverable: b.deliverable,
    }),
  };
}
function identity(i, role, name) {
  exact(i, ["protocol", "agentId", "role", "keyId", "publicKeyPem"], name);
  if (
    i.protocol !== VERSION ||
    i.role !== role ||
    !/^[\w-]{3,81}$/.test(i.agentId) ||
    !/^[0-9a-f-]{36}$/i.test(i.keyId) ||
    !i.publicKeyPem.includes("BEGIN PUBLIC KEY")
  )
    throw new Error(`${name} is invalid`);
  return sha256(i.publicKeyPem);
}
function exchangeSchema(x) {
  exact(
    x,
    [
      "protocol",
      "purpose",
      "pilotRunId",
      "activeJobId",
      "identities",
      "briefs",
      "events",
    ],
    "Exchange",
  );
  if (
    x.protocol !== VERSION ||
    x.purpose !== PURPOSE ||
    !BRIEFS[x.activeJobId] ||
    !/^[\w-]{3,121}$/.test(x.pilotRunId) ||
    !Array.isArray(x.events)
  )
    throw new Error("Exchange protocol/purpose/run/job invalid");
  exact(x.identities, ROLES, "Exchange identities");
  exact(x.briefs, [x.activeJobId], "Exchange briefs");
  if (
    canonical(x.briefs[x.activeJobId]) !==
    canonical(createPilotBrief(x.activeJobId, x.pilotRunId))
  )
    throw new Error("Altered brief contents");
}
function packageSchema(p) {
  exact(
    p,
    [
      "deliveryHash",
      "csvBytesHash",
      "exceptionsBytesHash",
      "csvRows",
      "exceptions",
    ],
    "Delivery package",
  );
  ["deliveryHash", "csvBytesHash", "exceptionsBytesHash"].forEach((k) =>
    hex(p[k], k),
  );
  if (
    !Number.isInteger(p.csvRows) ||
    p.csvRows < 1 ||
    !Number.isInteger(p.exceptions) ||
    p.exceptions < 0
  )
    throw new Error("Invalid delivery package counts");
}
export function verifyExchange(x, pins) {
  exchangeSchema(x);
  exact(pins, ROLES, "Caller pins");
  const fps = new Set();
  ROLES.forEach((r) => {
    if (
      r === "seller" &&
      pins.seller === null &&
      x.identities.seller === null &&
      x.events.length <= 1
    )
      return;
    const fp = identity(pins[r], r, `${r} pin`);
    if (fps.has(fp)) throw new Error("Duplicate public-key fingerprint");
    fps.add(fp);
    if (canonical(pins[r]) !== canonical(x.identities[r]))
      throw new Error(`Embedded ${r} identity is not caller pin`);
  });
  const b = createPilotBrief(x.activeJobId, x.pilotRunId);
  const flow = FLOW[x.activeJobId];
  const seen = new Set();
  let prev = null;
  let delivered = null;
  x.events.forEach((e, i) => {
    exact(
      e,
      [
        "protocol",
        "eventId",
        "pilotRunId",
        "jobId",
        "type",
        "sequence",
        "previousEventHash",
        "actor",
        "role",
        "issuedAt",
        "datasetDigest",
        "termsHash",
        "deliverableSpecHash",
        "deliveryPackage",
        "eventHash",
        "signature",
      ],
      "Event",
    );
    hex(e.eventHash, "eventHash");
    const want = flow[i];
    if (
      !want ||
      e.protocol !== VERSION ||
      !/^[a-f\d-]{36}$/i.test(e.eventId) ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.issuedAt) ||
      !Number.isFinite(Date.parse(e.issuedAt)) ||
      e.type !== want.type ||
      e.role !== want.role ||
      e.actor !== pins[e.role].agentId ||
      e.jobId !== x.activeJobId ||
      e.pilotRunId !== x.pilotRunId ||
      e.sequence !== i + 1 ||
      e.previousEventHash !== prev ||
      e.datasetDigest !== b.datasetDigest ||
      e.termsHash !== b.termsHash ||
      e.deliverableSpecHash !== b.deliverableSpecHash ||
      seen.has(e.eventHash)
    )
      throw new Error(`Invalid/replayed event #${i + 1}`);
    seen.add(e.eventHash);
    if (e.type === "delivery") {
      packageSchema(e.deliveryPackage);
      delivered = e.deliveryPackage;
    } else if (e.type === "acceptance") {
      packageSchema(e.deliveryPackage);
      if (!delivered || canonical(e.deliveryPackage) !== canonical(delivered))
        throw new Error("Acceptance lacks exact delivery package");
    } else if (e.deliveryPackage !== null)
      throw new Error("Unexpected delivery package");
    if (
      e.eventHash !== hash(strip(e)) ||
      !verify(
        null,
        Buffer.from(e.eventHash),
        pins[e.role].publicKeyPem,
        Buffer.from(e.signature, "base64"),
      )
    )
      throw new Error(`Bad pinned-key signature #${i + 1}`);
    prev = e.eventHash;
  });
  return {
    valid: true,
    jobs: {
      [x.activeJobId]: {
        eventCount: x.events.length,
        next: flow[x.events.length]?.type ?? "complete",
        jobAcceptanceEventHash:
          x.events.find((e) => e.type === "order-accepted")?.eventHash ?? null,
        deliveryHash: delivered?.deliveryHash ?? null,
      },
    },
  };
}
export async function signEvent(x, i, privateKeyPem, type, pkg = null) {
  verifyExchange(x, x.identities);
  const want = FLOW[x.activeJobId][x.events.length];
  if (
    !want ||
    want.type !== type ||
    canonical(i) !== canonical(x.identities[want.role])
  )
    throw new Error("Unexpected signer/type");
  const prior =
    x.events.find((e) => e.type === "delivery")?.deliveryPackage ?? null;
  const deliveryPackage =
    type === "delivery" ? pkg : type === "acceptance" ? prior : null;
  if ((type === "delivery" && !pkg) || (type === "acceptance" && !prior))
    throw new Error(`${type} needs full package`);
  if (deliveryPackage) packageSchema(deliveryPackage);
  const b = createPilotBrief(x.activeJobId, x.pilotRunId);
  const e = {
    protocol: VERSION,
    eventId: randomUUID(),
    pilotRunId: x.pilotRunId,
    jobId: x.activeJobId,
    type,
    sequence: x.events.length + 1,
    previousEventHash: x.events.at(-1)?.eventHash ?? null,
    actor: i.agentId,
    role: i.role,
    issuedAt: new Date().toISOString(),
    datasetDigest: b.datasetDigest,
    termsHash: b.termsHash,
    deliverableSpecHash: b.deliverableSpecHash,
    deliveryPackage,
    eventHash: "",
    signature: "",
  };
  e.eventHash = hash(strip(e));
  e.signature = sign(null, Buffer.from(e.eventHash), privateKeyPem).toString(
    "base64",
  );
  x.events.push(e);
  return e;
}
function csv(text, columns) {
  if (typeof text !== "string" || !text.trim() || !text.endsWith("\n"))
    throw new Error("CSV must be non-empty LF UTF-8 ending newline");
  const lines = text.slice(0, -1).split("\n");
  if (lines.shift() !== columns.join(","))
    throw Error("CSV header differs from the brief");
  return lines.map((line) => {
    if (!line || line.includes("\r")) throw Error("Invalid CSV record");
    const values = [];
    let offset = 0;
    while (offset <= line.length) {
      const match = /^(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/.exec(
        line.slice(offset),
      );
      if (!match) throw Error("Invalid CSV quoting");
      values.push(
        match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'),
      );
      if (!match[3]) break;
      offset += match[0].length;
    }
    if (values.length !== columns.length) throw Error("Bad CSV field width");
    return Object.fromEntries(columns.map((key, i) => [key, values[i]]));
  });
}
export function checkFiles(job, inputRecords, csvText, exceptionsText) {
  const b = BRIEFS[job];
  if (
    !b ||
    !Array.isArray(inputRecords) ||
    inputRecords.length !== b.inputIds.length
  )
    throw new Error("Wrong input package");
  const source = new Map();
  inputRecords.forEach((r) => {
    exact(
      r,
      job === "museum-attribution"
        ? ["input_id", "title", "attribution", "source_ref"]
        : ["input_id", "title", "attribution"],
      "Input record",
    );
    const id = tidy(r.input_id);
    if (!b.inputIds.includes(id) || source.has(id) || !tidy(r.title))
      throw new Error("Invalid input record");
    source.set(id, { title: tidy(r.title), attribution: tidy(r.attribution) });
  });
  const rows = csv(csvText, b.deliverable.csvColumns);
  let exceptions;
  try {
    exceptions = JSON.parse(exceptionsText);
  } catch {
    throw new Error("Invalid exceptions JSON");
  }
  if (!Array.isArray(exceptions))
    throw new Error("Exceptions must be an array");
  const covered = new Set();
  rows.forEach((r) => {
    const s = source.get(r.input_id);
    if (
      !s ||
      covered.has(r.input_id) ||
      r.title !== s.title ||
      !s.attribution ||
      s.attribution.includes("|") ||
      r.attribution !== s.attribution
    )
      throw new Error(`Invalid/resolved CSV row ${r.input_id}`);
    covered.add(r.input_id);
  });
  exceptions.forEach((e) => {
    exact(e, ["input_id", "reason"], "Exception");
    const id = tidy(e.input_id),
      s = source.get(id),
      reason = tidy(e.reason);
    const expected = !s?.attribution
      ? "blank-attribution"
      : s.attribution.includes("|")
        ? "conflicting-attribution"
        : null;
    if (!s || covered.has(id) || reason !== expected)
      throw new Error(`Excessive/freeform exception ${id}`);
    covered.add(id);
  });
  if (covered.size !== source.size)
    throw new Error("Incomplete input coverage");
  const csvBytesHash = sha256(Buffer.from(csvText, "utf8")),
    exceptionsBytesHash = sha256(Buffer.from(exceptionsText, "utf8"));
  return {
    deliveryHash: hash({
      inputDatasetDigest: hash(inputRecords),
      csvBytesHash,
      exceptionsBytesHash,
      csv: rows,
      exceptions,
    }),
    csvBytesHash,
    exceptionsBytesHash,
    csvRows: rows.length,
    exceptions: exceptions.length,
  };
}
export const datasetDigest = (r) => hash(r);
export const deliveryPackageHash = (r, rows, exceptions) =>
  hash({ inputDatasetDigest: hash(r), rows, exceptions });
async function main() {
  const a = args(process.argv.slice(2)),
    [c, s] = a._;
  if (c === "identity" && s === "create") {
    const k = generateKeyPairSync("ed25519"),
      i = {
        protocol: VERSION,
        agentId: req(a.id, "id"),
        role: req(a.role, "role"),
        keyId: randomUUID(),
        publicKeyPem: k.publicKey.export({ type: "spki", format: "pem" }),
      };
    if (!ROLES.includes(i.role)) throw new Error("role must buyer/seller");
    await writeJson(req(a.public, "public"), i, 0o644);
    await writeFile(
      resolve(req(a.private, "private")),
      k.privateKey.export({ type: "pkcs8", format: "pem" }),
      { mode: 0o600, flag: "wx" },
    );
    return;
  }
  if (c === "exchange" && s === "init") {
    const job = req(a.job, "job"),
      run = req(a["pilot-run"], "pilot-run"),
      buyer = await readJson(req(a.buyer, "buyer")),
      seller = a.seller ? await readJson(a.seller) : null,
      bytes = await readFile(resolve(req(a.input, "input"))),
      b = createPilotBrief(job, run);
    if (sha256(bytes) !== b.datasetDigest)
      throw new Error("Raw input digest mismatch");
    identity(buyer, "buyer", "buyer");
    if (seller) identity(seller, "seller", "seller");
    await writeJson(req(a.out, "out"), {
      protocol: VERSION,
      purpose: PURPOSE,
      pilotRunId: run,
      activeJobId: job,
      identities: { buyer, seller },
      briefs: { [job]: b },
      events: [],
    });
    return;
  }
  if (c === "event" && s === "sign") {
    const x = await readJson(req(a.exchange, "exchange")),
      i = await readJson(req(a.identity, "identity")),
      key = await readFile(resolve(req(a.private, "private")), "utf8");
    let p = null;
    if (a.type === "delivery") {
      const ib = await readFile(resolve(req(a.input, "input")));
      if (sha256(ib) !== x.briefs[x.activeJobId].datasetDigest)
        throw new Error("Raw input digest mismatch");
      p = checkFiles(
        x.activeJobId,
        JSON.parse(ib),
        await readFile(resolve(req(a.csv, "csv")), "utf8"),
        await readFile(resolve(req(a.exceptions, "exceptions")), "utf8"),
      );
    }
    await signEvent(x, i, key, req(a.type, "type"), p);
    await writeJson(a.out ?? a.exchange, x);
    return;
  }
  if (c === "verify") {
    const x = await readJson(req(a.exchange, "exchange")),
      out = verifyExchange(x, await readJson(req(a.pins, "pins")));
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  throw new Error(
    "Commands: identity create | exchange init | event sign | verify",
  );
}
if (import.meta.main)
  main().catch((e) => {
    console.error(`agent-pilot: ${e.message}`);
    process.exitCode = 1;
  });
