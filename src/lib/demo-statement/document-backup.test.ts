import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { sandboxIssuer } from "../../../public/verify/statement/issuer-directory.mjs";
import {
  archiveBase64,
  browserSha256,
} from "../dual-archive/browser-crypto.ts";
import { decryptArchivePdf } from "../dual-archive/crypto.ts";
import { kuboFileCid } from "../dual-archive/kubo-cid.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import {
  encryptIssuedDocument,
  readDocumentRecoveryKit,
  recoverIssuedDocument,
} from "./document-backup-browser.ts";
import {
  documentBackupCommand,
  documentBackupHealthResponse,
  type DocumentBackupKit,
} from "./document-backup-contract.ts";
import {
  readDocumentBackupHealth,
  runDocumentBackup,
} from "./document-ipfs.ts";

const reference = "SDOC-00112233445566778899";
const cid = "bafkreih" + "7".repeat(50) + "4";
const differentCid = "bafybeia" + "a".repeat(51);
const pdf = new TextEncoder().encode("%PDF-1.7\nOriginal issued PDF bytes.");
const file = new Blob([pdf], { type: "application/pdf" });
const fileSha256 = await browserSha256(pdf);

async function fixture() {
  const { recoveryKey, nonce, ciphertext, ciphertextSha256 } =
    await encryptIssuedDocument(file, fileSha256);
  const kit: DocumentBackupKit = {
    schema: "signudoc-document-recovery-v1",
    reference,
    cid,
    recoveryKey,
    nonce,
    fileSha256,
    ciphertextSha256,
  };
  return {
    kit,
    ciphertext,
    ciphertextSha256,
    json: new Blob([JSON.stringify(kit)]),
  };
}

test("encrypted backup recovers the original image bytes with their MIME type", async () => {
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5f8AAAAASUVORK5CYII=",
    "base64",
  );
  const digest = await browserSha256(bytes);
  const { recoveryKey, nonce, ciphertext, ciphertextSha256 } =
    await encryptIssuedDocument(
      new Blob([bytes], { type: "application/pdf" }),
      digest,
    );
  const kit: DocumentBackupKit = {
    schema: "signudoc-document-recovery-v1",
    reference,
    cid,
    recoveryKey,
    nonce,
    fileSha256: digest,
    ciphertextSha256,
  };
  const recovered = await recoverIssuedDocument(ciphertext, kit, digest);
  assert.equal(recovered.type, "image/png");
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), bytes);
});

test("a saved document kit recreates and decrypts the exact issued PDF", async () => {
  const { kit, ciphertext, json } = await fixture();
  const parsed = await readDocumentRecoveryKit(json, reference, fileSha256);
  assert.deepEqual(parsed, kit);
  assert.deepEqual(
    (await encryptIssuedDocument(file, fileSha256, parsed)).ciphertext,
    ciphertext,
  );
  assert.deepEqual(
    decryptArchivePdf(ciphertext, kit.recoveryKey, {
      ciphertextSha256: kit.ciphertextSha256,
      sealedPdfSha256: fileSha256,
    }),
    Buffer.from(pdf),
  );

  const recovered = await recoverIssuedDocument(ciphertext, kit, fileSha256);
  assert.equal(recovered.type, "application/pdf");
  assert.deepEqual(new Uint8Array(await recovered.arrayBuffer()), pdf);
  await assert.rejects(
    encryptIssuedDocument(new Blob([pdf, "changed"]), fileSha256),
    /does not match/,
  );
  await assert.rejects(
    readDocumentRecoveryKit(json, "SDOC-0123456789ABCDEFABCD", fileSha256),
    /different/,
  );
  await assert.rejects(
    recoverIssuedDocument(ciphertext, kit, "a".repeat(64)),
    /does not match/,
  );
  const wrongKey = (await fixture()).kit.recoveryKey;
  await assert.rejects(
    recoverIssuedDocument(
      ciphertext,
      { ...kit, recoveryKey: wrongKey },
      fileSha256,
    ),
    /could not recover/,
  );
  const altered = ciphertext.slice();
  altered[altered.length - 1] ^= 1;
  await assert.rejects(
    recoverIssuedDocument(altered, kit, fileSha256),
    /does not match/,
  );

  const publicFields = {
    cid,
    fileSha256,
    ciphertextSha256: kit.ciphertextSha256,
  };
  const input = { action: "recover", ...publicFields };
  assert.equal(documentBackupCommand.safeParse(input).success, true);
  assert.equal(
    documentBackupCommand.safeParse({ ...input, recoveryKey: kit.recoveryKey })
      .success,
    false,
  );
  assert.equal(
    documentBackupCommand.safeParse({
      ...input,
      provider: "https://elsewhere.example",
    }).success,
    false,
  );
  assert.equal(
    documentBackupCommand.safeParse({ action: "check", fileSha256 }).success,
    true,
  );
  for (const extra of [
    { cid },
    { recoveryKey: kit.recoveryKey },
    { ciphertext: archiveBase64(ciphertext) },
  ]) {
    assert.equal(
      documentBackupCommand.safeParse({ action: "check", fileSha256, ...extra })
        .success,
      false,
    );
  }
});

