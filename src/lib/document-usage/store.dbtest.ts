import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { withTransaction } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import type { TenantContext } from "../dual-tenant/context.ts";
import type { WorkspaceNetwork } from "../dual-workspace/protocol.ts";
import { canonicalJson } from "../utils/canonical-json.ts";
import { privateJobProtocol } from "../private-agent-room/protocol.ts";
import { purchaseCard } from "../product-mcp/chat-card/purchase.ts";
import {
  quoteComparisonCard,
  quoteComparisonOutput,
} from "../product-mcp/chat-card/quote-comparison.ts";
import type { WorkspaceAuthorize } from "../product-mcp/types.ts";
import {
  addRevision,
  buyerOverview,
  documentUses,
  linkOriginal,
  readQuoteFile,
  supplierDocuments,
} from "./store.ts";
import { hash } from "./evidence.ts";
import type { UsageCommand } from "./contracts.ts";

async function pdf(lines: string[]) {
  const document = await PDFDocument.create();
  const page = document.addPage([520, 700]);
  lines.forEach((line, i) =>
    page.drawText(line, { x: 20, y: 660 - i * 24, size: 12 }),
  );
  return Buffer.from(await document.save());
}
function file(filename: string, bytes: Buffer) {
  return {
    filename,
    contentBase64: bytes.toString("base64"),
    sha256: hash(bytes),
  };
}

