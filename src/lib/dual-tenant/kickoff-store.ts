import { queryOne, type DbExecutor } from "../db/connection.ts";
import {
  isClosureDeadlinePreviewCurrent,
  SANDBOX_CLOSURE_REHEARSAL,
} from "../envelope-deadline.ts";
import { PERMITTED_USE_VERSION } from "../permitted-uses.ts";
import { TENANT_DEADLINE_DAYS, TenantError } from "./protocol.ts";

type Network = "sandbox" | "mainnet";
type ClosureWindow = typeof SANDBOX_CLOSURE_REHEARSAL;
export type KickoffTerms = {
  expiresInDays?: number;
  closureDeadline?: number;
  closureWindow?: ClosureWindow;
};

const holdMessages = {
  authority: "The agreement needs its owner to renew its Dual signing authority.",
  closure: "The agreement needs its owner to authorize the reviewed closure policy.",
  deadline: "The reviewed closure deadline has passed.",
  issuance: "The owner needs to resume recording this agreement on Dual.",
  proof: "Review this agreement. Its saved kickoff could not be matched to the current record.",
  rejected: "The required approval was rejected. Invitations will not be sent.",
} as const;
export type KickoffHold = keyof typeof holdMessages;

export type AgreementKickoff = KickoffTerms & {
  consentedAt: number;
  startedAt: number | null;
  permittedUseVersion: string;
  manifestSha256: string;
  network: Network;
  hold: KickoffHold | null;
};

export type AgreementKickoffView = KickoffTerms & {
  state: "pending" | "needs_owner" | "started";
  problem?: string;
  canResume?: boolean;
  requiresOwnerClosure?: true;
  resumeRecording?: true;
};

export function parseKickoffTerms(input: unknown, network: Network): KickoffTerms {
  const invalid = () => new TenantError(
    "invalid_request",
    "Confirm electronic signing and choose a valid signing period before starting this agreement.",
    400,
  );
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const { confirm, expiresInDays, closureDeadline, closureWindow } = input as Record<string, unknown>;
  if (confirm !== true ||
      (closureDeadline !== undefined &&
       (typeof closureDeadline !== "number" || !Number.isSafeInteger(closureDeadline) || closureDeadline <= 0))) {
    throw invalid();
  }
  if (closureWindow !== undefined) {
    if (network !== "sandbox" || closureWindow !== SANDBOX_CLOSURE_REHEARSAL ||
        expiresInDays !== undefined || closureDeadline === undefined) throw invalid();
    return { closureWindow, closureDeadline };
  }
  if (typeof expiresInDays !== "number" || !Number.isInteger(expiresInDays) ||
      expiresInDays < TENANT_DEADLINE_DAYS.min || expiresInDays > TENANT_DEADLINE_DAYS.max) {
    throw invalid();
  }
  return { expiresInDays, ...(closureDeadline === undefined ? {} : { closureDeadline }) };
}

export async function kickoffTableExists(database: DbExecutor) {
  return (await queryOne<{ ready: boolean }>(
    database,
    "SELECT to_regclass('public.dual_tenant_agreement_kickoffs') IS NOT NULL AS ready",
  ))?.ready === true;
}

export async function readAgreementKickoff(database: DbExecutor, envelopeId: string): Promise<AgreementKickoff | null> {
  if (!(await kickoffTableExists(database))) return null;
  const row = await queryOne<{
    consented_at: string;
    started_at: string | null;
    permitted_use_version: string;
    manifest_sha256: string;
    network: Network;
    expires_in_days: number | null;
    closure_deadline: string | null;
    closure_window: ClosureWindow | null;
    hold: KickoffHold | null;
  }>(
    database,
    "SELECT * FROM public.dual_tenant_agreement_kickoffs WHERE envelope_id = $1",
    [envelopeId],
  );
  return row
    ? {
        consentedAt: Number(row.consented_at),
        startedAt: row.started_at === null ? null : Number(row.started_at),
        permittedUseVersion: row.permitted_use_version,
        manifestSha256: row.manifest_sha256,
        network: row.network,
        hold: row.hold,
        ...(row.expires_in_days === null ? {} : { expiresInDays: row.expires_in_days }),
        ...(row.closure_deadline === null ? {} : { closureDeadline: Number(row.closure_deadline) }),
        ...(row.closure_window === null ? {} : { closureWindow: row.closure_window }),
      }
    : null;
}