function storageSetup(t: TestContext, replica: boolean) {
  const config = {
    SIGNUDOC_DOCUMENT_IPFS_RPC_URL: "https://archive.example",
    SIGNUDOC_DOCUMENT_IPFS_RPC_AUTHORIZATION: "Bearer synthetic-test",
    SIGNUDOC_DOCUMENT_IPFS_PRIMARY_NAME: "Sydney Archive",
    SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL: replica
      ? "https://replica.example"
      : undefined,
    SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_AUTHORIZATION: replica
      ? "Bearer synthetic-replica"
      : undefined,
    SIGNUDOC_DOCUMENT_IPFS_REPLICA_NAME: "Regional Replica",
    SIGNUDOC_DOCUMENT_IPFS_RETENTION_OWNER: "Archive Operations",
  };
  const previous = Object.entries(config).map(([name, value]) => {
    const old = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    return [name, old] as const;
  });
  t.after(() => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

function backupJournal() {
  let binding: {
    cid: string;
    ciphertext_sha256: string;
    verified: boolean;
  } | null = null;
  const checks = new Map<
    string,
    {
      role: string;
      endpoint_fingerprint: string;
      status: string;
      checked_at: Date;
    }
  >();
  let now = Date.parse("2026-11-30T00:00:00Z");
  const database = {
    async query(sql: string, values: (string | Date | string[])[]) {
      const [workspaceId, ref, cid, digest, status, checkedAt] = values;
      if (sql.includes("from public.signudoc_demo_statements")) {
        assert.match(
          sql,
          /issuer_held and pdf_bytes is null and anchor is not null and publishing_wallet=\$3/,
        );
        return {
          rows:
            workspaceId === "issuer-workspace" &&
            ref === reference &&
            cid === sandboxIssuer.wallet
              ? [{ file_sha256: fileSha256 }]
              : [],
        };
      }
      assert.equal(workspaceId, "issuer-workspace");
      assert.equal(ref, reference);
      if (sql.includes("public.signudoc_document_backup_checks")) {
        if (sql.startsWith("select")) {
          assert.ok(Array.isArray(cid));
          return {
            rows: [...checks.values()].filter((check) =>
              cid.includes(check.endpoint_fingerprint),
            ),
          };
        }
        assert.ok(binding);
        assert.ok(
          typeof cid === "string" &&
            typeof digest === "string" &&
            typeof status === "string",
        );
        assert.match(digest, /^[0-9a-f]{64}$/);
        assert.ok(checkedAt instanceof Date);
        checks.set(`${cid}:${digest}`, {
          role: cid,
          endpoint_fingerprint: digest,
          status,
          checked_at: checkedAt,
        });
        return { rowCount: 1 };
      }
      if (sql.startsWith("select")) return { rows: binding ? [binding] : [] };
      if (sql.startsWith("insert")) {
        if (binding) return { rows: [] };
        assert.ok(typeof cid === "string" && typeof digest === "string");
        binding = { cid, ciphertext_sha256: digest, verified: false };
        return { rows: [binding] };
      }
      assert.ok(binding);
      assert.deepEqual(values, [
        "issuer-workspace",
        reference,
        binding.cid,
        binding.ciphertext_sha256,
      ]);
      binding.verified = true;
      return { rowCount: 1 };
    },
  };
  const context = {
    database,
    transport: { bases: { network: "sandbox" } },
    workspace: { transport: { bases: { network: "sandbox" } } },
    now: () => now,
  } as unknown as TenantContext;
  const presence = {
    workspace: {
      id: "issuer-workspace",
      organizationId: sandboxIssuer.organizationId,
      walletAddress: sandboxIssuer.wallet,
    },
  } as SenderPresence;
  return {
    context,
    presence,
    binding: () => binding,
    advance: () => {
      now += 1000;
    },
    run: (command: Parameters<typeof runDocumentBackup>[3]) =>
      runDocumentBackup(context, presence, reference, command),
    health: () => readDocumentBackupHealth(context, presence, reference),
  };
}

test("backup binds a pinned ciphertext only after exact Kubo readback and reconciles the same CID", async (t) => {
  storageSetup(t, false);
  const { ciphertext, ciphertextSha256 } = await fixture();
  const bytes = {
    ciphertext: archiveBase64(ciphertext),
    ciphertextSha256,
    fileSha256,
  };
  const rawCid = kuboFileCid(ciphertext);
  const identity = { cid: rawCid, ciphertextSha256, fileSha256 };
  const { context, presence, run, binding, health } = backupJournal();
  let pinCount = 0;
  let catCount = 0;
  let addResultCid = differentCid;
  let substituteCiphertext = true;
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (url: URL, request: RequestInit) => {
      assert.equal(url.origin, "https://archive.example");
      assert.equal(url.searchParams.get("offline"), "true");
      assert.equal(request.redirect, "error");
      assert.equal(
        new Headers(request.headers).get("authorization"),
        "Bearer synthetic-test",
      );
      if (url.pathname === "/api/v0/add") {
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          pin: "true",
          "cid-version": "1",
          "cid-base": "base32",
          hash: "sha2-256",
          "raw-leaves": "true",
          "wrap-with-directory": "false",
          progress: "false",
          offline: "true",
        });
        assert.ok(request.body instanceof FormData);
        assert.deepEqual([...request.body.keys()], ["file"]);
        const output = request.body.get("file");
        assert.ok(output instanceof File);
        assert.equal(output.name, "archive.bin");
        assert.deepEqual(
          new Uint8Array(await output.arrayBuffer()),
          ciphertext,
        );
        pinCount++;
        return Response.json({ Hash: addResultCid });
      }
      if (url.pathname === "/api/v0/pin/ls") {
        assert.deepEqual(Object.fromEntries(url.searchParams), {
          arg: rawCid,
          "cid-base": "base32",
          offline: "true",
        });
        return Response.json({ Keys: { [rawCid]: { Type: "recursive" } } });
      }
      catCount++;
      assert.equal(url.pathname, "/api/v0/cat");
      assert.equal(url.searchParams.get("arg"), rawCid);
      assert.equal(request.body, undefined);
      const readback = ciphertext.slice();
      if (substituteCiphertext) readback[readback.length - 1] ^= 1;
      return new Response(readback);
    },
  );

  await assert.rejects(
    run({ action: "prepare", ...bytes, fileSha256: "a".repeat(64) }),
    /issued receipt/,
  );
  await assert.rejects(
    run({ action: "prepare", ...bytes, ciphertext: archiveBase64(pdf) }),
    /format/,
  );
  await assert.rejects(
    runDocumentBackup(
      context,
      {
        ...presence,
        workspace: { ...presence.workspace, id: "different-workspace" },
      },
      reference,
      { action: "recover", ...identity },
    ),
    /not be found/,
  );
  assert.equal(fetchMock.mock.callCount(), 0);

  assert.deepEqual(await run({ action: "prepare", ...bytes }), identity);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(binding(), null);
  assert.deepEqual(await health(), { backup: null });
  await assert.rejects(
    run({ action: "save", ...bytes, cid: differentCid }),
    /IPFS address/,
  );
  await assert.rejects(
    run({ action: "save", ...bytes, cid: rawCid }),
    /could not be confirmed/,
  );
  assert.equal(pinCount, 1);
  assert.equal(catCount, 0);
  assert.equal(binding()?.verified, false);
  const rpcCalls = fetchMock.mock.callCount();
  await assert.rejects(
    run({ action: "recover", ...identity, cid: differentCid }),
    /does not match/,
  );
  await assert.rejects(
    run({ action: "save", ...bytes, cid: differentCid }),
    /already has a backup/,
  );
  assert.equal(fetchMock.mock.callCount(), rpcCalls);

  addResultCid = rawCid;
  await assert.rejects(
    run({ action: "save", ...bytes, cid: rawCid }),
    /could not be confirmed/,
  );
  assert.equal(pinCount, 2);
  assert.equal(catCount, 2);
  assert.equal(binding()?.verified, false);

  substituteCiphertext = false;
  assert.deepEqual(
    await run({ action: "save", ...bytes, cid: rawCid }),
    identity,
  );
  assert.equal(binding()?.verified, true);
  assert.equal(pinCount, 2);
  assert.deepEqual(await run({ action: "recover", ...identity }), {
    fileSha256,
    readback: Buffer.from(ciphertext),
  });
});

