import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type pg from "pg";
import { openTestDatabase } from "../db/test-database.ts";
import { archiveDigest } from "../dual-archive/proof.ts";
import type { ArchiveProvider } from "../dual-archive/storage.ts";
import { senderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { deriveWorkspaceKey } from "../dual-workspace/crypto.ts";
import {
  confirmEmail,
  createOrganization,
  startSignup,
} from "../dual-workspace/flow.ts";
import { DUAL_SANDBOX_ORIGIN } from "../dual-workspace/protocol.ts";
import type { WorkspaceContext } from "../dual-workspace/session.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import {
  archiveRetainedPdf,
  readRetainedPdfArchive,
  readRetainedPdfArchiveByteLength,
  recoverRetainedPdf,
  type RetainedPdfRecord,
} from "./service.ts";

const pdf = Buffer.from("%PDF-1.7\nSynthetic retained PDF\n%%EOF");
const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3ftevgilx77dewu7u4sx2ua5q";
const assetApi = DUAL_SANDBOX_ORIGIN + "/assets";
let database: pg.Pool;
before(async () => {
  database = await openTestDatabase();
});
after(async () => {
  await database?.end();
});

function storageStandIn(standIn: DualStandIn) {
  type Asset = {
    id: string;
    name: string;
    provider: ArchiveProvider;
    folder: "assets";
    is_public: boolean;
    path: string;
    url: string;
    hash: string;
    size: number;
  };
  const assets = new Map<string, { meta: Asset; asset: Buffer }>();
  const faults: Record<
    ArchiveProvider,
    {
      refuse?: boolean;
      loseResponse?: boolean;
      hide?: boolean;
      omitListVisibility?: boolean;
      unavailable?: boolean;
      corrupt?: boolean;
    }
  > = { gcs: {}, ipfs: {} };
  const posts = { gcs: 0, ipfs: 0 };
  const providerReads: ArchiveProvider[] = [];
  const listing: {
    failure?: "transport" | "invalid";
    paginate?: boolean;
    requests: URLSearchParams[];
  } = { requests: [] };
  let organizationId: string;
  const recordOrganization = (id: string) => {
    organizationId = id;
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const href = String(input);
    const auth = new Headers(init?.headers).get("authorization");
    if (href === assetApi && init?.method === "POST") {
      assert.ok(auth?.startsWith("Bearer "));
      const form = init.body as FormData;
      const provider = form.get("provider") as ArchiveProvider;
      posts[provider]++;
      if (faults[provider].refuse) return Response.json({}, { status: 403 });
      assert.equal(form.get("folder"), "assets");
      assert.equal(form.get("is_public"), String(provider === "ipfs"));
      const file = form.get("file") as File;
      const asset = Buffer.from(await file.arrayBuffer());
      const id = (assets.size + 1).toString(16).padStart(24, "0");
      const path =
        provider === "gcs"
          ? organizationId + "/assets/" + id
          : cid + "/" + file.name;
      const url =
        (provider === "gcs"
          ? "https://storage.googleapis.com/bucket/"
          : "https://ipfs-sandbox.dual.network/ipfs/") + path;
      const meta: Asset = {
        id,
        name: file.name,
        provider,
        folder: "assets",
        is_public: provider === "ipfs",
        path,
        url,
        hash: cid,
        size: asset.length,
      };
      assets.set(id, { meta, asset });
      if (faults[provider].loseResponse)
        throw new Error("Fixture lost provider answer");
      return Response.json(meta);
    }
    if (href.startsWith(assetApi + "?")) {
      assert.ok(auth?.startsWith("Bearer "));
      const query = new URL(href).searchParams;
      listing.requests.push(query);
      const name = query.get("name");
      if (name && !/^[a-zA-Z0-9]+$/.test(name))
        return Response.json(
          { code: 3, message: "name must be alphanumeric" },
          { status: 400 },
        );
      assert.equal(query.get("folder"), "assets");
      assert.equal(query.get("limit"), "25");
      if (listing.failure === "transport")
        return new Response(null, { status: 503 });
      if (listing.failure === "invalid")
        return Response.json({ assets: [{ name }] });
      const visible = [...assets.values()]
        .map(({ meta }) => meta)
        .filter(
          (meta) =>
            !faults[meta.provider].hide && (!name || meta.name === name),
        )
        .map((meta) =>
          faults[meta.provider].omitListVisibility
            ? { ...meta, is_public: undefined }
            : meta,
        );
      if (!listing.paginate) return Response.json({ assets: visible });
      const secondPage = visible.filter((meta) => meta.provider === "ipfs");
      if (query.get("next") === "page2cursor")
        return Response.json({ assets: secondPage });
      const decoys = secondPage.map((meta) => ({
        ...meta,
        id: "f".repeat(24),
        name: meta.name.replace(/\.json$/, "-other.json"),
      }));
      return Response.json({
        assets: [
          ...visible.filter((meta) => meta.provider === "gcs"),
          ...decoys,
        ],
        next: "page2cursor",
      });
    }
    for (const { meta, asset } of assets.values()) {
      if (href === assetApi + "/" + meta.id) {
        assert.ok(auth?.startsWith("Bearer "));
        return Response.json(meta);
      }
      const download =
        meta.url + (meta.provider === "gcs" ? "?X-Goog-Signature=fixture" : "");
      if (href === assetApi + "/" + meta.id + "/download?noRedirect=true") {
        assert.ok(auth?.startsWith("Bearer "));
        return Response.json({ url: download });
      }
      if (
        meta.provider === "gcs" &&
        href === meta.url &&
        init?.method === "HEAD"
      ) {
        assert.equal(auth, null);
        return new Response(null, { status: 403 });
      }
      if (href === download) {
        assert.equal(auth, null);
        providerReads.push(meta.provider);
        const fault = faults[meta.provider];
        if (fault.unavailable) return new Response(null, { status: 503 });
        const bytes = Uint8Array.from(asset);
        if (fault.corrupt) bytes[0] ^= 1;
        return new Response(bytes);
      }
    }
    return standIn.fetch(input, init);
  };
  return {
    assets,
    faults,
    posts,
    providerReads,
    listing,
    recordOrganization,
    fetch,
  };
}

