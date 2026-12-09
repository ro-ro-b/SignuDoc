import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// Public, read-only rehearsal. Optional positional arguments are a sealed PDF and its private holder receipt.
const [
  site = "http://localhost:3002",
  pdf,
  privateReceipt,
] = process.argv.slice(2);
assert.equal(
  Boolean(pdf),
  Boolean(privateReceipt),
  "Supply both files together.",
);
const client = () =>
  new Client({ name: "signudoc-release-check", version: "1.0.0" });
const remote = client();
const summary = { site };
async function call(connection, name, args = {}) {
  return connection.callTool({ name, arguments: args }, undefined, {
    timeout: 120000,
  });
}
async function value(connection, name, args = {}) {
  const res = await call(connection, name, args);
  assert.ok(!res.isError, name + " failed: " + JSON.stringify(res.content));
  return res.structuredContent ?? JSON.parse(res.content[0].text);
}
try {
  await remote.connect(
    new StreamableHTTPClientTransport(new URL("/api/mcp", site)),
  );
  const names = (await remote.listTools()).tools.map((t) => t.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of [
    "get_signudoc_guide",
    "get_connection_identity",
    "create_agreement_draft",
    "send_agreement",
    "read_agreement_audit",
    "read_workspace_console",
    "issue_agent_job",
    "review_hubspot_agreement",
    "check_embedded_signing",
  ])
    assert.ok(names.includes(n), n);
  summary.remoteTools = names.length;
  const guide = await value(remote, "get_signudoc_guide");
  assert.equal(guide.installation, site);
  summary.workflowTopics = guide.workflows.length;
  for (const workflow of guide.workflows) {
    for (const name of workflow.suggestedTools ?? []) {
      assert.ok(
        names.includes(name),
        "Missing tool for " + workflow.topic + ": " + name,
      );
    }
  }
  const denied = await call(remote, "get_connection_identity");
  assert.equal(denied.isError, true);
  summary.anonymousWorkspaceDenied = denied.structuredContent?.code ?? true;
  const invalid = client();
  try {
    await invalid.connect(
      new StreamableHTTPClientTransport(new URL("/api/mcp", site), {
        requestInit: {
          headers: { Authorization: "Bearer invalid-release-check" },
        },
      }),
    );
    assert.equal(
      (await call(invalid, "list_workspace_agreements")).isError,
      true,
    );
    summary.invalidGrantDenied = true;
  } finally {
    await invalid.close();
  }
  if (pdf) {
    const receipt = JSON.parse(await readFile(privateReceipt, "utf8"));
    const objectId = receipt.object_id;
    const actionIds = receipt.stages.map((s) => s.action_id);
    const obj = await value(remote, "read_public_object", { objectId });
    assert.equal(obj.object.id, objectId);
    const fees = await value(remote, "read_action_fees", {
      objectId,
      actionIds,
    });
    assert.deepEqual(
      fees.receipts.map((r) => r.actionId),
      actionIds,
    );
    summary.publicProof = {
      objectId,
      customFields: Object.keys(obj.object.custom),
      actionIds,
      totalDual: fees.totalDual,
      totalUsd: fees.totalUsd,
      testFunds: fees.testFunds,
    };
    const dir = await mkdtemp(join(tmpdir(), "signudoc-verify-"));
    const local = client();
    try {
      const bytes = await readFile(pdf);
      const altered = Buffer.concat([
        bytes,
        Buffer.from("\n% rehearsal change\n"),
      ]);
      await writeFile(join(dir, "signed.pdf"), bytes, { mode: 0o600 });
      await writeFile(join(dir, "changed.pdf"), altered, { mode: 0o600 });
      await writeFile(join(dir, "receipt.json"), JSON.stringify(receipt), {
        mode: 0o600,
      });
      await local.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [fileURLToPath(new URL("./server.mjs", import.meta.url))],
          env: {
            SIGNUDOC_ORIGIN: site,
            SIGNUDOC_DOCUMENT_DIR: dir,
            ...(process.env.NODE_USE_SYSTEM_CA
              ? { NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA }
              : {}),
          },
        }),
      );
      summary.localTools = (await local.listTools()).tools.length;
      const test = (pdf) =>
        value(local, "verify_local_sealed_pdf", {
          pdf,
          holderReceipt: "receipt.json",
        });
      const original = await test("signed.pdf"),
        changed = await test("changed.pdf");
      assert.equal(original.verified, true);
      assert.equal(changed.verified, false);
      assert.deepEqual(original.actionIds, actionIds);
      summary.files = {
        source: basename(pdf),
        reference: original.reference,
        sha256: original.fileSha256,
        entirePdfSigned: original.wholeFile,
        original: original.status,
        modified: changed.status,
      };
    } finally {
      await local.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await remote.close();
}
