import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { PDFDocument } from "pdf-lib";
import type { QuoteVersion } from "../document-usage/contracts.ts";
import { hash } from "../document-usage/evidence.ts";
import { TenantError } from "../dual-tenant/protocol.ts";
import { supportedWorkspaceMcpScopes } from "./grant-options.ts";
import { registerSupplierQuoteTools } from "./supplier-quote-tools.ts";
import type { WorkspaceAuthorize } from "./types.ts";

const sourceId = "e466dfae-a539-4e27-90a5-cb2a77075bba";
const operationId = "355b345c-53e2-4563-8d4c-27989d6165e6";
const anotherOperation = "bd8e0c76-15ad-4c76-aabd-a3fe27567686";
const workspace = {
  id: "supplier",
  organizationId: "supplier-org",
  walletId: "supplier-wallet",
};
const terms = {
  deliveryDate: "2027-05-06",
  amountMinor: 4400,
  currency: "AUD",
  includesGst: true,
  includesFreight: true,
} as const;

test("only dedicated Sandbox Agents offers the supplier revision scope", () => {
  for (const network of ["sandbox", "mainnet"] as const) {
    for (const app of [null, "issuance", "agreements", "agents"] as const) {
      assert.equal(
        supportedWorkspaceMcpScopes(network, app).includes("quotes:supply"),
        network === "sandbox" && app === "agents",
      );
    }
  }
});