async function fixture(product: RetainedPdfRecord["product"]) {
  const standIn = new DualStandIn({
    bases: {
      identity: "https://identity.dual-stand-in.test",
      sandbox: DUAL_SANDBOX_ORIGIN,
    },
  });
  const storage = storageStandIn(standIn);
  const key = deriveWorkspaceKey(
    "retained-pdf-archive-local-fixture-key-material",
  );
  const workspace: WorkspaceContext = {
    config: {
      ...key,
      bases: standIn.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      secureCookies: true,
      standIn: true,
    },
    database,
    now: () => Date.now(),
    sleep: async () => {},
    transport: {
      bases: standIn.bases,
      fetch: storage.fetch,
      sleep: async () => {},
    },
  };
  const context = tenantContextFrom(workspace.config, {
    database,
    workspace,
    transport: workspace.transport,
  });
  const email = `retained-${randomUUID()}@example.test`;
  const started = await startSignup(workspace, null, {
    consent: true,
    email,
    organizationName: "Fictional Archive QA",
  });
  const token = started.session!.token;
  await confirmEmail(workspace, token, {
    code: standIn.latestCode(email, "confirm"),
  });
  const created = await createOrganization(workspace, token, {
    confirm: true,
    organizationName: "Fictional Archive QA",
  });
  assert.equal(created.view.step, "active");
  const presence = await senderPresence(context, token);
  storage.recordOrganization(presence.workspace.organizationId);
  const record: RetainedPdfRecord = {
    product,
    resourceId: randomUUID(),
    workspaceId: presence.workspace.id,
    organizationId: presence.workspace.organizationId,
    byteLength: pdf.byteLength,
    sha256: archiveDigest(pdf),
  };
  return { context, presence, record, storage };
}

