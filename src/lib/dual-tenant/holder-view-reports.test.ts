import assert from "node:assert/strict";
import { test } from "node:test";

import type { DbExecutor } from "../db/connection.ts";
import { TENANT_EVIDENCE_KIND } from "./agreement.ts";
import { readHolderViewReports } from "./holder-view-reports.ts";
import { signedStageOf, TENANT_V2_SNAPSHOT_SCHEMA } from "./protocol.ts";
import { buildTenantV2Snapshot, sha256Hex } from "./snapshot.ts";

function fixture(...viewReports: (string | undefined)[]) {
  const envelopeId = "fictional-envelope";
  const statics = {
    businessRef: "SDT-0123456789AB",
    organizationId: "a".repeat(24),
    sourceSha256: "b".repeat(64),
    manifestSha256: "c".repeat(64),
    signerCount: viewReports.length,
  };
  const rows = viewReports.map((report, index) => {
    const position = index + 1;
    const stage = signedStageOf(position);
    const evidence = Buffer.from(
      JSON.stringify({
        kind: TENANT_EVIDENCE_KIND,
        schema: TENANT_V2_SNAPSHOT_SCHEMA,
        envelope_id: envelopeId,
        position,
        stage,
        decision: "signed",
        signature: { browser_presented_view_sha256: report },
      }),
    );
    return {
      envelopeId,
      position,
      stage,
      evidence,
      evidenceSha256: sha256Hex(evidence),
    };
  });
  const stages = [
    { stage: "issued", snapshot: buildTenantV2Snapshot(statics, "issued", {}) },
    ...rows.map(({ position, stage, evidenceSha256 }) => ({
      stage,
      snapshot: buildTenantV2Snapshot(statics, stage, {
        evidence: evidenceSha256,
        previous: rows[position - 2]?.evidenceSha256,
      }),
    })),
    {
      stage: "completed",
      snapshot: buildTenantV2Snapshot(statics, "completed", {
        evidence: rows.at(-1)!.evidenceSha256,
        previous: rows.at(-2)?.evidenceSha256,
        final: "d".repeat(64),
      }),
    },
  ];
  const database = {
    async query(sql: string, [id, position]: [string, number]) {
      assert.match(sql, /WHERE envelope_id = \$1 AND position = \$2/);
      assert.equal(id, envelopeId);
      const row = rows[position - 1];
      return { rows: row ? [row] : [] };
    },
  } as unknown as DbExecutor;
  return {
    rows,
    read: () => readHolderViewReports(database, envelopeId, stages),
  };
}

test("the holder summary exposes only guest positions with a matched report", async () => {
  assert.deepEqual(
    await fixture("a".repeat(64), undefined, "b".repeat(64)).read(),
    [1, 3],
  );
  assert.deepEqual(await fixture(undefined).read(), []);
});

test("a missing, altered or unrecognised evidence opening omits the holder summary", async () => {
  const missing = fixture("a".repeat(64), undefined);
  missing.rows.pop();
  assert.equal(await missing.read(), undefined);

  const altered = fixture("a".repeat(64));
  altered.rows[0]!.evidence[0] ^= 1;
  assert.equal(await altered.read(), undefined);

  assert.equal(await fixture("not a digest").read(), undefined);
});