export async function readAgreementKickoffView(
  database: DbExecutor,
  envelopeId: string,
  status: string,
  now = Date.now(),
): Promise<AgreementKickoffView | undefined> {
  const kickoff = await readAgreementKickoff(database, envelopeId);
  if (!kickoff || (status !== "draft" && kickoff.startedAt === null)) return undefined;
  const { expiresInDays, closureDeadline, closureWindow } = kickoff;
  const hold = closureDeadline !== undefined && closureDeadline <= Math.floor(now / 1000)
    ? "deadline" : kickoff.hold;
  return {
    expiresInDays, closureDeadline, closureWindow,
    state: status !== "draft" ? "started" : hold ? "needs_owner" : "pending",
    ...(status === "draft" && hold ? {
      problem: holdMessages[hold],
      canResume: hold === "authority" || hold === "closure" || hold === "issuance",
    } : {}),
    ...(status === "draft" && hold === "closure" ? { requiresOwnerClosure: true } : {}),
    ...(status === "draft" && hold === "issuance" ? { resumeRecording: true } : {}),
  };
}

/** Under the same row lock as the draft freeze. Repeating it never changes the terms. */
export async function freezeAgreementKickoff(
  database: DbExecutor,
  envelopeId: string,
  manifestSha256: string,
  network: Network,
  terms: KickoffTerms,
  now: number,
) {
  if (!(await kickoffTableExists(database))) {
    throw new TenantError("not_ready", "Starting invitations requires an installed agreement kickoff database migration.", 503);
  }
  const existing = await readAgreementKickoff(database, envelopeId);
  if (existing) {
    if (existing.manifestSha256 !== manifestSha256 || existing.network !== network ||
        existing.expiresInDays !== terms.expiresInDays || existing.closureDeadline !== terms.closureDeadline ||
        existing.closureWindow !== terms.closureWindow) {
      throw new TenantError("conflict", "Resume this agreement with its saved signing terms.", 409);
    }
    return;
  }
  if (terms.closureDeadline !== undefined &&
      !isClosureDeadlinePreviewCurrent(terms.closureDeadline, Math.floor(now / 1000), terms.closureWindow ?? terms.expiresInDays!)) {
    throw new TenantError("conflict", "Refresh the closure deadline and review it before starting.", 409);
  }

  await database.query(
    `INSERT INTO public.dual_tenant_agreement_kickoffs
     (envelope_id, manifest_sha256, network, expires_in_days, closure_deadline, closure_window, consented_at, permitted_use_version, last_checked_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)`,
    [envelopeId, manifestSha256, network, terms.expiresInDays ?? null, terms.closureDeadline ?? null, terms.closureWindow ?? null, now, PERMITTED_USE_VERSION],
  );
}

export async function updateAgreementKickoff(
  database: DbExecutor,
  envelopeId: string,
  hold: KickoffHold | null,
  now: number,
) {
  await database.query(
    `UPDATE public.dual_tenant_agreement_kickoffs k SET hold = $2, last_checked_at = $3
     WHERE k.envelope_id = $1 AND EXISTS (SELECT 1 FROM envelopes e WHERE e.id = k.envelope_id AND e.status = 'draft')`,
    [envelopeId, hold, now],
  );
}

export async function listPendingKickoffs(
  database: DbExecutor,
  limit: number,
  now: number,
  staleLeaseMs: number,
): Promise<string[]> {
  if (!(await kickoffTableExists(database))) return [];
  const rows = await database.query<{ envelope_id: string }>(
    `SELECT k.envelope_id FROM public.dual_tenant_agreement_kickoffs k
     JOIN envelopes e ON e.id = k.envelope_id
     WHERE (k.hold IS NULL AND e.status = 'draft') OR
       (k.started_at IS NOT NULL AND e.status = 'sent' AND e.expires_at > $2 AND EXISTS (
         SELECT 1 FROM public.dual_tenant_invitations i
         JOIN public.signers s ON s.envelope_id = i.envelope_id AND s.id = i.signer_id
         WHERE i.envelope_id = k.envelope_id AND i.predecessor_step = 'issued'
           AND s.status = 'notified' AND (
             i.state IN ('pending', 'failed') OR (i.state = 'leased' AND i.leased_at < $3)
           )
       ))
     ORDER BY k.last_checked_at, k.envelope_id LIMIT $1`,
    [limit, Math.floor(now / 1000), now - staleLeaseMs],
  );
  return rows.rows.map(({ envelope_id }) => envelope_id);
}

export async function touchAgreementKickoff(database: DbExecutor, envelopeId: string, now: number) {
  await database.query(
    "UPDATE public.dual_tenant_agreement_kickoffs SET last_checked_at = $2 WHERE envelope_id = $1",
    [envelopeId, now],
  );
}
