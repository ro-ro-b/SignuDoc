import path from "node:path";

import {
  agreementProblems,
  buildManifest,
  type AgreementFacts,
} from "./agreement.ts";
import {
  parsePins,
  reconcileStage,
  samePins,
  type DualPins,
  type DualTransport,
  type StageReconciliation,
} from "./ledger.ts";
import {
  DualHumanError,
  HEX64_PATTERN,
  type DualSnapshot,
  type DualStage,
} from "./protocol.ts";
import {
  documentBytes,
  isPlainObject,
  previousStage,
  sha256Hex,
  snapshotProblems,
} from "./snapshot.ts";
import {
  appendJournal,
  CEREMONY_LIMITS,
  ceremonyPaths,
  createOnce,
  readBounded,
  readJsonObject,
  type Ceremony,
  type CeremonyMarker,
} from "./store.ts";

// The facts on file for the agreement, and the one rule every gate rests
// on: a stage counts as recorded on Dual ("provider-confirmed") only when
// its confirmation file exists, and that file is written only after the
// public object, template and action log were read back and matched.

export type Binding = {
  business_ref: string;
  envelope_id: string;
  manifest_sha256: string;
  source_sha256: string;
  title: string;
};

/** Which envelope the reference is bound to, once `derive` has run. */
export function readBinding(ceremony: Ceremony): Binding | null {
  const file = readJsonObject(ceremonyPaths.binding(ceremony));

  if (!file) {
    return null;
  }

  const { value } = file;

  if (
    value.business_ref !== ceremony.businessRef ||
    typeof value.envelope_id !== "string" ||
    value.envelope_id.length === 0 ||
    typeof value.title !== "string" ||
    typeof value.manifest_sha256 !== "string" ||
    !HEX64_PATTERN.test(value.manifest_sha256) ||
    typeof value.source_sha256 !== "string" ||
    !HEX64_PATTERN.test(value.source_sha256)
  ) {
    throw new DualHumanError(
      "CEREMONY_FILE_INVALID",
      "binding.json in the ceremony directory is not usable.",
      500,
    );
  }

  return {
    business_ref: value.business_ref,
    envelope_id: value.envelope_id,
    manifest_sha256: value.manifest_sha256,
    source_sha256: value.source_sha256,
    title: value.title,
  };
}

export type FrozenManifest = {
  bytes: Buffer;
  salt: string;
  sha256: string;
};

/** The manifest as frozen at derivation: exact bytes, hash and salt. */
export function readFrozenManifest(
  ceremony: Ceremony,
  binding: Binding,
): FrozenManifest {
  const file = readJsonObject(
    ceremonyPaths.manifest(ceremony),
    CEREMONY_LIMITS.maxDocumentBytes,
  );
  const salt = file?.value.salt;

  if (
    !file ||
    typeof salt !== "string" ||
    !/^[0-9a-f]{64}$/.test(salt) ||
    sha256Hex(file.bytes) !== binding.manifest_sha256
  ) {
    throw new DualHumanError(
      "MANIFEST_MISSING",
      "The frozen manifest is missing or is not the one the agreement was bound to.",
      500,
    );
  }

  return { bytes: file.bytes, salt, sha256: binding.manifest_sha256 };
}

/**
 * Refuses unless the agreement, as the app holds it now, is byte for byte
 * the frozen manifest: same document, title, signers, order, checks and
 * fields. Called before the envelope is sent and before every attestation.
 */
