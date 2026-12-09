import type { DbExecutor } from "../db/connection.ts";
import type { EnvSource } from "../utils/env.ts";
import { readAgreementFacts } from "./agreement.ts";
import {
  assertManifestUnchanged,
  confirmStage,
  pinsInForce,
  readBinding,
  readMarker,
  readPins,
  writeMarker,
  type Binding,
} from "./ceremony.ts";
import { enroll, enrollmentTableExists, readEnrollment } from "./enrollment.ts";
import { parsePins, samePins, type DualTransport } from "./ledger.ts";
import {
  DualHumanError,
  isDualHumanFamilyTitle,
  readDualHumanMode,
} from "./protocol.ts";
import { appendJournal, openCeremony, type Ceremony } from "./store.ts";

// The four places the app itself is gated in Dual single-agreement mode.
// Each is called from the app's normal entry point (send, sign, download)
// after that entry point's own authorization, and each does nothing for any
// envelope other than the one agreement the mode is bound to.
//
//   send                the envelope goes out only if it is byte for byte the
//                       agreement whose "issued" snapshot was minted, and Dual
//                       shows exactly that mint
//   supplier signed     the buyer is not given their turn or their invitation
//   buyer signed        the completion emails are not sent
//   downloads           the finished files are not handed out
//
// The last three are lifted by the operator's command, each only after the
// stage before it has been read back from Dual.
//
// An envelope sent through the gate is enrolled in the database in the same
// transaction (enrollment.ts). From then on the last three gates rest on
// that row, not on the environment or the ceremony directory: unset
// DUAL_HUMAN_REF, change it, move or lose the directory, and the envelope
// is still held. Only the operator's release opens it.

type GatedEnvelope = { id: string; title: string };

let transportOverride: DualTransport | null = null;
let envOverride: EnvSource | null = null;

/** For tests: a stand-in for the public Dual reads, and for the environment. */
export function replaceDualHumanSeamsForTests(seams: {
  env?: EnvSource | null;
  transport?: DualTransport | null;
}) {
  if (seams.transport !== undefined) {
    transportOverride = seams.transport;
  }

  if (seams.env !== undefined) {
    envOverride = seams.env;
  }
}

type Bound = { binding: Binding; ceremony: Ceremony };

/**
 * The ceremony this envelope belongs to, or null for every other envelope.
 * Decided by the exact title first, so nothing outside the agreement ever
 * depends on the ceremony directory being readable.
 */
function boundCeremony(envelope: GatedEnvelope): Bound | null {
  const mode = readDualHumanMode(envOverride ?? process.env);

  if (mode.state === "off") {
    return null;
  }

  if (mode.state === "invalid") {
    if (isDualHumanFamilyTitle(envelope.title)) {
      throw new DualHumanError(
        "MODE_MISCONFIGURED",
        `Dual single-agreement mode is switched on but not usable: ${mode.problem}`,
        500,
      );
    }

    return null;
  }

  if (envelope.title !== mode.title) {
    return null;
  }

  const ceremony = openCeremony(mode);
  const binding = readBinding(ceremony);

  return binding?.envelope_id === envelope.id ? { binding, ceremony } : null;
}

/** Records a step in the ceremony journal. Never fails the caller. */
function note(bound: Bound, event: string, data: Record<string, unknown> = {}) {
  try {
    appendJournal(bound.ceremony, "app", event, {
      envelope_id: bound.binding.envelope_id,
      ...data,
    });
  } catch (error) {
    console.error(`[dual-human] could not journal ${event}`, error);
  }
}

export type DualHumanSend = {
  /** Called when the envelope and its first invitation have gone out. */
  noteSent(details: { expiresAt: number; sentAt: number }): void;
  /**
   * Called inside the send transaction, once it holds the envelope's row:
   * what is about to go out is still the frozen agreement.
   */
  recheck(tx: DbExecutor): Promise<void>;
};

