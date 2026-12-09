import { queryOne } from "../db/connection.ts";
import {
  DownloadAccessError,
  getWorkspaceVerificationBundleDownload,
} from "../downloads.ts";
import type { SignerCheckMethod } from "../signer-checks.ts";
import type { TenantContext } from "./context.ts";
import { workspaceNetworkName } from "./mainnet-feature.ts";
import { isPrivateFingerprintMode } from "./private-fingerprint.ts";
import { readSignedGuest } from "./signed-guest.ts";
import {
  MAX_VERIFICATION_BUNDLE_PDF_BYTES,
  MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES,
  type VerificationBundleDownload,
} from "./verification-bundle.ts";

export type GuestCompletion = {
  title: string;
  networkName: "Dual Sandbox" | "Dual Mainnet";
  state: "waiting" | "confirming" | "ready" | "closed";
  nextSignerPosition?: number;
  remainingSigners?: number;
  reference?: string;
  verificationPath?: string;
  bundleAvailable?: boolean;
};

type CompletionRow = {
  status: string;
  closed: boolean;
  remainingSigners: number;
  nextSignerPosition: number | null;
  released: boolean;
  reference: string;
  nativeMode: string;
};

async function readCompletion(
  context: TenantContext | null,
  token: string,
  verifiedMethods: readonly SignerCheckMethod[],
) {
  if (!context) return null;
  const guest = await readSignedGuest(context, token, verifiedMethods);
  if (!guest) return null;

  const facts = await queryOne<CompletionRow>(
    context.database,
    `
      SELECT e.status, a.business_ref AS reference, a.native_mode AS "nativeMode",
             (e.status IN ('declined', 'voided') OR closure.intent IS NOT NULL) AS closed,
             peers.remaining AS "remainingSigners",
             CASE WHEN e.tenant_routing = 'ordered'
                       AND coalesce(convert_from(a.manifest, 'UTF8')::jsonb->>'routing', 'ordered') = 'ordered'
                  THEN peers.next_position
             END AS "nextSignerPosition",
             (e.status = 'completed' AND e.completed_at IS NOT NULL
               AND e.signed_pdf_key IS NOT NULL AND e.signed_pdf_sha256 IS NOT NULL
               AND a.completion_released_at IS NOT NULL AND a.registration IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM dual_tenant_writes w
                 WHERE w.envelope_id = e.id AND w.step = 'completed'
                   AND w.settled = 'confirmed' AND w.confirmed_at IS NOT NULL
                   AND w.result_id IS NOT NULL AND w.snapshot->>'final_sha256' = e.signed_pdf_sha256
               )) AS released
      FROM dual_tenant_agreements a
      JOIN envelopes e ON e.id = a.envelope_id AND e.workspace_id = a.workspace_id
      LEFT JOIN dual_tenant_closure_policies closure ON closure.envelope_id = e.id
      CROSS JOIN LATERAL (
        SELECT count(*)::integer AS remaining, min(s.sign_order) AS next_position
        FROM signers s
        WHERE s.envelope_id = e.id AND s.role = 'signer'
          AND s.status IN ('pending', 'notified')
      ) peers
      WHERE e.id = $1 AND e.workspace_id = $2
        AND NOT dual_tenant_withdrawal_held(e.id)
    `,
    [guest.envelopeId, guest.workspaceId],
  );
  if (!facts) return null;

  const base = {
    title: guest.title,
    networkName: workspaceNetworkName(context),
  };
  let completion: GuestCompletion;
  if (facts.closed) {
    completion = { ...base, state: "closed" };
  } else if (facts.status === "sent" && facts.remainingSigners > 0) {
    completion = {
      ...base,
      state: "waiting",
      remainingSigners: facts.remainingSigners,
      ...(facts.nextSignerPosition === null
        ? {}
        : { nextSignerPosition: facts.nextSignerPosition }),
    };
  } else if (facts.released && facts.remainingSigners === 0) {
    completion = {
      ...base,
      state: "ready",
      reference: facts.reference,
      verificationPath: isPrivateFingerprintMode(facts.nativeMode)
        ? "/verify/tenant"
        : `/verify/tenant?ref=${encodeURIComponent(facts.reference)}`,
    };
  } else {
    completion = { ...base, state: "confirming" };
  }

  return {
    completion,
    guest,
    privateReceipt: isPrivateFingerprintMode(facts.nativeMode),
  };
}

async function readyBundle(
  context: TenantContext,
  view: NonNullable<Awaited<ReturnType<typeof readCompletion>>>,
): Promise<VerificationBundleDownload | null> {
  if (view.completion.state !== "ready" || !view.privateReceipt) return null;

  try {
    const bundle = await getWorkspaceVerificationBundleDownload(
      view.guest.workspaceId,
      view.guest.envelopeId,
      context.database,
      { enrollLegacy: false },
    );
    return Buffer.byteLength(bundle.holderReceipt) <=
      MAX_VERIFICATION_BUNDLE_RECEIPT_BYTES
      ? bundle
      : null;
  } catch (error) {
    if (
      error instanceof DownloadAccessError &&
      [404, 409].includes(error.statusCode)
    )
      return null;
    throw error;
  }
}

export async function readGuestCompletion(
  context: TenantContext | null,
  token: string,
  verifiedMethods: readonly SignerCheckMethod[],
): Promise<GuestCompletion | null> {
  if (!context) return null;
  const view = await readCompletion(context, token, verifiedMethods);
  if (!view || view.completion.state !== "ready")
    return view?.completion ?? null;

  const bundle = await readyBundle(context, view);
  const stored = bundle ? await context.storage().headObject(bundle.key) : null;
  const size = stored?.contentLength ?? 0;
  return {
    ...view.completion,
    bundleAvailable: Boolean(
      stored?.exists && size > 0 && size <= MAX_VERIFICATION_BUNDLE_PDF_BYTES,
    ),
  };
}

export async function readGuestVerificationBundle(
  context: TenantContext | null,
  token: string,
  verifiedMethods: readonly SignerCheckMethod[],
): Promise<VerificationBundleDownload | null> {
  if (!context) return null;
  const view = await readCompletion(context, token, verifiedMethods);
  return view ? readyBundle(context, view) : null;
}