export function assertManifestUnchanged(
  ceremony: Ceremony,
  binding: Binding,
  facts: AgreementFacts,
): FrozenManifest {
  const frozen = readFrozenManifest(ceremony, binding);
  const problems = agreementProblems(facts, { title: binding.title });

  if (facts.envelope.id !== binding.envelope_id) {
    problems.push("it is not the bound envelope");
  }

  if (problems.length > 0) {
    throw new DualHumanError(
      "AGREEMENT_NOT_ELIGIBLE",
      `The envelope no longer fits Dual single-agreement mode: ${problems.join("; ")}.`,
    );
  }

  const current = documentBytes(
    buildManifest(facts, {
      businessRef: ceremony.businessRef,
      salt: frozen.salt,
    }),
  );

  if (!current.equals(frozen.bytes)) {
    throw new DualHumanError(
      "MANIFEST_CHANGED",
      "The envelope is not the one its Dual snapshot was derived from: the document, signers or fields changed afterwards. Nothing was sent or attested.",
    );
  }

  return frozen;
}

/** The snapshot file of a stage, checked against the frozen contract. */
export function readSnapshot(
  ceremony: Ceremony,
  stage: DualStage,
): DualSnapshot | null {
  const file = readJsonObject(ceremonyPaths.snapshot(ceremony, stage));

  if (!file) {
    return null;
  }

  const problems = snapshotProblems(file.value, stage, ceremony.businessRef);

  if (problems.length > 0) {
    throw new DualHumanError(
      "SNAPSHOT_INVALID",
      `The ${stage} snapshot on file breaks the frozen schema: ${problems.join("; ")}.`,
      500,
    );
  }

  return file.value as DualSnapshot;
}

/**
 * The operator's pins, read from the file every time they are needed, so a
 * value finalised after the app started is picked up without a restart.
 */
export function readPins(
  ceremony: Ceremony,
): { pins: DualPins; sha256: string } | null {
  const bytes = readBounded(
    ceremonyPaths.pins(ceremony),
    CEREMONY_LIMITS.maxSmallFileBytes,
  );

  if (!bytes) {
    return null;
  }

  let value: unknown;

  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new DualHumanError("PINS_INVALID", "pins.json is not valid JSON.");
  }

  return { pins: parsePins(value), sha256: sha256Hex(bytes) };
}

export function readMarker(
  ceremony: Ceremony,
  marker: CeremonyMarker,
): Record<string, unknown> | null {
  return (
    readJsonObject(
      ceremonyPaths.marker(ceremony, marker),
      CEREMONY_LIMITS.maxDocumentBytes,
    )?.value ?? null
  );
}

/** Records a fact once. Returns false when it was already on file. */
export function writeMarker(
  ceremony: Ceremony,
  marker: CeremonyMarker,
  data: Record<string, unknown>,
  now: () => Date = () => new Date(),
): boolean {
  return createOnce(
    ceremonyPaths.marker(ceremony, marker),
    documentBytes({
      business_ref: ceremony.businessRef,
      marker,
      recorded_at: now().toISOString(),
      ...data,
    }),
  );
}

export function confirmationMarker(stage: DualStage): CeremonyMarker {
  return `${stage}-confirmed`;
}

/** The pins every stage after the send must still agree with. */
export function pinsInForce(ceremony: Ceremony): DualPins {
  const current = readPins(ceremony);

  if (!current) {
    throw new DualHumanError(
      "PINS_MISSING",
      "pins.json is not in the ceremony directory yet: the operator records the minted object, template, owner and mint action there.",
    );
  }

  for (const marker of ["issued-confirmed", "send-verified"] as const) {
    const frozen = readMarker(ceremony, marker)?.pins;

    if (frozen !== undefined && !samePins(parsePins(frozen), current.pins)) {
      throw new DualHumanError(
        "PINS_CHANGED",
        "pins.json no longer names the object this agreement was verified against. Nothing was done.",
      );
    }
  }

  return current.pins;
}

function actionFacts(marker: Record<string, unknown> | null) {
  const action = marker?.action;

  return isPlainObject(action) ? action : null;
}

/** next_state_hash a confirmed stage left the object in. */
export function confirmedNextStateHash(
  ceremony: Ceremony,
  stage: DualStage,
): string | null {
  const value = actionFacts(
    readMarker(ceremony, confirmationMarker(stage)),
  )?.next_state_hash;

  return typeof value === "string" && value !== "" ? value : null;
}

