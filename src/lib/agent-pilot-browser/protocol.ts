export const protocol = "signudoc-agent-pilot/v1";
export const jobs = {
  "museum-attribution": {
    title: "Museum attribution",
    amount: "Unpaid",
    count: 5,
    digest: "58adf02c1600f31954efd268fd71b6b5f3584d3a397f148618504cb627c6e4db",
    stages: ["brief-sent", "scope-acknowledgement", "delivery", "acceptance"],
  },
  "catalogue-100": {
    title: "Catalogue clean-up",
    amount: "A$18.00 test",
    count: 100,
    digest: "971153014d129b361336e7ac0347600ed47c1e28a0198ca6191ac7ac74c2580c",
    stages: ["brief-sent", "offer", "order-accepted", "delivery", "acceptance"],
  },
};
export type Job = keyof typeof jobs;
export type Identity = {
  protocol: string;
  agentId: string;
  role: string;
  keyId: string;
  publicKeyPem: string;
};
export type SellerKey = { seller: Identity; privateKey: CryptoKey };
type Grant = {
  runId: string;
  id: string;
  expiresAt: string;
  publicKeyPem: string;
  signature: string;
};
export type Invitation = { grant: Grant; ticket: CryptoKey };
type Package = {
  csvBytesHash: string;
  exceptionsBytesHash: string;
  deliveryHash: string;
  csvRows: number;
  exceptions: number;
};
type Event = {
  protocol: string;
  eventId: string;
  pilotRunId: string;
  jobId: Job;
  type: string;
  sequence: number;
  previousEventHash: string | null;
  actor: string;
  role: string;
  issuedAt: string;
  datasetDigest: string;
  termsHash: string;
  deliverableSpecHash: string;
  deliveryPackage: Package | null;
  eventHash: string;
  signature: string;
};
type Brief = {
  pilotRunId: string;
  jobId: Job;
  title: string;
  datasetDigest: string;
  sourceDigest: string;
  termsHash: string;
  deliverableSpecHash: string;
  inputIds: string[];
  payment: { currency: string; amountCents: number; status: string };
  deliverable: {
    csvColumns: string[];
    exceptionsColumns: string[];
    correctionReasons: string[];
  };
};
export type Exchange = {
  protocol: string;
  purpose: string;
  pilotRunId: string;
  activeJobId: Job;
  briefs: Record<Job, Brief>;
  identities: { buyer: Identity; seller: Identity | null };
  events: Event[];
};
export type Room = {
  runId: string;
  job: Job;
  paired: boolean;
  pairing: { seller: Identity } | null;
  exchange: Exchange;
  delivery: { csv: string; exceptions: string } | null;
};
export type Exception = { input_id: string; reason: string };
export type Delivery = {
  csv: string;
  exceptions: string;
  pkg: Package;
  records: (Exception & { title: string; attribution: string })[];
};
const utf8 = new TextEncoder();
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, v]) => [key, sorted(v)]),
    );
  return value;
}
export const canonical = (value: unknown) => JSON.stringify(sorted(value));
const base64 = (buf: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)));
const decode64 = (value: string) =>
  Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
const der = (pem: string) =>
  decode64(
    pem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s/g, ""),
  );
const importPublic = (pem: string) =>
  crypto.subtle.importKey("spki", der(pem), "Ed25519", false, ["verify"]);
const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (n) => n.toString(16).padStart(2, "0")).join(
    "",
  );
