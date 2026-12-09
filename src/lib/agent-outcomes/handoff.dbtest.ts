import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { DbPool } from "../db/connection.ts";
import { openTestDatabase } from "../db/test-database.ts";
import type { SenderPresence } from "../dual-tenant/authority.ts";
import { tenantContextFrom } from "../dual-tenant/context.ts";
import { DEFAULT_CONSOLE_URL_TEMPLATE } from "../dual-workspace/config.ts";
import { WorkspaceAccess } from "../dual-workspace/console.ts";
import { deriveWorkspaceKey, randomId } from "../dual-workspace/crypto.ts";
import { DualStandIn } from "../dual-workspace/stand-in.ts";
import {
  allowDelivery,
  deskOverview,
  registerIssuer,
  revokeDelivery,
} from "./desks.ts";
import {
  outcomeApprovalFingerprint,
  proveOutcomeOwner,
  publishOutcomeApproval,
  verifyOutcomeApproval,
} from "./dual.ts";
import { venueOutcomeExample, venueRevisedSource } from "./examples.ts";
import { approveOutcome } from "./handoff.ts";
import { listOutcomes, readOutcome, saveOutcome } from "./records.ts";
import {
  authenticDelivery,
  parseDelivery,
  receiveOutcome,
  transportSignature,
  type DeliveryEnvelope,
} from "./receiver.ts";