export function isStageConfirmed(ceremony: Ceremony, stage: DualStage) {
  return readMarker(ceremony, confirmationMarker(stage)) !== null;
}

export type StageConfirmation = StageReconciliation & {
  /** True when this call wrote the confirmation, false when it was on file. */
  recorded: boolean;
};

/**
 * Reads Dual back and, only if it shows exactly this stage, records the
 * stage as provider-confirmed. Read-only towards Dual. Safe to call again:
 * a stage already confirmed must reconcile to the same action.
 */
export async function confirmStage(
  ceremony: Ceremony,
  binding: Binding,
  input: {
    actionId: string;
    actor: "app" | "operator";
    /** While polling: do not journal each read that is not there yet. */
    quiet?: boolean;
    stage: DualStage;
  },
  transport: DualTransport = {},
  now: () => Date = () => new Date(),
): Promise<StageConfirmation> {
  const { actionId, stage } = input;
  const pins = pinsInForce(ceremony);
  const snapshot = readSnapshot(ceremony, stage);

  if (!snapshot) {
    throw new DualHumanError(
      "SNAPSHOT_MISSING",
      `There is no ${stage} snapshot on file yet.`,
    );
  }

  const before = previousStage(stage);
  const previousNextStateHash = before
    ? confirmedNextStateHash(ceremony, before)
    : null;

  if (before && !previousNextStateHash) {
    throw new DualHumanError(
      "STAGE_OUT_OF_ORDER",
      `${stage} cannot be confirmed before ${before} is.`,
    );
  }

  const reconciliation = await reconcileStage(
    { actionId, pins, previousNextStateHash, snapshot, stage },
    transport,
  );

  if (!reconciliation.ok && input.quiet) {
    return { ...reconciliation, recorded: false };
  }

  if (!reconciliation.ok) {
    appendJournal(
      ceremony,
      input.actor,
      "stage_not_confirmed",
      {
        action_id: actionId,
        object_state: reconciliation.objectState,
        problems: reconciliation.problems,
        stage,
      },
      now,
    );

    return { ...reconciliation, recorded: false };
  }

  const marker = confirmationMarker(stage);
  const existing = readMarker(ceremony, marker);

  if (existing) {
    const known = actionFacts(existing);

    if (
      known?.action_id !== actionId ||
      known.next_state_hash !== reconciliation.facts.action?.next_state_hash
    ) {
      throw new DualHumanError(
        "STAGE_CONFLICT",
        `${stage} is already confirmed by a different action. Stop and investigate.`,
      );
    }

    return { ...reconciliation, recorded: false };
  }

  // The public answers, exactly as received, kept beside the confirmation.
  for (const [name, bytes] of [
    ["object.json", reconciliation.captures.object],
    ["template.json", reconciliation.captures.template],
    ["action-log.json", reconciliation.captures.actionLog],
  ] as const) {
    if (bytes) {
      createOnce(
        path.join(
          /*turbopackIgnore: true*/ ceremonyPaths.ledgerDir(ceremony, stage),
          name,
        ),
        bytes,
      );
    }
  }

  const recorded = writeMarker(
    ceremony,
    marker,
    {
      action: reconciliation.facts.action,
      action_log_sha256: reconciliation.facts.action_log_sha256,
      data_hash: reconciliation.facts.data_hash,
      envelope_id: binding.envelope_id,
      object_sha256: reconciliation.facts.object_sha256,
      pins,
      snapshot,
      stage,
      template_sha256: reconciliation.facts.template_sha256,
    },
    now,
  );

  appendJournal(
    ceremony,
    input.actor,
    "stage_confirmed",
    {
      action_id: actionId,
      data_hash: reconciliation.facts.data_hash,
      next_state_hash: reconciliation.facts.action?.next_state_hash ?? null,
      stage,
    },
    now,
  );

  return { ...reconciliation, recorded };
}
