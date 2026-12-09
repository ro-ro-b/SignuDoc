import {
  validateWorkflowDeclaration,
  workflowSha256,
} from "../agent-workflows/definition.ts";
import { queryMany, type DbExecutor } from "../db/connection.ts";
import { sha256 } from "../private-agent-room/protocol.ts";
import {
  readJobsWithWorkflowPin,
  type PrivateJobProgress,
} from "../private-agent-room/store.ts";
import { signuDocProductHref } from "../signudoc-app-links.ts";
import type { ProgressRecord } from "./types.ts";

const pdfPinNames = new Set([
  "pdf_sha256",
  "original_pdf_sha256",
  "revised_pdf_sha256",
]);

type SignedWorkflow = Pick<
  PrivateJobProgress,
  "signedWorkflow" | "workflowSha256"
>;

type SealedAgreement = { id: string; sha256: string };

async function signedPdfPins(job: SignedWorkflow): Promise<string[]> {
  if (!job.signedWorkflow || !sha256.safeParse(job.workflowSha256).success)
    return [];

  try {
    const declaration = validateWorkflowDeclaration(job.signedWorkflow);
    if ((await workflowSha256(declaration)) !== job.workflowSha256) return [];

    const hashes = new Set<string>();
    for (const { name, type } of declaration.definition.inputs) {
      if (type !== "string" || !pdfPinNames.has(name)) continue;
      const pin = sha256.safeParse(declaration.inputs[name]);
      if (pin.success) hashes.add(pin.data);
    }
    return [...hashes];
  } catch {
    return [];
  }
}

// Check every sealed candidate in the owner's workspace. A hash used by more
// than one envelope cannot identify a particular agreement.
function uniqueSealedAgreements(
  db: DbExecutor,
  workspaceId: string,
  hashes: readonly string[],
) {
  return queryMany<SealedAgreement>(
    db,
    `select min(id) as id, signed_pdf_sha256 as sha256
     from envelopes
     where workspace_id=$1 and signed_pdf_sha256=any($2::text[])
       and status='completed' and completed_at is not null and signed_pdf_key<>''
     group by signed_pdf_sha256 having count(*)=1
     order by signed_pdf_sha256`,
    [workspaceId, hashes],
  );
}

export async function readRelatedWorkspaceAgreements(
  db: DbExecutor,
  workspaceId: string,
  job: SignedWorkflow,
  readSealedAgreement: (
    candidate: SealedAgreement,
  ) => Promise<ProgressRecord | undefined>,
) {
  const pins = await signedPdfPins(job);
  if (!pins.length) return [];

  const candidates = await uniqueSealedAgreements(db, workspaceId, pins);
  const related = [];
  for (const candidate of candidates) {
    const agreement = await readSealedAgreement(candidate);
    if (!agreement) continue;
    const href = signuDocProductHref("agreements", agreement.href);
    if (!href) continue;
    related.push({
      id: agreement.id,
      title: agreement.title,
      kind: "agreement" as const,
      href,
      sha256: candidate.sha256,
    });
  }
  return related;
}

export async function readRelatedWorkspaceJobs(
  db: DbExecutor,
  workspaceId: string,
  organizationId: string,
  agreementId: string,
  agreementSha256: string,
) {
  if (!sha256.safeParse(agreementSha256).success) return [];

  const [unique] = await uniqueSealedAgreements(db, workspaceId, [
    agreementSha256,
  ]);
  if (unique?.id !== agreementId) return [];

  const candidates = await readJobsWithWorkflowPin(
    db,
    workspaceId,
    organizationId,
    agreementSha256,
    [...pdfPinNames],
  );
  const related = [];
  for (const candidate of candidates) {
    if (!(await signedPdfPins(candidate)).includes(agreementSha256)) continue;
    const href = signuDocProductHref("agents", `/agent-jobs/${candidate.jobId}`);
    if (!href) continue;
    related.push({
      id: candidate.jobId,
      title: candidate.title,
      kind: "job" as const,
      href,
      sha256: agreementSha256,
    });
  }
  return related;
}