test("issued PDFs retain two encrypted copies of the original without concurrent duplicate uploads", async () => {
  const { context, presence, record, storage } = await fixture("issued-pdf");
  const { byteLength, ...fingerprint } = record;
  assert.equal(
    await readRetainedPdfArchiveByteLength(context, presence, fingerprint),
    null,
  );
  assert.equal(
    (await readRetainedPdfArchive(context, presence, record)).state,
    "available",
  );
  await assert.rejects(
    archiveRetainedPdf(context, presence, record, Buffer.alloc(byteLength)),
    { code: "mismatch" },
  );
  assert.deepEqual(storage.posts, { gcs: 0, ipfs: 0 });

  await Promise.all(
    Array.from({ length: 3 }, () =>
      archiveRetainedPdf(context, presence, record, pdf),
    ),
  );
  const result = await archiveRetainedPdf(context, presence, record);
  assert.equal(result.state, "verified");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });
  assert.equal(result.sha256, record.sha256);
  assert.equal(
    await readRetainedPdfArchiveByteLength(context, presence, fingerprint),
    byteLength,
  );

  const [one, two] = [...storage.assets.values()];
  assert.match(one.meta.name, /^asset-[0-9a-f]{32}\.json$/);
  assert.match(two.meta.name, /^asset-[0-9a-f]{32}\.json$/);
  assert.notEqual(one.meta.name, two.meta.name);
  assert.deepEqual(one.asset, two.asset);
  assert.equal(one.asset.includes(pdf), false);
  assert.deepEqual(Object.keys(JSON.parse(one.asset.toString())), [
    "schema",
    "ciphertext",
  ]);
  const saved = await database.query<{
    staging_asset: Buffer | null;
    key_sealed: Buffer;
  }>(
    "select staging_asset,key_sealed from signudoc_retained_pdf_archives where workspace_id=$1 and resource_id=$2",
    [record.workspaceId, record.resourceId],
  );
  assert.equal(saved.rows[0].staging_asset, null);
  assert.ok(Buffer.isBuffer(saved.rows[0].key_sealed));
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "gcs"),
    pdf,
  );
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "ipfs"),
    pdf,
  );

  assert.equal(
    (
      await readRetainedPdfArchive(context, presence, {
        ...record,
        product: "agents-pdf",
      })
    ).state,
    "available",
  );
  await assert.rejects(
    readRetainedPdfArchiveByteLength(context, presence, {
      ...fingerprint,
      sha256: "0".repeat(64),
    }),
    { code: "mismatch" },
  );
  await assert.rejects(
    readRetainedPdfArchive(context, presence, {
      ...record,
      workspaceId: "other-workspace",
    }),
    { code: "not_found" },
  );
  const mainnet = {
    ...context,
    transport: {
      ...context.transport,
      bases: { ...context.transport.bases, network: "mainnet" as const },
    },
  };
  await assert.rejects(archiveRetainedPdf(mainnet, presence, record, pdf), {
    code: "not_found",
  });
  await assert.rejects(recoverRetainedPdf(mainnet, presence, record, "gcs"), {
    code: "not_found",
  });
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });
});

test("issuer-held images retain and recover the exact encrypted original", async () => {
  const { context, presence, record, storage } = await fixture("issued-pdf");
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jg6gAAAAASUVORK5CYII=",
    "base64",
  );
  const original = {
    ...record,
    byteLength: bytes.byteLength,
    sha256: archiveDigest(bytes),
  };
  const changed = Buffer.from(bytes);
  changed[changed.length - 1] ^= 0x01;
  await assert.rejects(
    archiveRetainedPdf(context, presence, original, changed),
    { code: "mismatch" },
  );
  await assert.rejects(
    archiveRetainedPdf(context, presence, { ...original, product: "agents-pdf" }, bytes),
    { code: "mismatch" },
  );
  assert.deepEqual(storage.posts, { gcs: 0, ipfs: 0 });

  const archive = await archiveRetainedPdf(context, presence, original, bytes);
  assert.equal(archive.state, "verified");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });
  for (const copy of storage.assets.values()) {
    assert.equal(copy.asset.includes(bytes), false);
    assert.deepEqual(Object.keys(JSON.parse(copy.asset.toString())), [
      "schema",
      "ciphertext",
    ]);
  }
  assert.deepEqual(await recoverRetainedPdf(context, presence, original, "gcs"), bytes);
  assert.deepEqual(await recoverRetainedPdf(context, presence, original, "ipfs"), bytes);
});

test("an accepted Agents PDF can recover from one verified copy while a lost upload reconciles read-only", async () => {
  const { context, presence, record, storage } = await fixture("agents-pdf");
  storage.faults.gcs = { loseResponse: true, hide: true };
  const first = await archiveRetainedPdf(context, presence, record, pdf);
  assert.equal(first.state, "pending");
  assert.equal(first.copies.gcs.state, "pending");
  assert.equal(first.copies.ipfs.state, "verified");
  assert.ok(
    [...storage.assets.values()].every(({ meta }) =>
      /^asset-[0-9a-f]{32}\.json$/.test(meta.name),
    ),
  );
  const resume = await archiveRetainedPdf(context, presence, record);
  assert.equal(resume.copies.gcs.state, "pending");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });

  storage.providerReads.length = 0;
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "ipfs"),
    pdf,
  );
  assert.deepEqual(storage.providerReads, ["ipfs"]);
  await assert.rejects(recoverRetainedPdf(context, presence, record, "gcs"), {
    code: "not_ready",
  });

  storage.faults.gcs.hide = false;
  const complete = await archiveRetainedPdf(context, presence, record);
  assert.equal(complete.state, "verified");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });

  storage.faults["ipfs"].unavailable = true;
  storage.providerReads.length = 0;
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "gcs"),
    pdf,
  );
  assert.deepEqual(storage.providerReads, ["gcs"]);
  storage.providerReads.length = 0;
  await assert.rejects(recoverRetainedPdf(context, presence, record, "ipfs"), {
    code: "dual_unavailable",
  });
  assert.deepEqual(storage.providerReads, ["ipfs", "ipfs"]);
});

