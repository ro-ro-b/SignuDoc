import {
  agreementLimits,
  agreementTemplates,
  type AgreementInput,
} from "./catalog.ts";
import { toDrawableText } from "../services/pdf-fonts.ts";

export class AgreementLibraryError extends Error {}

const MAX_DOCUMENT_JSON_LENGTH = 128 * 1024;
const FORM_FIELDS = new Set([
  "action",
  "document",
  "guestName",
  "guestEmail",
  "requestId",
]);
const SAVE_REQUEST_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function readAgreementLibraryForm(
  form: FormData,
):
  | { action: "preview"; document: unknown }
  | { action: "save"; document: unknown; requestId: string } {
  if (Array.from(form.keys()).some((key) => !FORM_FIELDS.has(key))) {
    throw new AgreementLibraryError(
      "The agreement form contains an unsupported field.",
    );
  }

  const [action, ...extraActions] = form.getAll("action");
  if (extraActions.length || (action !== "preview" && action !== "save")) {
    throw new AgreementLibraryError(
      "Choose whether to preview or save the agreement.",
    );
  }

  const [source, ...extraDocuments] = form.getAll("document");
  if (
    extraDocuments.length ||
    typeof source !== "string" ||
    source.length > MAX_DOCUMENT_JSON_LENGTH
  ) {
    throw new AgreementLibraryError(
      "Supply one agreement document within the length limits.",
    );
  }

  const [requestId, ...extraIds] = form.getAll("requestId");
  if (
    action === "save" &&
    (extraIds.length ||
      typeof requestId !== "string" ||
      !SAVE_REQUEST_ID.test(requestId))
  ) {
    throw new AgreementLibraryError("Supply one valid draft save request ID.");
  }
  if (action === "preview" && requestId !== undefined) {
    throw new AgreementLibraryError(
      "A preview does not take a draft save request ID.",
    );
  }

  let document: unknown;
  try {
    document = JSON.parse(source) as unknown;
  } catch {
    throw new AgreementLibraryError(
      "The agreement document could not be read.",
    );
  }
  return action === "save" && typeof requestId === "string"
    ? { action, document, requestId: requestId.toLowerCase() }
    : { action: "preview", document };
}

function documentRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgreementLibraryError(
      "Supply the agreement details as an object.",
    );
  }
  return value as Record<string, unknown>;
}

function documentText(
  value: unknown,
  label: string,
  max: number,
  multiline = false,
) {
  if (typeof value !== "string") {
    throw new AgreementLibraryError(`Enter ${label}.`);
  }

  const normalized = value
    .normalize("NFC")
    .replace(/\r\n|[\r\u0085\u2028\u2029]/g, "\n")
    .replace(/[\p{Zs}\t]/gu, " ")
    .trim();
  if (!normalized) {
    throw new AgreementLibraryError(`Enter ${label}.`);
  }
  if (Math.max(value.length, normalized.length) > max) {
    throw new AgreementLibraryError(
      `Keep ${label} to ${max} characters or fewer.`,
    );
  }
  const inline = normalized.replaceAll("\n", "");
  if (
    (!multiline && normalized.includes("\n")) ||
    toDrawableText(inline) !== inline
  ) {
    throw new AgreementLibraryError(
      `Remove hidden or unsupported formatting from ${label}.`,
    );
  }
  return normalized;
}

export function normalizeAgreementInput(value: unknown): AgreementInput {
  const input = documentRecord(value);
  const { templateId, palette, layout, sections } = input;

  if (
    typeof templateId !== "string" ||
    !agreementTemplates.some(({ id }) => id === templateId)
  ) {
    throw new AgreementLibraryError(
      "Choose a template from the Agreement Library.",
    );
  }
  if (palette !== "indigo" && palette !== "copper" && palette !== "forest") {
    throw new AgreementLibraryError(
      "Choose an agreement palette from the library.",
    );
  }
  if (layout !== "editorial" && layout !== "ledger" && layout !== "minimal") {
    throw new AgreementLibraryError(
      "Choose an agreement layout from the library.",
    );
  }
  if (
    !Array.isArray(sections) ||
    sections.length < agreementLimits.minSections ||
    sections.length > agreementLimits.maxSections
  ) {
    throw new AgreementLibraryError(
      `Use ${agreementLimits.minSections} to ${agreementLimits.maxSections} agreement sections.`,
    );
  }

  let totalBodyLength = 0;
  const details = sections.map((section: unknown, index) => {
    const { heading, body } = documentRecord(section);
    const number = index + 1;
    const normalizedBody = documentText(
      body,
      `the text for section ${number}`,
      agreementLimits.sectionBody,
      true,
    );
    totalBodyLength += Math.max((body as string).length, normalizedBody.length);
    return {
      heading: documentText(
        heading,
        `the heading for section ${number}`,
        agreementLimits.sectionHeading,
      ),
      body: normalizedBody,
    };
  });

  if (totalBodyLength > agreementLimits.totalBody) {
    throw new AgreementLibraryError(
      `Keep the combined section text to ${agreementLimits.totalBody} characters or fewer.`,
    );
  }

  return {
    templateId,
    title: documentText(
      input.title,
      "the agreement title",
      agreementLimits.title,
    ),
    reference: documentText(
      input.reference,
      "the reference",
      agreementLimits.reference,
    ),
    from: documentText(
      input.from,
      "who the agreement is from",
      agreementLimits.party,
    ),
    to: documentText(
      input.to,
      "who the agreement is for",
      agreementLimits.party,
    ),
    sections: details,
    palette,
    layout,
  };
}
