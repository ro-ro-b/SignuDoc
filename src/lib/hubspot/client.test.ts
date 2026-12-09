import assert from "node:assert/strict";
import { test } from "node:test";
import { hubspot } from "./client.ts";
const setup = { workspaceId: "demo", portalId: "818", token: "fixture-only" };
test("only exact numeric records can reach the registered API; transport remains private and never follows redirects", async () => {
  const calls: { url: string; opts: RequestInit | undefined }[] = [];
  const crm = hubspot(setup, async (u, opts) => {
    calls.push({ url: String(u), opts });
    return Response.json({
      id: "17",
      archived: false,
      properties: {
        dealname: "Selected deal",
        signudoc_public_reference: null,
        signudoc_completion_receipt: null,
      },
      associations: { contacts: { results: [{ id: "55" }] } },
    });
  });
  await assert.rejects(crm.deal("17/other", "55"));
  await assert.rejects(crm.deal("17", "wrong"));
  await assert.rejects(crm.contact("17?include=true"));
  assert.equal(calls.length, 0);
  const d = await crm.deal("17", "55");
  assert.equal(d.name, "Selected deal");
  const { url, opts } = calls[0]!;
  assert.equal(
    url,
    "https://api.hubapi.com/crm/objects/2026-09/deals/17?associations=contacts&properties=dealname,signudoc_public_reference,signudoc_completion_receipt",
  );
  assert.equal(opts?.redirect, "error");
  assert.equal(opts?.cache, "no-store");
  assert.ok(opts?.signal);
  assert.equal(
    new Headers(opts?.headers).get("authorization"),
    "Bearer fixture-only",
  );
  assert.deepEqual(crm.binding, { workspaceId: "demo", portalId: "818" });
});
test("absent configured properties, a different returned record and archived deals hold the workflow", async () => {
  const p = {
      dealname: "Selected",
      signudoc_public_reference: null,
      signudoc_completion_receipt: null,
    },
    a = { contacts: { results: [{ id: "10" }] } };
  for (const row of [
    { id: "9", archived: true, properties: p, associations: a },
    { id: "8", archived: false, properties: p, associations: a },
    {
      id: "9",
      archived: false,
      properties: { dealname: "Selected" },
      associations: a,
    },
    {
      id: "9",
      archived: false,
      properties: p,
      associations: { contacts: { results: [] } },
    },
  ]) {
    const crm = hubspot(setup, async () => Response.json(row));
    await assert.rejects(crm.deal("9", "10"));
  }
});