/**
 * The send gate. Returns null for an ordinary envelope. For the agreement,
 * returns only after the draft was matched to the frozen manifest and the
 * minted Dual object was read back and matched to the issued snapshot;
 * otherwise throws and nothing is sent.
 */
export async function openDualHumanSend(
  envelope: GatedEnvelope,
  options: { part11: boolean; signatureLevel: string },
  database: DbExecutor,
): Promise<DualHumanSend | null> {
  const mode = readDualHumanMode(envOverride ?? process.env);

  if (mode.state === "off" || !isDualHumanFamilyTitle(envelope.title)) {
    return null;
  }

  if (mode.state === "invalid") {
    throw new DualHumanError(
      "MODE_MISCONFIGURED",
      `Dual single-agreement mode is switched on but not usable: ${mode.problem}`,
      500,
    );
  }

  if (envelope.title !== mode.title) {
    throw new DualHumanError(
      "TITLE_NOT_EXACT",
      `In Dual single-agreement mode the agreement's title must be exactly "${mode.title}".`,
    );
  }

  if (!(await enrollmentTableExists(database))) {
    throw new DualHumanError(
      "MIGRATION_NEEDED",
      "Dual single-agreement mode needs its database table. Apply the migrations (npm run db:migrate) and send again.",
      500,
    );
  }

  const ceremony = openCeremony(mode);
  const binding = readBinding(ceremony);

  if (!binding) {
    throw new DualHumanError(
      "NOT_DERIVED",
      "This agreement's Dual snapshot has not been derived yet. The operator derives it from this prepared draft, mints the Dual object from it, and only then can the envelope be sent.",
    );
  }

  if (binding.envelope_id !== envelope.id) {
    throw new DualHumanError(
      "BOUND_TO_ANOTHER_ENVELOPE",
      `${mode.businessRef} is already bound to a different envelope. One reference records one agreement.`,
    );
  }

  if (options.signatureLevel !== "simple" || options.part11) {
    throw new DualHumanError(
      "AGREEMENT_NOT_ELIGIBLE",
      "In Dual single-agreement mode the agreement is sent with simple signatures, outside Part 11 mode.",
    );
  }

  const bound = { binding, ceremony };
  const check = async (executor: DbExecutor) => {
    const facts = await readAgreementFacts(envelope.id, executor);

    if (!facts) {
      throw new DualHumanError("ENVELOPE_MISSING", "Envelope not found.", 404);
    }

    return assertManifestUnchanged(ceremony, binding, facts);
  };
  const manifest = await check(database);
  const pinsFile = readPins(ceremony);

  if (!pinsFile) {
    throw new DualHumanError(
      "PINS_MISSING",
      "The Dual object for this agreement has not been recorded yet (pins.json). Send again once the operator reports the mint as verified.",
    );
  }

  const pins = pinsInForce(ceremony);
  const confirmation = await confirmStage(
    ceremony,
    binding,
    { actionId: pins.mint_action_id, actor: "app", stage: "issued" },
    transportOverride ?? {},
  );

  if (!confirmation.ok) {
    throw new DualHumanError(
      "MINT_NOT_VERIFIED",
      `Dual does not show this agreement's issued snapshot on the pinned object (${confirmation.problems.join("; ")}). Nothing was sent.`,
    );
  }

  const frozen = readMarker(ceremony, "send-verified")?.pins;

  if (frozen !== undefined && !samePins(parsePins(frozen), pins)) {
    throw new DualHumanError(
      "PINS_CHANGED",
      "pins.json no longer names the object this agreement was verified against. Nothing was sent.",
    );
  }

  writeMarker(ceremony, "send-verified", {
    envelope_id: envelope.id,
    manifest_sha256: manifest.sha256,
    mint_action: confirmation.facts.action,
    pins,
    pins_sha256: pinsFile.sha256,
  });
  note(bound, "send_verified", {
    manifest_sha256: manifest.sha256,
    object_id: pins.object_id,
    pins_sha256: pinsFile.sha256,
  });

  return {
    noteSent(details) {
      note(bound, "sent", details);
    },
    async recheck(tx) {
      const frozen = await check(tx);

      // In the transaction that sends it: out for signature means enrolled.
      await enroll(tx, {
        businessRef: binding.business_ref,
        envelopeId: envelope.id,
        manifestSha256: frozen.sha256,
      });
    },
  };
}

