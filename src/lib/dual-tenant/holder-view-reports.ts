import type { DbExecutor } from "../db/connection.ts";
import { TENANT_EVIDENCE_KIND } from "./agreement.ts";
import {
  HEX64_PATTERN,
  positionOfStage,
  TENANT_V2_SNAPSHOT_SCHEMA,
  type StageSnapshot,
} from "./protocol.ts";
import { isPlainObject, isTenantV2Snapshot, sha256Hex } from "./snapshot.ts";
import { readSignerEvidence } from "./store.ts";

/** Derive the private receipt summary from evidence bound to the confirmed signing stages. */
export async function readHolderViewReports(
  database: DbExecutor,
  envelopeId: string,
  stages: readonly { stage: string; snapshot: StageSnapshot }[],
): Promise<number[] | undefined> {
  const reports = await Promise.all(
    stages.slice(1, -1).map(async ({ stage, snapshot }, index) => {
      const position = index + 1;
      if (positionOfStage(stage) !== position || !isTenantV2Snapshot(snapshot))
        return null;

      const stored = await readSignerEvidence(database, envelopeId, position);
      if (
        !stored ||
        stored.envelopeId !== envelopeId ||
        stored.position !== position ||
        stored.stage !== stage ||
        stored.evidenceSha256 !== snapshot.evidence_sha256 ||
        sha256Hex(stored.evidence) !== snapshot.evidence_sha256
      )
        return null;

      let evidence: unknown;
      try {
        evidence = JSON.parse(stored.evidence.toString("utf8"));
      } catch {
        return null;
      }
      if (
        !isPlainObject(evidence) ||
        evidence.kind !== TENANT_EVIDENCE_KIND ||
        evidence.schema !== TENANT_V2_SNAPSHOT_SCHEMA ||
        evidence.envelope_id !== envelopeId ||
        evidence.position !== position ||
        evidence.stage !== stage ||
        evidence.decision !== "signed" ||
        !isPlainObject(evidence.signature)
      )
        return null;

      const report = evidence.signature.browser_presented_view_sha256;
      if (report === undefined) return false;
      return typeof report === "string" && HEX64_PATTERN.test(report)
        ? true
        : null;
    }),
  );

  // A missing or unverified opening prevents a conclusive summary.
  return reports.length && reports.every((reported) => reported !== null)
    ? reports.flatMap((reported, index) => (reported ? [index + 1] : []))
    : undefined;
}