const digest = async (data: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
  hex(await crypto.subtle.digest("SHA-256", data));
const hash = async (value: unknown) => digest(utf8.encode(canonical(value)));
const sign = async (key: CryptoKey, text: string) =>
  base64(await crypto.subtle.sign("Ed25519", key, utf8.encode(text)));
const check = async (key: CryptoKey, sig: string, text: string) =>
  crypto.subtle.verify("Ed25519", key, decode64(sig), utf8.encode(text));

export async function generateSeller(): Promise<SellerKey> {
  const keys = (await crypto.subtle.generateKey("Ed25519", false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const b64 = base64(await crypto.subtle.exportKey("spki", keys.publicKey));
  const keyId = crypto.randomUUID();
  return {
    privateKey: keys.privateKey,
    seller: {
      protocol,
      agentId: "seller-" + keyId.slice(0, 8),
      role: "seller",
      keyId,
      publicKeyPem:
        "-----BEGIN PUBLIC KEY-----\n" +
        b64.match(/.{1,64}/g)!.join("\n") +
        "\n-----END PUBLIC KEY-----\n",
    },
  };
}
export async function readInvitation(
  encoded: string,
  buyer: Identity,
  runId: string,
): Promise<Invitation> {
  const invalid =
    "This invitation is invalid for this pilot. Ask the buyer for a new link.";
  try {
    if (encoded.length > 2400 || !/^[\w-]+$/.test(encoded)) throw Error();
    const value = JSON.parse(
      new TextDecoder().decode(
        decode64(encoded.replace(/-/g, "+").replace(/_/g, "/")),
      ),
    );
    const g = value.grant as Grant;
    if (
      Object.keys(value).sort().join() !== "grant,ticket" ||
      Object.keys(g).sort().join() !==
        "expiresAt,id,publicKeyPem,runId,signature" ||
      g.runId !== runId ||
      !/^[a-f0-9-]{36}$/.test(g.id) ||
      !Number.isFinite(Date.parse(g.expiresAt))
    )
      throw Error();
    const msg = JSON.stringify([
      "signudoc-seller-invite-v1",
      runId,
      g.id,
      g.expiresAt,
      g.publicKeyPem,
    ]);
    if (
      !(await check(await importPublic(buyer.publicKeyPem), g.signature, msg))
    )
      throw Error();
    const ticket = await crypto.subtle.importKey(
      "pkcs8",
      decode64(value.ticket),
      "Ed25519",
      false,
      ["sign"],
    );
    const challenge = "signudoc-invite-key-check:" + crypto.randomUUID();
    if (
      !(await check(
        await importPublic(g.publicKeyPem),
        await sign(ticket, challenge),
        challenge,
      ))
    )
      throw Error();
    if (Date.now() >= Date.parse(g.expiresAt)) throw Error("expired");
    return { grant: g, ticket };
  } catch (error) {
    throw Error(
      error instanceof Error && error.message === "expired"
        ? "This invitation expired. Ask the buyer for a new link."
        : invalid,
    );
  }
}
export async function enrollPacket(
  invite: Invitation,
  buyer: Identity,
  local: SellerKey,
) {
  if (Date.now() >= Date.parse(invite.grant.expiresAt))
    throw Error("This invitation expired. Ask the buyer for a new link.");
  const identities = await Promise.all(
    [buyer, local.seller].map(async (i) => [
      i.agentId,
      i.keyId,
      await digest(der(i.publicKeyPem)),
    ]),
  );
  const msg = (action: string) =>
    JSON.stringify([
      "signudoc-pairing-v1",
      invite.grant.runId,
      action,
      ...identities,
    ]);
  return {
    runId: invite.grant.runId,
    seller: local.seller,
    grant: invite.grant,
    sellerProof: await sign(local.privateKey, msg("request")),
    grantProof: await sign(invite.ticket, msg("redeem:" + invite.grant.id)),
  };
}
export function isLocalSeller(room: Room, local: SellerKey | null) {
  return (
    !!local &&
    room.paired &&
    canonical(room.pairing?.seller) === canonical(local.seller) &&
    canonical(room.exchange.identities.seller) === canonical(local.seller)
  );
}
function exactKeys(value: object, fields: string) {
  return (
    Object.keys(value).sort().join(" ") === fields.split(" ").sort().join(" ")
  );
}
function validPackage(p: Package, count: number) {
  return (
    exactKeys(
      p,
      "deliveryHash csvBytesHash exceptionsBytesHash csvRows exceptions",
    ) &&
    [p.deliveryHash, p.csvBytesHash, p.exceptionsBytesHash].every(
      (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
    ) &&
    Number.isInteger(p.csvRows) &&
    p.csvRows > 0 &&
    Number.isInteger(p.exceptions) &&
    p.exceptions >= 0 &&
    p.csvRows + p.exceptions === count
  );
}
const actorFor = (stage: string) =>
  ["brief-sent", "order-accepted", "acceptance"].includes(stage)
    ? "buyer"
    : "seller";
export async function verifyRoom(
  room: Room,
  buyer: Identity,
  runId: string,
  job: Job,
) {
  const x = room.exchange,
    spec = jobs[job],
    b = x.briefs[job];
  const fail = () => {
    throw Error(
      "The signed job history did not match this pilot. Refresh the workroom.",
    );
  };
  if (
    !exactKeys(
      x,
      "protocol purpose pilotRunId activeJobId identities briefs events",
    ) ||
    !exactKeys(x.identities, "buyer seller") ||
    !exactKeys(x.briefs, job) ||
    room.job !== job ||
    room.runId !== runId ||
    x.activeJobId !== job ||
    x.pilotRunId !== runId ||
    x.protocol !== protocol ||
    x.purpose !== "portable-pilot-exchange" ||
    canonical(x.identities.buyer) !== canonical(buyer) ||
    !b ||
    b.jobId !== job ||
    b.pilotRunId !== runId ||
    b.datasetDigest !== spec.digest ||
    b.sourceDigest !== spec.digest ||
    b.payment.amountCents !== (job === "museum-attribution" ? 0 : 1800) ||
    b.payment.currency !== "AUD" ||
    b.inputIds.length !== spec.count ||
    b.inputIds.some(
      (id, i) =>
        id !==
        (job === "museum-attribution" ? "MUS-" : "CAT-") +
          String(i + 1).padStart(3, "0"),
    )
  )
    fail();
  if (
    room.paired
      ? !room.pairing?.seller ||
        canonical(x.identities.seller) !== canonical(room.pairing.seller)
      : x.identities.seller !== null
  )
    fail();
  if (
    b.deliverableSpecHash !== (await hash(b.deliverable)) ||
    b.termsHash !==
      (await hash({
        pilotRunId: runId,
        jobId: job,
        title: b.title,
        payment: b.payment,
        datasetDigest: b.datasetDigest,
        deliverable: b.deliverable,
      }))
  )
    fail();
  if (!x.events.length || x.events.length > spec.stages.length) fail();
  let previous: string | null = null;
  let delivered: Package | null = null;
  for (const [i, event] of x.events.entries()) {
    const stage = spec.stages[i],
      role = actorFor(stage),
      pin = x.identities[role];
    const { signature, eventHash, ...body } = event;
    if (
      !pin ||
      !exactKeys(
        event,
        "protocol eventId pilotRunId jobId type sequence previousEventHash actor role issuedAt datasetDigest termsHash deliverableSpecHash deliveryPackage eventHash signature",
      ) ||
      body.protocol !== protocol ||
      body.type !== stage ||
      body.sequence !== i + 1 ||
      body.role !== role ||
      body.actor !== pin.agentId ||
      body.pilotRunId !== runId ||
      body.jobId !== job ||
      body.previousEventHash !== previous ||
      body.datasetDigest !== spec.digest ||
      body.termsHash !== b.termsHash ||
      body.deliverableSpecHash !== b.deliverableSpecHash ||
      eventHash !== (await hash(body)) ||
      !(await check(await importPublic(pin.publicKeyPem), signature, eventHash))
    )
      fail();
    if (stage === "delivery") {
      if (
        !body.deliveryPackage ||
        !validPackage(body.deliveryPackage, spec.count)
      )
        fail();
      delivered = body.deliveryPackage;
    } else if (
      canonical(body.deliveryPackage) !==
      canonical(stage === "acceptance" ? delivered : null)
    )
      fail();
    previous = eventHash;
  }
  if (
    !!room.delivery !== !!delivered ||
    (delivered &&
      (!room.delivery ||
        delivered.csvBytesHash !==
          (await digest(utf8.encode(room.delivery.csv))) ||
        delivered.exceptionsBytesHash !==
          (await digest(utf8.encode(room.delivery.exceptions)))))
  )
    fail();
}
export async function signHandoff(
  room: Room,
  buyer: Identity,
  runId: string,
  job: Job,
  local: SellerKey,
  expected: string,
  delivery?: Delivery,
) {
  await verifyRoom(room, buyer, runId, job);
  const x = room.exchange,
    b = x.briefs[job],
    stage = jobs[job].stages[x.events.length];
  if (
    !isLocalSeller(room, local) ||
    stage !== expected ||
    actorFor(stage) !== "seller" ||
    (stage === "delivery") !== !!delivery
  )
    throw Error("The job or seller changed. Refresh before signing.");
  const body = {
    protocol,
    eventId: crypto.randomUUID(),
    pilotRunId: runId,
    jobId: job,
    type: stage,
    sequence: x.events.length + 1,
    previousEventHash: x.events.at(-1)!.eventHash,
    actor: local.seller.agentId,
    role: "seller",
    issuedAt: new Date().toISOString(),
    datasetDigest: b.datasetDigest,
    termsHash: b.termsHash,
    deliverableSpecHash: b.deliverableSpecHash,
    deliveryPackage: delivery?.pkg ?? null,
  };
  const eventHash = await hash(body);
  return {
    ...x,
    events: [
      ...x.events,
      {
        ...body,
        eventHash,
        signature: await sign(local.privateKey, eventHash),
      },
    ],
  };
}
type Source = { input_id: string; title: string; attribution: string };
const tidy = (s: string) => s.trim().replace(/\s+/g, " ");
const csvField = (s: string) =>
  /[,"\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
export async function prepareDelivery(
  job: Job,
  bytes: ArrayBuffer,
): Promise<Delivery> {
  if ((await digest(bytes)) !== jobs[job].digest)
    throw Error("The downloaded records differ from the buyer’s signed brief.");
  const input: Source[] = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  const rows: Source[] = [],
    records: Exception[] = [];
  for (const r of input) {
    const attribution = tidy(r.attribution);
    if (!attribution || attribution.includes("|"))
      records.push({
        input_id: r.input_id,
        reason: attribution ? "conflicting-attribution" : "blank-attribution",
      });
    else rows.push({ input_id: r.input_id, title: tidy(r.title), attribution });
  }
  const csv =
    [
      "input_id,title,attribution",
      ...rows.map((r) =>
        [r.input_id, r.title, r.attribution].map(csvField).join(","),
      ),
    ].join("\n") + "\n";
  const issues = records.map((r) => {
    const original = input.find((v) => v.input_id === r.input_id)!;
    return {
      ...r,
      title: tidy(original.title),
      attribution: tidy(original.attribution),
    };
  });
  const exceptions = JSON.stringify(records, null, 2) + "\n";
  const [csvBytesHash, exceptionsBytesHash, inputDatasetDigest] =
    await Promise.all([
      digest(utf8.encode(csv)),
      digest(utf8.encode(exceptions)),
      hash(input),
    ]);
  const deliveryHash = await hash({
    inputDatasetDigest,
    csvBytesHash,
    exceptionsBytesHash,
    csv: rows,
    exceptions: records,
  });
  return {
    csv,
    exceptions,
    records: issues,
    pkg: {
      csvBytesHash,
      exceptionsBytesHash,
      deliveryHash,
      csvRows: rows.length,
      exceptions: records.length,
    },
  };
}