/**
 * Whether this envelope is the agreement, and whether its finished files
 * are released. The database row decides. An envelope without one is looked
 * for in the ceremony directory, which is how an agreement sent before the
 * row existed is found: it is then enrolled on the spot, so the row decides
 * from the next request on.
 */
async function agreementState(
  envelope: GatedEnvelope,
  database: DbExecutor,
  enrollLegacy = true,
): Promise<{ released: boolean } | null> {
  const enrollment = await readEnrollment(envelope.id, database);

  if (enrollment) {
    return { released: enrollment.completionReleasedAt !== null };
  }

  const bound = boundCeremony(envelope);

  if (!bound) {
    return null;
  }

  const released = readMarker(bound.ceremony, "completion-released") !== null;

  if (enrollLegacy && (await enrollmentTableExists(database))) {
    await enroll(database, {
      businessRef: bound.binding.business_ref,
      completionReleased: released,
      envelopeId: envelope.id,
      manifestSha256: bound.binding.manifest_sha256,
    });
    note(bound, "enrolled_from_ceremony");
  }

  return { released };
}

/**
 * After the supplier signs: true when the buyer's turn must wait for the
 * supplier's attestation to be confirmed on Dual. The caller then neither
 * activates the buyer nor sends their invitation.
 */
export async function dualHumanHoldsNextSigner(
  envelope: GatedEnvelope,
  database: DbExecutor,
): Promise<boolean> {
  return (await agreementState(envelope, database)) !== null;
}

/**
 * After the buyer signs and the document is sealed: true when the
 * completion emails must wait for the completion to be confirmed on Dual.
 */
export async function dualHumanHoldsCompletion(
  envelope: GatedEnvelope,
  database: DbExecutor,
): Promise<boolean> {
  return (await agreementState(envelope, database)) !== null;
}

/** Journals a held step once the signer's submission is safely stored. */
export function noteDualHumanHold(
  envelope: GatedEnvelope,
  event: "buyer_turn_held" | "completion_held",
) {
  try {
    const bound = boundCeremony(envelope);

    if (bound) {
      note(bound, event);
    }
  } catch (error) {
    console.error(`[dual-human] could not journal ${event}`, error);
  }
}

/**
 * True while the agreement is signed and sealed but its completion is not
 * yet confirmed on Dual and released: the sender's page says so instead of
 * offering files that are not handed out yet. When that cannot be worked
 * out for an envelope of this mode, it counts as pending.
 */
export async function isDualHumanReleasePending(
  envelope: GatedEnvelope & { status: string },
  database: DbExecutor,
): Promise<boolean> {
  if (envelope.status !== "completed") {
    return false;
  }

  try {
    const state = await agreementState(envelope, database);

    return state !== null && !state.released;
  } catch (error) {
    if (error instanceof DualHumanError) {
      return true;
    }

    throw error;
  }
}

/**
 * The download gate: refuses the finished files of the agreement until its
 * completion has been confirmed on Dual and released by the operator.
 */
export async function assertDualHumanDownloadReleased(
  envelope: GatedEnvelope & { status: string },
  database: DbExecutor,
  { enrollLegacy = true }: { enrollLegacy?: boolean } = {},
) {
  if (envelope.status !== "completed") {
    return;
  }

  const state = await agreementState(envelope, database, enrollLegacy);

  if (state && !state.released) {
    throw new DualHumanError(
      "COMPLETION_NOT_RELEASED",
      "This agreement's finished files are released once its completion is confirmed on Dual.",
    );
  }
}