function createFixture(database: DbPool) {
  const now = () => 1_796_000_000_000;
  const dual = new DualStandIn({ now });
  const { key, keyId } = deriveWorkspaceKey(
    "disposable outcome handoff acceptance key",
  );
  const context = tenantContextFrom(
    {
      bases: dual.bases,
      consoleUrlTemplate: DEFAULT_CONSOLE_URL_TEMPLATE,
      fqdnSuffix: "signudoc.test",
      key,
      keyId,
      secureCookies: true,
      standIn: true,
    },
    {
      database,
      now,
      sleep: async () => {},
      settleDelaysMs: [],
      transport: {
        bases: dual.bases,
        fetch: dual.fetch,
        sleep: async () => {},
      },
    },
  );
  context.workspace.transport.fetch = dual.fetch;

  async function createOwner(name: string): Promise<SenderPresence> {
    const slug = `outcome-${randomUUID()}`;
    const email = `${slug}@example.test`;
    const fqdn = `${slug}.signudoc.test`;
    async function post<T>(
      path: string,
      body: unknown,
      token?: string,
      base = dual.bases.identity,
    ): Promise<T> {
      const response = await dual.fetch(new URL(path, base), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      return response.json();
    }
    const wallet = await post<{
      access_token: string;
      wallet: { id: string; account: { address: string } };
    }>("/organizations/wallets", { email });
    await post("/auth/verify", {
      email,
      code: dual.latestCode(email, "confirm"),
    });
    const { id: organizationId } = await post<{ id: string }>(
      "/organizations",
      { fqdn, name },
      wallet.access_token,
    );
    const { access_token: accessToken } = await post<{ access_token: string }>(
      "/organizations/switch",
      { id: organizationId },
      wallet.access_token,
    );
    await post(
      `/organizations/${organizationId}/faucet`,
      undefined,
      accessToken,
      dual.bases.sandbox,
    );

    const id = randomId("ws");
    const walletId = wallet.wallet.id;
    const walletAddress = wallet.wallet.account.address;
    const workspace = {
      id,
      organizationId,
      organizationName: name,
      status: "active" as const,
      fqdn,
      walletId,
      walletAddress,
      lastProblem: null,
      activatedAt: now(),
      createdAt: now(),
      updatedAt: now(),
      dispatchedAt: now(),
    };
    await database.query(
      `insert into dual_workspaces
        (id,wallet_id,wallet_address,organization_id,organization_name,fqdn,status,created_at,updated_at)
       values ($1,$2,$3,$4,$5,$6,'active',$7,$7)`,
      [id, walletId, walletAddress, organizationId, name, fqdn, now()],
    );
    const session: SenderPresence["session"] = {
      row: {
        id: `test-${id}`,
        role: "owner",
        stage: "active",
        walletId,
        workspaceId: id,
        accessOrgId: organizationId,
        accessExpiresAt: now() + 60_000,
        createdAt: now(),
        expiresAt: now() + 60_000,
        lastSeenAt: now(),
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        version: 1,
        sealed: Buffer.alloc(0),
        keyId,
      },
      secrets: {
        accessToken,
        creationConsentAt: null,
        email,
        memberChoices: null,
        organizationName: name,
        ownedElsewhere: null,
        refreshToken: null,
        walletAddress,
      },
    };
    return {
      workspace,
      session,
      access: new WorkspaceAccess(context.workspace, session, organizationId),
    };
  }

  return { context, createOwner, dual };
}

test("the approved current draft reaches one independent desk request after concurrent delivery and a lost confirmation", async (t) => {
  const db = await openTestDatabase();
  const cleanup: string[] = [];
  t.after(async () => {
    try {
      await db.query("delete from dual_workspaces where id = any($1::text[])", [
        cleanup,
      ]);
    } finally {
      await db.end();
    }
  });
  const { context, createOwner, dual } = createFixture(db);
  const sender = await createOwner("Fictional community events");
  cleanup.push(sender.workspace.id);
  const receiver = await createOwner("Fictional bookings team");
  cleanup.push(receiver.workspace.id);
  const [issuer, receivingOwner] = await Promise.all([
    proveOutcomeOwner(context, sender),
    proveOutcomeOwner(context, receiver),
  ]);
  assert.notEqual(issuer.organizationId, receivingOwner.organizationId);
  assert.notEqual(issuer.address, receivingOwner.address);

  const registered = await registerIssuer(db, sender.workspace, issuer);
  const permissionSettings = {
    code: registered.code,
    action: "booking_request" as const,
    deskName: "Fictional bookings desk",
  };
  const route = await allowDelivery(
    db,
    receiver.workspace,
    receivingOwner,
    permissionSettings,
  );
  assert.equal(route.self, false);
  assert.deepEqual(
    await allowDelivery(
      db,
      receiver.workspace,
      receivingOwner,
      permissionSettings,
    ),
    route,
  );
  await assert.rejects(revokeDelivery(db, sender.workspace, route.id), {
    code: "forbidden",
  });

  const caseId = randomUUID();
  const save = (expectedVersion: number, input: unknown) =>
    saveOutcome(db, sender.workspace, {
      caseId,
      expectedVersion,
      input,
      requestId: randomUUID(),
    });
  const original = await save(0, venueOutcomeExample);
  assert.equal(original.analysis.recommendation.optionId, "harbour-loft");
  const current = await save(original.version, {
    ...venueOutcomeExample,
    sources: [venueRevisedSource, ...venueOutcomeExample.sources.slice(1)],
  });
  assert.deepEqual(current.versions, [2, 1]);
  assert.equal(current.analysis.recommendation.optionId, "banksia-hall");
  assert.match(
    current.analysis.decisionChange!.reason,
    /120 people → 90 people/,
  );
  assert.match(current.analysis.draft.text, /Booking request for Banksia Hall/);
  assert.deepEqual(
    (await readOutcome(db, sender.workspace, caseId, 1)).analysis,
    original.analysis,
  );
  await assert.rejects(readOutcome(db, receiver.workspace, caseId, 2), {
    code: "not_found",
  });
  assert.deepEqual(await listOutcomes(db, receiver.workspace), []);

  let captured: DeliveryEnvelope | undefined;
  let committed: Awaited<ReturnType<typeof receiveOutcome>> | undefined;
  let deliveries = 0;
  const writes = () => [
    dual.count("sandbox", "POST", /^\/templates$/),
    dual.count("sandbox", "POST", /^\/ebus\/execute$/),
  ];
  const ops = {
    prove: proveOutcomeOwner,
    publish: publishOutcomeApproval,
    deliver: async (
      deliveryContext: typeof context,
      envelope: DeliveryEnvelope,
    ) => {
      deliveries++;
      if (captured) {
        assert.deepEqual(envelope, captured);
        return receiveOutcome(deliveryContext, envelope, async () => {
          assert.fail("Identical replay unexpectedly verified a new request");
        });
      }
      captured = structuredClone(envelope);
      assert.equal(envelope.approval.revision, current.version);
      assert.deepEqual(envelope.approval.issuer, issuer);
      const receiverDesk = await deskOverview(db, receiver.workspace);
      assert.deepEqual(envelope.approval.destination, {
        ...receivingOwner,
        workspaceId: receiverDesk.desk!.id,
      });
      const actionChanged = {
        ...envelope,
        deliverable: {
          ...envelope.deliverable,
          action: "publishing_review" as const,
        },
      };
      const draftChanged = {
        ...envelope,
        deliverable: { ...envelope.deliverable, draft: "Substitute draft" },
      };
      const transportKey = deliveryContext.key.key;
      const signature = transportSignature(transportKey, envelope);
      assert.equal(
        authenticDelivery(transportKey, actionChanged, signature),
        false,
      );
      assert.equal(
        authenticDelivery(transportKey, draftChanged, signature),
        false,
      );
      await assert.rejects(receiveOutcome(deliveryContext, actionChanged), {
        code: "forbidden",
      });
      await assert.rejects(receiveOutcome(deliveryContext, draftChanged), {
        code: "mismatch",
      });
      assert.deepEqual(
        (await deskOverview(db, receiver.workspace)).requests,
        [],
      );
      assert.equal(authenticDelivery(transportKey, envelope, signature), true);
      const wire = parseDelivery(JSON.parse(JSON.stringify(envelope)));
      let verified = 0;
      const bothVerified = Promise.withResolvers<void>();
      const verify: typeof verifyOutcomeApproval = async (...args) => {
        const receipt = await verifyOutcomeApproval(...args);
        if (++verified === 2) bothVerified.resolve();
        await bothVerified.promise;
        return receipt;
      };
      const [first, concurrent] = await Promise.all([
        receiveOutcome(deliveryContext, wire, verify),
        receiveOutcome(deliveryContext, wire, verify),
      ]);
      assert.equal(verified, 2);
      assert.deepEqual(concurrent, first);
      committed = first;
      throw new Error("Fictional connection lost after the receiving write");
    },
  };
  const approve = (
    version: number,
    revision: string,
    permissionId = route.id,
  ) =>
    approveOutcome(
      context,
      sender,
      { caseId, version, revision, permissionId },
      ops,
    );

  await assert.rejects(approve(original.version, original.analysis.revision), {
    code: "conflict",
  });
  await assert.rejects(approve(current.version, original.analysis.revision), {
    code: "conflict",
  });
  assert.deepEqual(writes(), [0, 0]);
  assert.equal(deliveries, 0);
  await assert.rejects(approve(current.version, current.analysis.revision), {
    code: "not_ready",
  });
  assert.ok(committed);
  assert.ok(captured);
  assert.deepEqual(writes(), [1, 1]);
  assert.equal((await readOutcome(db, sender.workspace, caseId)).handoff, null);

  const retries = await Promise.allSettled([
    approve(current.version, current.analysis.revision),
    approve(current.version, current.analysis.revision),
  ]);
  const confirmation = retries.find(
    (result) => result.status === "fulfilled",
  )?.value;
  assert.deepEqual(confirmation, committed);
  assert.ok(confirmation);
  for (const retry of retries) {
    if (retry.status === "fulfilled")
      assert.deepEqual(retry.value, confirmation);
    else
      assert.match(
        retry.reason.message,
        /Another pilot record is being checked/,
      );
  }
  assert.match(confirmation.number, /^BOOK-\d{5,}$/);
  assert.deepEqual(
    (await readOutcome(db, sender.workspace, caseId)).handoff,
    confirmation,
  );
  const retriedDeliveries = deliveries;
  assert.deepEqual(
    await approve(current.version, current.analysis.revision),
    confirmation,
  );
  assert.equal(deliveries, retriedDeliveries);
  assert.deepEqual(writes(), [1, 1]);

  const senderDesk = await deskOverview(db, sender.workspace);
  const receiverDesk = await deskOverview(db, receiver.workspace);
  assert.equal(senderDesk.issuerCode, registered.code);
  assert.equal(receiverDesk.issuerCode, null);
  assert.deepEqual(senderDesk.routes, [route]);
  assert.deepEqual(senderDesk.requests, []);
  assert.deepEqual(receiverDesk.permissions, [route]);
  assert.deepEqual(receiverDesk.routes, []);
  assert.equal(receiverDesk.requests.length, 1);
  const request = receiverDesk.requests[0];
  assert.equal(request.recordUrl, confirmation.recordUrl);
  assert.equal(request.objectId, captured.receipt.objectId);
  assert.deepEqual(request.approvalDetails, {
    sender: sender.workspace.organizationName,
    organizationId: captured.approval.issuer.organizationId,
    approvedAt: captured.approval.approvedAt,
    version: current.version,
    deliverableSha256: captured.approval.deliverableSha256,
  });
  assert.deepEqual(request.deliverable, {
    goal: current.input.goal,
    action: "booking_request",
    selectedOption: "Banksia Hall",
    draft: current.analysis.draft.text,
    evidenceRevision: current.analysis.revision,
  });
  assert.doesNotMatch(
    JSON.stringify(receiverDesk.requests),
    /Harbour Loft|Revised capacity reflects|Paperbark Centre/,
  );
  const nativePublic = await dual.fetch(
    new URL(`/public/objects/${request.objectId}`, dual.bases.sandbox),
  );
  assert.equal(nativePublic.status, 200);
  const nativeObject = await nativePublic.json();
  assert.deepEqual(nativeObject.custom, {
    fingerprint: outcomeApprovalFingerprint(captured.approval),
  });
  assert.doesNotMatch(
    JSON.stringify(nativeObject),
    /Banksia Hall|booking_request|Fictional bookings desk/,
  );

  const next = await save(current.version, venueOutcomeExample);
  let staleEnvelope: DeliveryEnvelope | undefined;
  await assert.rejects(
    approveOutcome(
      context,
      sender,
      {
        caseId,
        version: next.version,
        revision: next.analysis.revision,
        permissionId: route.id,
      },
      {
        ...ops,
        deliver: async (deliveryContext, envelope) => {
          staleEnvelope = envelope;
          return receiveOutcome(deliveryContext, envelope, async (...args) => {
            const receipt = await verifyOutcomeApproval(...args);
            await save(next.version, current.input);
            return receipt;
          });
        },
      },
    ),
    { code: "conflict" },
  );
  assert.ok(staleEnvelope);
  assert.deepEqual(writes(), [1, 2]);
  await assert.rejects(receiveOutcome(context, staleEnvelope), {
    code: "conflict",
  });
  assert.equal((await deskOverview(db, receiver.workspace)).requests.length, 1);

  const latest = await readOutcome(db, sender.workspace, caseId);
  assert.equal(latest.version, next.version + 1);
  let revokedEnvelope: DeliveryEnvelope | undefined;
  await assert.rejects(
    approveOutcome(
      context,
      sender,
      {
        caseId,
        version: latest.version,
        revision: latest.analysis.revision,
        permissionId: route.id,
      },
      {
        ...ops,
        deliver: async (deliveryContext, envelope) => {
          revokedEnvelope = envelope;
          return receiveOutcome(deliveryContext, envelope, async (...args) => {
            const receipt = await verifyOutcomeApproval(...args);
            await revokeDelivery(db, receiver.workspace, route.id);
            return receipt;
          });
        },
      },
    ),
    { code: "forbidden" },
  );
  assert.ok(revokedEnvelope);
  assert.deepEqual(writes(), [1, 3]);
  await assert.rejects(receiveOutcome(context, revokedEnvelope), {
    code: "forbidden",
  });
  assert.deepEqual(await receiveOutcome(context, captured), confirmation);
  assert.deepEqual((await deskOverview(db, sender.workspace)).routes, []);
  const revokedDesk = await deskOverview(db, receiver.workspace);
  assert.deepEqual(revokedDesk.permissions, []);
  assert.equal(revokedDesk.requests.length, 1);
});