test("exact signed sources are linked to an approved purchase; only its supplier may append a revision, and private uses remain pinned", async (t) => {
  const db = await openTestDatabase();
  const workspaceIds: string[] = [];
  const app = process.env.SIGNUDOC_APP;
  const agentsUrl = process.env.SIGNUDOC_AGENTS_URL;
  t.after(() => {
    if (app === undefined) delete process.env.SIGNUDOC_APP;
    else process.env.SIGNUDOC_APP = app;
    if (agentsUrl === undefined) delete process.env.SIGNUDOC_AGENTS_URL;
    else process.env.SIGNUDOC_AGENTS_URL = agentsUrl;
  });
  process.env.SIGNUDOC_APP = "issuance";
  process.env.SIGNUDOC_AGENTS_URL = "https://agents-sandbox.example";
  async function owner(name: string) {
    const id = "ws_" + randomBytes(12).toString("hex"),
      walletId = randomBytes(12).toString("hex"),
      organizationId = randomBytes(12).toString("hex"),
      address = "0x" + randomBytes(20).toString("hex");
    await db.query(
      `insert into dual_workspaces(id,wallet_id,wallet_address,organization_id,organization_name,fqdn,status,created_at,updated_at) values($1,$2,$3,$4,$5,$6,'active',1,1)`,
      [id, walletId, address, organizationId, name, id + ".sandbox.test"],
    );
    workspaceIds.push(id);
    return { id, walletId, organizationId, organizationName: name, address };
  }
  try {
    const buyer = await owner("Buyer"),
      supplier = await owner("Supplier"),
      other = await owner("Other");
    async function acceptedFile(filename: string, bytes: Buffer) {
      const jobId = randomUUID(),
        deliveryId = randomUUID(),
        acceptanceId = randomUUID();
      const key = generateKeyPairSync("ed25519"),
        publicKey = key.publicKey
          .export({ type: "spki", format: "pem" })
          .toString();
      const message = {
        protocol: privateJobProtocol,
        jobId,
        operation: "deliver",
        requestId: deliveryId,
        issuedAt: 77,
        expectedVersion: 0,
        publicKey,
        body: file(filename, bytes),
      };
      const sig = sign(
        null,
        Buffer.from(canonicalJson(message)),
        key.privateKey,
      ).toString("base64");
      await db.query(
        `insert into private_agent_jobs(job_id,workspace_id,brief,invite_nonce,seller_key,status,version,latest_delivery_id,created_at,updated_at)
       values($1,$2,$3,$4,$5,'accepted',2,$6,1,1)`,
        [
          jobId,
          buyer.id,
          { title: filename },
          randomUUID(),
          publicKey,
          deliveryId,
        ],
      );
      await db.query(
        `insert into private_agent_job_events(job_id,version,request_id,actor,kind,body,request_hash,seller_proof,created_at) values
        ($1,1,$2,'seller','deliver',$3,'test',$4,1),($1,2,$5,'buyer','accept_delivery',$6,'test',null,2)`,
        [
          jobId,
          deliveryId,
          { filename, sha256: hash(bytes), size: bytes.length },
          { publicKey, signature: sig, issuedAt: 77, expectedVersion: 0 },
          acceptanceId,
          {
            deliveryId,
            sha256: hash(bytes),
            organizationId: buyer.organizationId,
            ownerWalletId: buyer.walletId,
          },
        ],
      );
      await db.query(
        `insert into private_agent_job_files(job_id,delivery_id,filename,sha256,contents) values($1,$2,$3,$4,$5)`,
        [jobId, deliveryId, filename, hash(bytes), bytes],
      );
      return jobId;
    }
    const source = await pdf([
      "Forest Workshop offer FW-18",
      "Guaranteed delivery by 4 May 2027",
      "AU$40.00 net, freight included.",
    ]);
    const comparison = await pdf([
      "Comparison of gardening equipment, FW-18",
      "Firm delivery by 5 May 2027",
      "Accepted delivered cost AUD 44.00",
    ]);
    const compId = await acceptedFile("accepted-comparison.pdf", comparison);
    const requestId = randomUUID(),
      desk = randomUUID(),
      permission = randomUUID(),
      identity = {
        organizationId: buyer.organizationId,
        address: buyer.address,
      };
    const draft = {
      action: "purchase_request",
      evidenceRevision: "decision",
      goal: "garden order",
      selectedOption: "Forest Workshop FW-18",
      draft: `Use FW-18. Accepted comparison ${compId} SHA-256 ${hash(comparison)}\n- Cost: AUD 44.00`,
    };
    const draftSha = hash(canonicalJson(draft));
    await db.query(
      `insert into agent_outcome_issuers(workspace_id,code,identity,name) values($1,$2,$3,'Buyer')`,
      [buyer.id, randomUUID(), identity],
    );
    await db.query(
      `insert into agent_receiving_desks(id,workspace_id,name,identity) values($1,$2,'Internal receiving desk',$3)`,
      [desk, buyer.id, identity],
    );
    await db.query(
      `insert into agent_receiving_permissions(id,desk_id,issuer_id,issuer_identity,action,revoked_at) values($1,$2,$3,$4,'purchase_request',now())`,
      [permission, desk, buyer.id, identity],
    );
    const before = (
      await db.query(
        `insert into agent_receiving_requests(id,desk_id,approval_id,permission_id,binding_digest,action,deliverable,receipt) values($1,$2,$3,$4,'binding','purchase_request',$5,$6) returning *`,
        [
          requestId,
          desk,
          randomUUID(),
          permission,
          draft,
          { approvalDetails: { deliverableSha256: draftSha } },
        ],
      )
    ).rows[0];
    const number = "PUR-" + String(before.ordinal).padStart(5, "0");
    const installation = "https://issuance-sandbox.example";
    function authorize(
      owner: typeof buyer,
      network: WorkspaceNetwork = "sandbox",
    ): WorkspaceAuthorize {
      return async (scope) => {
        assert.equal(scope, "workspace:read");
        const transport = { bases: { network } };
        return {
          context: {
            database: db,
            transport,
            workspace: { transport },
          } as TenantContext,
          presence: { workspace: owner } as unknown as SenderPresence,
        };
      };
    }
    const cardFor = (reference: string) =>
      purchaseCard(authorize(buyer), reference, installation);
    const noLink = await cardFor(` ${number.toLowerCase()} `);
    assert.equal(noLink.title, `Purchase request ${number}`);
    assert.equal(noLink.workspace, "Buyer");
    assert.equal(noLink.status, "Draft");
    assert.match(noLink.notice, /No supplier quote is linked/);
    assert.deepEqual(noLink.facts, []);
    assert.deepEqual(noLink.links, [
      {
        label: "Open purchase request",
        url: `https://agents-sandbox.example/workspace/receiving-desk?request=${requestId}`,
      },
    ]);
    await assert.rejects(cardFor("NO-SUCH-QUOTE"), { code: "not_found" });
    await assert.rejects(
      purchaseCard(authorize(buyer, "mainnet"), number, installation),
      { code: "not_found" },
    );
    await assert.rejects(
      purchaseCard(
        authorize({ ...buyer, walletId: other.walletId }),
        number,
        installation,
      ),
      { code: "not_found" },
    );
    const review = Buffer.from(
      `Signed review of ${number}. Approved draft ${draftSha}.\nSources\n- FW-18 original quote ${hash(source)}\n- Comparison ${compId} ${hash(comparison)}\nDelivered total AUD 44.00 including GST and freight.`,
    );
    const reviewId = await acceptedFile("signed-review.md", review);
    const terms = {
      deliveryDate: "2027-05-04",
      amountMinor: 4400,
      currency: "AUD" as const,
      includesGst: true,
      includesFreight: true,
    };
    const link: Extract<UsageCommand, { action: "link" }> = {
      action: "link",
      expectedWorkspaceId: buyer.id,
      requestId,
      comparisonJobId: compId,
      reviewJobId: reviewId,
      reference: "FW-18",
      supplierWorkspaceId: supplier.id,
      terms,
      file: file("offer.pdf", source),
      requiredDeliveryDate: "2027-05-05",
    };
    assert.equal(
      (await buyerOverview(db, buyer, requestId)).candidates.length,
      1,
    );
    await assert.rejects(buyerOverview(db, supplier, requestId), /unavailable/);
    await assert.rejects(linkOriginal(db, other, link), /unavailable/);
    await assert.rejects(
      linkOriginal(db, buyer, { ...link, supplierWorkspaceId: buyer.id }),
      /separate/,
    );
    await assert.rejects(
      linkOriginal(db, buyer, { ...link, file: file("wrong.pdf", comparison) }),
      /same source citation/,
    );
    await assert.rejects(
      linkOriginal(db, buyer, { ...link, requiredDeliveryDate: "2027-05-08" }),
      /requirement/,
    );
    const linked = await linkOriginal(db, buyer, link);
    assert.equal((await linkOriginal(db, buyer, link)).id, linked.id);
    const v1 = await cardFor("fw-18");
    assert.ok("subtitle" in v1);
    assert.equal(v1.subtitle, "FW-18 · Supplier");
    assert.equal(v1.compareReference, "FW-18");
    assert.match(v1.notice, /only saved version/);
    assert.deepEqual(
      v1.facts.find(({ label }) => label === "Supplier quote"),
      {
        label: "Supplier quote",
        value: "Version 1",
      },
    );
    assert.match(
      v1.facts.find(({ label }) => label === "Buyer deadline")!.value,
      /Delivery meets deadline/,
    );
    assert.equal(
      v1.links[1].url,
      `https://agents-sandbox.example/agent-jobs/${compId}`,
    );
    assert.equal(
      v1.links[2].url,
      `https://agents-sandbox.example/agent-jobs/${reviewId}`,
    );
    await assert.rejects(
      purchaseCard(authorize(supplier), "FW-18", installation),
      { code: "not_found" },
    );
    await assert.rejects(
      purchaseCard(authorize(supplier), number, installation),
      { code: "not_found" },
    );
    await assert.rejects(
      linkOriginal(db, buyer, { ...link, supplierWorkspaceId: other.id }),
      /different supplier/,
    );
    assert.deepEqual(await supplierDocuments(db, other), []);
    const [incoming] = await supplierDocuments(db, supplier);
    assert.deepEqual(Object.keys(incoming).sort(), [
      "buyerName",
      "id",
      "reference",
      "supplierName",
      "versions",
    ]);
    assert.deepEqual(
      (await readQuoteFile(db, supplier, linked.id, 1)).contents,
      source,
    );
    await assert.rejects(readQuoteFile(db, other, linked.id, 1), /unavailable/);
    const replacement = await pdf([
      "Revised quote FW-18",
      "Delivery guaranteed by 6 May 2027",
      "Delivered total AUD 44.00, including GST and freight.",
    ]);
    const rev: Extract<UsageCommand, { action: "revise" }> = {
      action: "revise",
      documentId: linked.id,
      expectedWorkspaceId: supplier.id,
      expectedVersion: 1,
      operationId: randomUUID(),
      terms: { ...terms, deliveryDate: "2027-05-06" },
      file: file("revised.pdf", replacement),
    };
    const attachment = {
      reference: number,
      pdf: {
        filename: rev.file.filename,
        contentBase64: rev.file.contentBase64,
      },
    };
    const compare = (
      owner: typeof buyer,
      kind: "quote-comparison" | "quote-review-draft",
      network?: WorkspaceNetwork,
    ) =>
      quoteComparisonCard(
        authorize(owner, network),
        attachment,
        installation,
        kind,
      );
    const compared = await compare(buyer, "quote-comparison");
    assert.ok(quoteComparisonOutput.safeParse({ card: compared }).success);
    assert.equal(compared.compareReference, number);
    assert.equal(compared.comparison.attachment.sha256, hash(replacement));
    assert.equal(compared.comparison.deliveryShiftDays, 2);
    assert.equal(compared.comparison.daysAfterDeadline, 1);
    assert.equal(compared.comparison.attachment.matchesSavedVersion, null);
    assert.equal(compared.comparison.reviewed.sha256, hash(source));
    assert.match(
      compared.facts.find(({ label }) => label === "Source")!.value,
      /Supplier submission is unconfirmed/,
    );
    assert.equal(compared.comparison.latestSavedVersion, 1);
    assert.match(compared.notice, /still a draft/);
    const deskDraft = await compare(buyer, "quote-review-draft");
    assert.equal(deskDraft.status, "Unsent draft");
    assert.deepEqual(deskDraft.draft, compared.draft);
    assert.match(
      deskDraft.draft.body,
      /attachment is outside the signed review/,
    );
    assert.match(deskDraft.draft.body, /Keep the purchase request in draft/);
    await assert.rejects(compare(supplier, "quote-comparison"), {
      code: "not_found",
    });
    await assert.rejects(compare(other, "quote-review-draft"), {
      code: "not_found",
    });
    await assert.rejects(compare(buyer, "quote-comparison", "mainnet"), {
      code: "not_found",
    });
    assert.deepEqual(
      (await supplierDocuments(db, supplier))[0].versions,
      linked.versions,
    );
    await assert.rejects(addRevision(db, buyer, rev), /unavailable/);
    await assert.rejects(addRevision(db, other, rev), /unavailable/);
    await assert.rejects(
      addRevision(db, supplier, {
        ...rev,
        terms: { ...rev.terms, deliveryDate: "2027-05-07" },
      }),
      /printed/,
    );
    await assert.rejects(
      addRevision(db, supplier, {
        ...rev,
        terms: { ...rev.terms, amountMinor: 7777 },
      }),
      /total/,
    );
    const revised = await addRevision(db, supplier, rev);
    const exactSupplierMatch = await compare(buyer, "quote-comparison");
    assert.equal(
      exactSupplierMatch.comparison.attachment.matchesSavedVersion,
      2,
    );
    assert.match(
      exactSupplierMatch.facts.find(({ label }) => label === "Source")!.value,
      /Exact byte match to supplier-submitted version 2/,
    );
    assert.equal(exactSupplierMatch.comparison.deliveryShiftDays, 0);
    assert.equal(exactSupplierMatch.comparison.daysAfterDeadline, 1);
    assert.equal(exactSupplierMatch.comparison.saved.sha256, hash(replacement));
    assert.equal(exactSupplierMatch.comparison.reviewed.sha256, hash(source));
    const buyerRevision = await pdf([
      "Quote FW-18 / Revision 3",
      "Guaranteed delivery by 8 May 2027",
      "Delivered total AUD 49.00 including GST, excluding freight.",
    ]);
    const proposed = await quoteComparisonCard(
      authorize(buyer),
      {
        reference: "FW-18",
        pdf: {
          filename: "proposal.pdf",
          contentBase64: buyerRevision.toString("base64"),
        },
      },
      installation,
      "quote-comparison",
    );
    assert.equal(proposed.comparison.saved.version, 2);
    assert.equal(proposed.comparison.reviewed.version, 1);
    assert.equal(proposed.comparison.deliveryShiftDays, 2);
    assert.equal(proposed.comparison.daysAfterDeadline, 3);
    assert.equal(proposed.comparison.attachment.matchesSavedVersion, null);
    assert.equal(proposed.comparison.attachment.terms.includesFreight, false);
    assert.match(proposed.draft.body, /6 May 2027 in saved quote version 2/);
    assert.match(
      proposed.draft.body,
      /signed desk review covers saved quote version 1/,
    );
    assert.deepEqual(
      revised.versions.map((v) => v.version),
      [1, 2],
    );
    assert.deepEqual(
      (await addRevision(db, supplier, rev)).versions,
      revised.versions,
    );
    await assert.rejects(
      addRevision(db, supplier, {
        ...rev,
        file: file("different.pdf", source),
      }),
      /different inputs/,
    );
    await assert.rejects(
      addRevision(db, supplier, { ...rev, operationId: randomUUID() }),
      /newer quote/,
    );
    await assert.rejects(
      addRevision(db, supplier, {
        ...rev,
        expectedVersion: 2,
        operationId: randomUUID(),
      }),
      /already belong/,
    );
    const [seen] = (await buyerOverview(db, buyer, requestId)).documents;
    assert.equal(seen.reviewedVersion, 1);
    assert.equal(seen.review.sha256, hash(review));
    assert.equal(seen.requiredDeliveryDate, "2027-05-05");
    assert.deepEqual(
      seen.versions.map((v) => v.terms.deliveryDate),
      ["2027-05-04", "2027-05-06"],
    );
    assert.deepEqual(
      seen.versions.map((v) => v.terms.amountMinor),
      [4400, 4400],
    );
    process.env.SIGNUDOC_APP = "agents";
    const revisedCard = await purchaseCard(
      authorize(buyer),
      number,
      "https://preview-agents.example",
    );
    assert.equal(revisedCard.status, "Draft");
    assert.match(revisedCard.notice, /version 2 needs a fresh review/);
    assert.deepEqual(revisedCard.facts, [
      { label: "Supplier quote", value: "Version 2", previous: "Version 1" },
      {
        label: "Guaranteed delivery",
        value: "6 May 2027",
        previous: "4 May 2027",
      },
      {
        label: "Buyer deadline",
        value: "5 May 2027 · Delivery falls after deadline",
      },
      {
        label: "Delivered total",
        value: "A$44.00 · GST included, freight included · Unchanged",
      },
      { label: "Signed desk review", value: "Covers original quote version 1" },
    ]);
    assert.equal(
      revisedCard.links[0].url,
      `https://preview-agents.example/workspace/receiving-desk?request=${requestId}`,
    );
    assert.deepEqual(
      (await readQuoteFile(db, buyer, linked.id, 2)).contents,
      replacement,
    );
    assert.deepEqual(
      (
        await db.query("select * from agent_receiving_requests where id=$1", [
          requestId,
        ])
      ).rows[0],
      before,
    );
    for (const [kind, bytes] of [
      ["quote", source],
      ["comparison", comparison],
      ["review", review],
    ] as const) {
      assert.deepEqual(await documentUses(db, buyer, hash(bytes)), [
        { kind, number, reference: "FW-18", requestId, version: 1 },
      ]);
      assert.deepEqual(await documentUses(db, supplier, hash(bytes)), []);
    }
    assert.deepEqual(await documentUses(db, buyer, hash(replacement)), []);
    const differentBasis = await pdf([
      "Revised quote FW-18",
      "Delivery guaranteed by 5 May 2027",
      "Delivered total AUD 44.00, including GST, excluding freight.",
    ]);
    await addRevision(db, supplier, {
      ...rev,
      expectedVersion: 2,
      operationId: randomUUID(),
      terms: { ...terms, deliveryDate: "2027-05-05", includesFreight: false },
      file: file("revised-cost-basis.pdf", differentBasis),
    });
    const v3 = await cardFor(number);
    assert.deepEqual(
      v3.facts.find(({ label }) => label === "Delivered total"),
      {
        label: "Delivered total",
        value: "A$44.00 · GST included, freight excluded",
        previous: "A$44.00 · GST included, freight included",
      },
    );
    assert.match(
      v3.facts.find(({ label }) => label === "Buyer deadline")!.value,
      /Delivery meets deadline/,
    );
    const duplicateRequest = randomUUID();
    await db.query(
      `insert into agent_receiving_requests(id,desk_id,approval_id,permission_id,binding_digest,action,deliverable,receipt)
      select $1,desk_id,$2,permission_id,binding_digest,action,deliverable,receipt from agent_receiving_requests where id=$3`,
      [duplicateRequest, randomUUID(), requestId],
    );
    await db.query(
      `insert into agent_quote_source_uses(source_id,request_id,draft_sha256,required_delivery_date,comparison,review)
      select source_id,$1,draft_sha256,required_delivery_date,comparison,review from agent_quote_source_uses where request_id=$2`,
      [duplicateRequest, requestId],
    );
    await assert.rejects(cardFor("FW-18"), /More than one purchase request/);
    // A changed signature on either artifact invalidates future evidence linking.
    await db.query(
      `update private_agent_job_events set seller_proof=jsonb_set(seller_proof,'{signature}',to_jsonb('invalid'::text)) where job_id=$1 and kind='deliver'`,
      [reviewId],
    );
    await assert.rejects(linkOriginal(db, buyer, link), /signature/);
    await db.query(
      `update private_agent_job_events set seller_proof=jsonb_set(seller_proof,'{signature}',to_jsonb('invalid'::text)) where job_id=$1 and kind='deliver'`,
      [compId],
    );
    await assert.rejects(buyerOverview(db, buyer, requestId), /signature/);
    await assert.rejects(cardFor(number), /signature/);
  } finally {
    try {
      await withTransaction(async (client) => {
        // Quote uses and versions must be removed before their source and workspaces.
        const sources = `select id from agent_quote_sources
          where buyer_id = any($1::text[])`;
        await client.query(
          `delete from agent_quote_source_uses where source_id in (${sources})`,
          [workspaceIds],
        );
        await client.query(
          `delete from agent_quote_source_versions where source_id in (${sources})`,
          [workspaceIds],
        );
        await client.query(
          "delete from agent_quote_sources where buyer_id = any($1::text[])",
          [workspaceIds],
        );
        await client.query(
          `delete from agent_receiving_requests where desk_id in (
            select id from agent_receiving_desks where workspace_id = any($1::text[])
          )`,
          [workspaceIds],
        );
        await client.query(
          "delete from dual_workspaces where id = any($1::text[])",
          [workspaceIds],
        );
      }, db);
    } finally {
      await db.end();
    }
  }
});