test("existing provider names reconcile an outstanding upload and recover either copy without a rewrite", async () => {
  const { context, presence, record, storage } = await fixture("issued-pdf");
  storage.faults.ipfs.loseResponse = true;
  const first = await archiveRetainedPdf(context, presence, record, pdf);
  assert.equal(first.copies.gcs.state, "verified");
  assert.equal(first.copies.ipfs.state, "pending");

  // Restore the provider and journal shape written by the earlier release.
  for (const { meta, asset } of storage.assets.values()) {
    meta.url = meta.url.replace(
      meta.name,
      `sd-retained-${archiveDigest(asset)}-${meta.provider}.json`,
    );
    meta.path = meta.path.replace(
      meta.name,
      `sd-retained-${archiveDigest(asset)}-${meta.provider}.json`,
    );
    meta.name = `sd-retained-${archiveDigest(asset)}-${meta.provider}.json`;
  }
  await database.query(
    "update signudoc_retained_pdf_copies set opaque_name=null where workspace_id=$1 and resource_id=$2",
    [record.workspaceId, record.resourceId],
  );

  assert.equal(
    (await archiveRetainedPdf(context, presence, record)).state,
    "verified",
  );
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "gcs"),
    pdf,
  );
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "ipfs"),
    pdf,
  );
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });
});

test("a definitive upload refusal can be retried while corrupt ciphertext always fails recovery", async () => {
  const { context, presence, record, storage } = await fixture("agents-pdf");
  storage.faults.ipfs.refuse = true;
  const first = await archiveRetainedPdf(context, presence, record, pdf);
  assert.equal(first.copies.ipfs.state, "refused");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });

  storage.faults.ipfs.refuse = false;
  storage.faults.ipfs.corrupt = true;
  const second = await archiveRetainedPdf(context, presence, record);
  assert.equal(second.copies.ipfs.state, "pending");
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 2 });

  storage.faults.ipfs.corrupt = false;
  assert.equal(
    (await archiveRetainedPdf(context, presence, record)).state,
    "verified",
  );
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 2 });
  storage.faults.ipfs.corrupt = true;
  await assert.rejects(recoverRetainedPdf(context, presence, record, "ipfs"), {
    code: "dual_unavailable",
  });
});

test("an unacknowledged IPFS upload pages the folder and binds only verified exact matches", async () => {
  const { context, presence, record, storage } = await fixture("issued-pdf");
  const fault = storage.faults.ipfs;
  fault.loseResponse = true;
  fault.hide = true;
  fault.omitListVisibility = true;
  const unacknowledged = { state: "pending", uploadAcknowledged: false };
  const started = await archiveRetainedPdf(context, presence, record, pdf);
  assert.deepEqual(started.copies.ipfs, unacknowledged);

  const check = async () =>
    (await archiveRetainedPdf(context, presence, record)).copies.ipfs;
  storage.listing.failure = "transport";
  assert.deepEqual(await check(), {
    ...unacknowledged,
    reconciliation: "lookup_unavailable",
  });
  storage.listing.failure = "invalid";
  assert.deepEqual(await check(), {
    ...unacknowledged,
    reconciliation: "lookup_invalid",
  });
  delete storage.listing.failure;
  assert.deepEqual(await check(), {
    ...unacknowledged,
    reconciliation: "no_match",
  });
  assert.deepEqual(
    (await readRetainedPdfArchive(context, presence, record)).copies.ipfs,
    unacknowledged,
  );
  const stage = await database.query<{ staging_asset: Buffer | null }>(
    "select staging_asset from signudoc_retained_pdf_archives where workspace_id=$1 and resource_id=$2",
    [record.workspaceId, record.resourceId],
  );
  assert.ok(Buffer.isBuffer(stage.rows[0].staging_asset));

  fault.hide = false;
  const asset = [...storage.assets.values()].find(
    ({ meta }) => meta.provider === "ipfs",
  );
  assert.ok(asset);
  const filtered = new URL(assetApi);
  filtered.searchParams.set("name", asset.meta.name);
  assert.equal(
    (
      await storage.fetch(filtered, {
        headers: { authorization: "Bearer fixture" },
      })
    ).status,
    400,
  );
  storage.listing.paginate = true;
  storage.listing.requests.length = 0;
  fault.corrupt = true;
  assert.deepEqual(await check(), {
    ...unacknowledged,
    reconciliation: "candidate_unverified",
  });
  fault.corrupt = false;
  const verified = await check();
  assert.equal(verified.state, "verified");
  assert.deepEqual(
    storage.listing.requests.map((query) => query.get("next")),
    [null, "page2cursor", null, "page2cursor"],
  );
  assert.ok(storage.listing.requests.every((query) => !query.has("name")));
  assert.deepEqual(storage.posts, { gcs: 1, ipfs: 1 });
  assert.deepEqual(
    await recoverRetainedPdf(context, presence, record, "ipfs"),
    pdf,
  );
});