test("supplier registration separates scopes, exact review and timeout recovery", async (t) => {
  const app = process.env.SIGNUDOC_APP;
  const network = process.env.DUAL_WORKSPACE_NETWORK;
  t.after(() => {
    if (app === undefined) delete process.env.SIGNUDOC_APP;
    else process.env.SIGNUDOC_APP = app;
    if (network === undefined) delete process.env.DUAL_WORKSPACE_NETWORK;
    else process.env.DUAL_WORKSPACE_NETWORK = network;
  });
  process.env.SIGNUDOC_APP = "agents";
  process.env.DUAL_WORKSPACE_NETWORK = "sandbox";
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  [
    "Revised quote FW-18",
    "Delivery guaranteed by 6 May 2027",
    "Delivered total AUD 44.00, including GST and freight.",
  ].forEach((line, index) =>
    page.drawText(line, { x: 30, y: 700 - 30 * index }),
  );
  const bytes = Buffer.from(await pdf.save());
  const file = {
    filename: "revision.pdf",
    sha256: hash(bytes),
    contentBase64: bytes.toString("base64"),
  };
  const attachment = {
    download_url: "https://files.oaiusercontent.com/example?sig=synthetic",
    file_id: "synthetic-quote",
  };
  let attachmentReads = 0;
  let attachmentBytes = bytes;
  t.mock.method(globalThis, "fetch", async (url: URL) => {
    assert.equal(url.href, attachment.download_url);
    attachmentReads++;
    return new Response(Uint8Array.from(attachmentBytes), {
      headers: { "content-type": "application/pdf" },
    });
  });

  const original: QuoteVersion = {
    version: 1,
    filename: "original.pdf",
    sha256: "a".repeat(64),
    byteLength: 500,
    terms: { ...terms, deliveryDate: "2027-05-04" },
    createdAt: "2027-05-01T00:00:00.000Z",
  };
  const versions = [original];
  const operations = new Map<string, QuoteVersion>();
  let loseFirstCommit = true;
  let databaseReads = 0;
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql === "COMMIT" && loseFirstCommit) {
      loseFirstCommit = false;
      throw Error("Connection lost after commit");
    }
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
    databaseReads++;
    const [owner, organization, wallet, target, operation] = params;
    if (sql.startsWith("insert into agent_quote_source_versions")) {
      const [, version, id, filename, hash, content, proposedTerms] =
        params as [
          string,
          number,
          string,
          string,
          string,
          Buffer,
          QuoteVersion["terms"],
        ];
      const saved = {
        ...original,
        version,
        filename,
        sha256: hash,
        byteLength: content.length,
        terms: proposedTerms,
      };
      versions.push(saved);
      operations.set(id, saved);
      return { rows: [] };
    }
    if (sql.startsWith("select version,sha256,filename,terms"))
      return { rows: [operations.get(String(organization))].filter(Boolean) };
    if (sql.startsWith("select max(version)"))
      return {
        rows: [
          {
            last: versions.length,
            duplicate: versions.some((item) => item.sha256 === organization),
          },
        ],
      };
    if (
      owner !== workspace.id ||
      organization !== workspace.organizationId ||
      wallet !== workspace.walletId ||
      (target !== null && target !== sourceId)
    )
      return { rows: [] };
    if (sql.includes("for update of s"))
      return { rows: [{ reference: "FW-18" }] };
    if (sql.startsWith("select s.reference, case"))
      return {
        rows: [
          {
            reference: "FW-18",
            revision: operations.get(String(operation)) ?? null,
          },
        ],
      };
    assert.match(sql, /select s\.id,s\.reference/);
    return {
      rows: [
        {
          id: sourceId,
          reference: "FW-18",
          supplierName: "Supplier",
          buyerName: "Buyer",
          versions: [...versions],
        },
      ],
    };
  };
  const database = { query, connect: async () => ({ query, release() {} }) };
  const sandbox = { bases: { network: "sandbox" } };
  let scopes = ["workspace:read", "workspace:operate"];
  let owner = workspace;
  let bases = sandbox;
  const authorize: WorkspaceAuthorize = async (scope) => {
    assert.equal(scope, "quotes:supply");
    if (!scopes.includes(scope))
      throw new TenantError(
        "forbidden",
        "Supplier permission was not granted.",
        403,
      );
    return {
      context: {
        database,
        transport: bases,
        workspace: { transport: bases },
        key: { key: Buffer.alloc(32, 1) },
      },
      presence: { workspace: owner, session: { row: { id: "session" } } },
    } as unknown as Awaited<ReturnType<WorkspaceAuthorize>>;
  };
  const server = new McpServer({ name: "supplier-tools", version: "1.0.0" });
  registerSupplierQuoteTools(server, authorize, "agents", "sandbox");
  const client = new Client({ name: "supplier", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;
  const prepare = "prepare_supplier_quote_revision";
  const submit = "submit_supplier_quote_revision";
  const check = "check_supplier_quote_revision";
  const { tools } = await client.listTools();
  const selector = tools.find((tool) => tool.name === prepare)?.inputSchema
    .properties?.source;
  assert.equal((selector as { type: string }).type, "object");
  assert.doesNotMatch(JSON.stringify(selector), /anyOf|\\\\p\{/);
  for (const name of [prepare, submit]) {
    assert.deepEqual(
      tools.find((tool) => tool.name === name)?._meta?.["openai/fileParams"],
      ["attachment"],
    );
  }
  const reviewInput = {
    expectedWorkspaceId: workspace.id,
    source: { reference: "fw-18" },
    operationId,
    terms,
    file,
  };
  const statusInput = {
    expectedWorkspaceId: workspace.id,
    sourceId,
    operationId,
  };
  for (const source of [
    {},
    { sourceId, reference: "FW-18" },
    { reference: "<invalid>" },
  ]) {
    assert.equal(
      (await call(prepare, { ...reviewInput, source })).isError,
      true,
    );
  }
  const attachmentInput = {
    ...reviewInput,
    file: undefined,
    attachment,
    attachmentFilename: file.filename,
  };

  assert.equal(
    (await call(prepare, reviewInput)).structuredContent?.code,
    "forbidden",
  );
  assert.equal(databaseReads, 0);
  assert.equal(
    (await call(prepare, attachmentInput)).structuredContent?.code,
    "forbidden",
  );
  assert.equal(attachmentReads, 0);
  scopes = ["workspace:read", "quotes:supply"];
  assert.equal(
    (await call(prepare, { ...attachmentInput, file })).isError,
    true,
  );
  assert.equal(
    (
      await call(prepare, {
        ...attachmentInput,
        source: { sourceId: anotherOperation },
      })
    ).structuredContent?.code,
    "not_found",
  );
  assert.equal(attachmentReads, 0);
  const readsBeforeWorkspaceMismatch = databaseReads;
  assert.equal(
    (await call(prepare, { ...reviewInput, expectedWorkspaceId: "buyer" }))
      .structuredContent?.code,
    "mismatch",
  );
  assert.equal(databaseReads, readsBeforeWorkspaceMismatch);
  owner = {
    id: "buyer",
    organizationId: "buyer-org",
    walletId: "buyer-wallet",
  };
  assert.equal(
    (await call(prepare, { ...reviewInput, expectedWorkspaceId: owner.id }))
      .structuredContent?.code,
    "not_found",
  );
  assert.equal(
    (await call(check, { ...statusInput, expectedWorkspaceId: owner.id }))
      .structuredContent?.code,
    "not_found",
  );
  owner = workspace;
  bases = { bases: { network: "mainnet" } };
  assert.equal(
    (await call(prepare, reviewInput)).structuredContent?.code,
    "not_found",
  );
  bases = sandbox;
  assert.equal(
    (
      await call(prepare, {
        ...reviewInput,
        terms: { ...terms, deliveryDate: "2027-05-08" },
      })
    ).structuredContent?.code,
    "conflict",
  );
  const preview = (await call(prepare, reviewInput)).structuredContent!;
  const attachmentPreview = (await call(prepare, attachmentInput))
    .structuredContent;
  assert.deepEqual(attachmentPreview, preview);
  assert.equal(attachmentReads, 1);
  assert.equal(preview.status, "review_ready");
  assert.equal(preview.sourceId, sourceId);
  assert.equal(preview.expectedVersion, 1);
  assert.equal(
    (preview.current as { provenance: string }).provenance,
    "buyer_attachment",
  );
  assert.doesNotMatch(JSON.stringify(preview), /contentBase64/);
  assert.equal(
    (await call(check, statusInput)).structuredContent?.status,
    "not_seen",
  );
  const submitted = {
    ...statusInput,
    expectedVersion: 1,
    terms,
    file,
    reviewDigest: preview.reviewDigest,
    confirm: true,
  };
  assert.equal(
    (await call(submit, { ...submitted, expectedVersion: 2 })).structuredContent
      ?.code,
    "conflict",
  );
  assert.equal(
    (await call(submit, { ...submitted, operationId: anotherOperation }))
      .structuredContent?.code,
    "conflict",
  );
  assert.equal(
    (await call(submit, { ...submitted, confirm: false })).isError,
    true,
  );
  const attachedSubmission = {
    ...submitted,
    file: undefined,
    attachmentFilename: file.filename,
    attachmentSha256: file.sha256,
    attachment,
  };
  assert.equal(
    (await call(submit, { ...attachedSubmission, sourceId: anotherOperation }))
      .structuredContent?.code,
    "conflict",
  );
  assert.equal(attachmentReads, 1);
  attachmentBytes = Buffer.concat([bytes, Buffer.from("modified")]);
  assert.equal(
    (await call(submit, attachedSubmission)).structuredContent?.code,
    "conflict",
  );
  attachmentBytes = bytes;
  assert.equal(versions.length, 1);
  assert.equal(
    (await call(submit, attachedSubmission)).structuredContent?.code,
    "unavailable",
  );
  const observed = (await call(check, statusInput)).structuredContent;
  assert.equal(observed?.status, "recorded");
  assert.equal((observed?.revision as QuoteVersion).sha256, file.sha256);
  assert.equal(
    (await call(check, { ...statusInput, operationId: anotherOperation }))
      .structuredContent?.status,
    "not_seen",
  );
  const retried = (await call(submit, submitted)).structuredContent;
  assert.deepEqual(retried, observed);
  assert.equal(versions.length, 2);
  assert.equal(
    (retried?.revision as { provenance: string }).provenance,
    "supplier_revision",
  );
});