test("replica saves and recovers the exact ciphertext while health records each node's last check", async (t) => {
  storageSetup(t, true);
  const { ciphertext, ciphertextSha256 } = await fixture();
  const rawCid = kuboFileCid(ciphertext);
  const identity = { cid: rawCid, ciphertextSha256, fileSha256 };
  const save = {
    action: "save",
    ...identity,
    ciphertext: archiveBase64(ciphertext),
  } as const;
  const check = { action: "check", fileSha256 } as const;
  const { context, presence, run, health, advance } = backupJournal();
  const nodes = {
    "archive.example": {
      accepting: false,
      type: "indirect",
      exactBytes: false,
    },
    "replica.example": { accepting: true, type: "direct", exactBytes: true },
  };
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.searchParams.get("offline"), "true");
    const hostname = url.hostname as keyof typeof nodes;
    const node = nodes[hostname];
    assert.ok(node);
    assert.equal(
      new Headers(options.headers).get("authorization"),
      hostname === "replica.example"
        ? "Bearer synthetic-replica"
        : "Bearer synthetic-test",
    );
    requests.push(`${hostname}${url.pathname}`);
    if (url.pathname === "/api/v0/add") {
      if (!node.accepting) return new Response(null, { status: 503 });
      assert.ok(options.body instanceof FormData);
      const upload = options.body.get("file");
      assert.ok(upload instanceof File);
      assert.deepEqual(new Uint8Array(await upload.arrayBuffer()), ciphertext);
      node.type = "recursive";
      node.exactBytes = true;
      return Response.json({ Hash: rawCid });
    }
    assert.equal(url.searchParams.get("arg"), rawCid);
    if (url.pathname === "/api/v0/pin/ls") {
      assert.equal(url.searchParams.get("cid-base"), "base32");
      return Response.json({ Keys: { [rawCid]: { Type: node.type } } });
    }
    assert.equal(url.pathname, "/api/v0/cat");
    const readback = ciphertext.slice();
    if (!node.exactBytes) readback[readback.length - 1] ^= 1;
    return new Response(readback);
  });

  for (const workspace of [
    { ...presence.workspace, id: "different-workspace" },
    { ...presence.workspace, walletAddress: "0x" + "9".repeat(40) },
  ]) {
    await assert.rejects(
      readDocumentBackupHealth(context, { ...presence, workspace }, reference),
      { status: 404 },
    );
    await assert.rejects(
      runDocumentBackup(context, { ...presence, workspace }, reference, check),
      { status: 404 },
    );
  }
  assert.deepEqual(await run(check), { backup: null });
  assert.equal(requests.length, 0);
  assert.deepEqual(await run(save), identity);
  requests.length = 0;
  const initial = await health();
  assert.deepEqual(documentBackupHealthResponse.parse(initial), {
    backup: {
      cid: rawCid,
      verifiedCopies: 1,
      copies: [
        {
          role: "primary",
          provider: "Sydney Archive",
          status: "unavailable",
          checkedAt: "2026-11-30T00:00:00.000Z",
        },
        {
          role: "replica",
          provider: "Regional Replica",
          status: "verified",
          checkedAt: "2026-11-30T00:00:00.000Z",
        },
      ],
      retentionOwner: "Archive Operations",
    },
  });
  await assert.rejects(run({ ...check, fileSha256: "a".repeat(64) }), {
    status: 409,
  });
  assert.equal(requests.length, 0);
  assert.deepEqual(await run({ action: "recover", ...identity }), {
    fileSha256,
    readback: Buffer.from(ciphertext),
  });
  assert.deepEqual(requests.splice(0), [
    "archive.example/api/v0/cat",
    "replica.example/api/v0/cat",
  ]);

  // Readable ciphertext without a direct pin is not a retention copy, and an
  // exact pin cannot compensate for corrupted ciphertext.
  nodes["archive.example"].exactBytes = true;
  nodes["replica.example"].exactBytes = false;
  advance();
  const degraded = documentBackupHealthResponse.parse(await run(check));
  assert.equal(degraded.backup?.verifiedCopies, 0);
  assert.deepEqual(
    degraded.backup?.copies.map(({ status, checkedAt }) => [status, checkedAt]),
    [
      ["unavailable", "2026-11-30T00:00:01.000Z"],
      ["unavailable", "2026-11-30T00:00:01.000Z"],
    ],
  );
  assert.deepEqual(await health(), degraded);
  assert.deepEqual(requests.splice(0).sort(), [
    "archive.example/api/v0/cat",
    "archive.example/api/v0/pin/ls",
    "replica.example/api/v0/cat",
    "replica.example/api/v0/pin/ls",
  ]);

  nodes["archive.example"].accepting = true;
  nodes["replica.example"].exactBytes = true;
  nodes["replica.example"].type = "direct";
  advance();
  assert.deepEqual(await run(save), identity);
  assert.deepEqual(
    requests.splice(0).filter((url) => url.endsWith("/add")),
    ["archive.example/api/v0/add"],
  );
  assert.equal((await health()).backup?.verifiedCopies, 2);

  process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL =
    "https://changed-replica.example";
  process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_NAME = "https://private.example";
  process.env.SIGNUDOC_DOCUMENT_IPFS_RETENTION_OWNER =
    "Bearer synthetic-private";
  const changed = (await health()).backup;
  assert.equal(changed?.verifiedCopies, 1);
  assert.equal(changed?.retentionOwner, "Workspace storage operator");
  assert.deepEqual(changed?.copies[1], {
    role: "replica",
    provider: "Replica IPFS node",
    status: "unchecked",
    checkedAt: null,
  });
  process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL =
    "https://replica.example";
  process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_AUTHORIZATION =
    "Bearer rotated";
  assert.equal((await health()).backup?.copies[1]?.status, "unchecked");
  process.env.SIGNUDOC_DOCUMENT_IPFS_REPLICA_RPC_URL =
    "https://archive.example/api/v0/";
  assert.equal((await health()).backup?.copies.length, 1);
  assert.equal(requests.length, 0);
});
