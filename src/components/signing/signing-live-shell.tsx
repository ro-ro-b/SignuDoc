"use client";

import { signingViewDocument } from "@/lib/signed-view";

import { DualText } from "@/components/layout/dual-wordmark";

import { DownloadIcon } from "lucide-react";
import { quoteVersionDetails, quoteVersionName } from "@/lib/dual-contracts/quote-version-display";
import Image from "next/image";
import {
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import {
  PdfPageCanvas,
  type PdfPageRenderState,
} from "@/components/envelopes/pdf-page-canvas";
import { Brand } from "@/components/layout/brand";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
} from "@/components/layout/nav-items";
import { PublicLegalFooter } from "@/components/layout/public-legal-links";
import {
  beginDocumentPanGesture,
  clampDocumentZoomLevel,
  DEFAULT_DOCUMENT_ZOOM_LEVEL,
  DocumentZoomControls,
  endDocumentPanGesture,
  moveDocumentPanGesture,
  type DocumentPanGesture,
  DOCUMENT_ZOOM_STEP,
} from "@/components/shared/document-viewport";
import { FieldShell, ShellButton } from "@/components/shared/form-shell";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  type SigningCurrentField,
  type SigningPayload,
  type SigningVisibleField,
} from "@/lib/schemas/signing";
import { type SigningSubmission } from "@/lib/schemas/field";
import { useIsMobile } from "@/lib/hooks/use-mobile";
import {
  getFieldFrame,
  getFieldLabel,
  MobileFieldLocator,
  MobilePageFields,
  type CurrentFieldControls,
  type SignatureEntry,
} from "./signing-page-fields";
import { providerConfirmation } from "./provider-confirmation";
import {
  countAnswerableFields,
  isNumberEntry,
  NUMBER_ENTRY_MESSAGE,
} from "@/lib/field-choices";

const typedSignatureFont =
  '"Snell Roundhand", "Brush Script MT", "Segoe Script", cursive';

type SignatureModalState = {
  fieldId: string;
  mode: "drawn" | "typed";
  type: "initials" | "signature";
};

type ReusableSignatureEntries = Record<
  SignatureModalState["type"],
  SignatureEntry | null
>;

const defaultSubmitErrorMessage =
  "We couldn't finish signing right now. Reload the page or request a fresh signing link from the sender.";
const defaultDeclineErrorMessage =
  "We couldn't record your decline right now. Reload the page or request a fresh signing link from the sender.";
const compactFieldHeightThreshold = 0.045;
const compactFieldWidthThreshold = 0.12;

function getInitials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .slice(0, 4)
    .toUpperCase();
}

function shouldShowInlineFieldLabel(
  field: Pick<SigningCurrentField | SigningVisibleField, "height" | "width">,
) {
  return (
    field.width >= compactFieldWidthThreshold &&
    field.height >= compactFieldHeightThreshold
  );
}

function shouldShowInlineFieldValue(
  field: Pick<SigningCurrentField | SigningVisibleField, "height" | "width">,
) {
  return field.width >= 0.08 && field.height >= 0.03;
}

function getCanvasFieldLabel(
  field: Pick<SigningCurrentField | SigningVisibleField, "label" | "type">,
) {
  if (field.label?.trim()) {
    return field.label;
  }

  switch (field.type) {
    case "signature":
      return "Sign";
    case "initials":
      return "Initial";
    case "date":
      return "Date";
    case "text":
      return "Text";
    case "checkbox":
      return "Checkbox";
    case "number":
      return "Number";
    case "dropdown":
      return "Choose";
    case "radio":
      return "Option";
    default:
      return "Field";
  }
}

function getSignatureFieldType(
  field: Pick<SigningCurrentField, "type">,
): SignatureModalState["type"] | null {
  if (field.type === "initials" || field.type === "signature") {
    return field.type;
  }

  return null;
}

/** The values the signer has entered so far, by field. */
type EnteredValues = {
  /** Checkboxes and radio buttons. */
  checkboxValues: Record<string, boolean>;
  signatureValues: Record<string, SignatureEntry>;
  /** Text, number and dropdown fields. */
  textValues: Record<string, string>;
};

/** The radio buttons that are answered together with this one. */
function getRadioGroup(
  field: SigningCurrentField,
  fields: readonly SigningCurrentField[],
) {
  return fields.filter(
    (other) =>
      other.type === "radio" &&
      (other.id === field.id ||
        (field.groupId !== undefined && other.groupId === field.groupId)),
  );
}

/** A number field holding something that is not a number. */
function hasInvalidNumber(
  field: SigningCurrentField,
  textValues: Record<string, string>,
) {
  const value = (textValues[field.id] ?? "").trim();

  return field.type === "number" && value.length > 0 && !isNumberEntry(value);
}

function getSummaryLabel(field: SigningCurrentField) {
  switch (field.type) {
    case "signature":
      return "Signature";
    case "initials":
      return "Initials";
    case "date":
      return "Date";
    case "text":
      return "Text input";
    case "checkbox":
      return "Checkbox";
    case "number":
      return "Number";
    case "dropdown":
      return "Dropdown";
    case "radio":
      return "Choice";
    default:
      return "Field";
  }
}

function isActionSummaryField(field: SigningCurrentField) {
  if (field.type === "signature" || field.type === "initials") {
    return true;
  }

  if (
    field.type === "text" ||
    field.type === "number" ||
    field.type === "dropdown"
  ) {
    return true;
  }

  if (field.type === "checkbox" || field.type === "radio") {
    return field.required;
  }

  return false;
}

function getCompletionValue(
  field: SigningCurrentField,
  fields: readonly SigningCurrentField[],
  {
    checkboxValues,
    localDateLabel,
    signatureValues,
    textValues,
  }: EnteredValues & { localDateLabel: string },
) {
  if (field.type === "signature" || field.type === "initials") {
    return signatureValues[field.id]?.value ?? "Tap to sign";
  }

  if (field.type === "text") {
    return textValues[field.id]?.trim() || "Enter text";
  }

  if (field.type === "number") {
    return hasInvalidNumber(field, textValues)
      ? "Not a number"
      : textValues[field.id]?.trim() || "Enter a number";
  }

  if (field.type === "dropdown") {
    return textValues[field.id]?.trim() || "Choose one";
  }

  if (field.type === "checkbox") {
    return checkboxValues[field.id] ? "Checked" : "Unchecked";
  }

  if (field.type === "radio") {
    const chosen = getRadioGroup(field, fields).find(
      (button) => checkboxValues[button.id],
    );

    return chosen ? getFieldLabel(chosen) : "Choose one";
  }

  return localDateLabel;
}

function isFieldComplete(
  field: SigningCurrentField,
  fields: readonly SigningCurrentField[],
  { checkboxValues, signatureValues, textValues }: EnteredValues,
) {
  if (field.type === "signature" || field.type === "initials") {
    return Boolean(signatureValues[field.id]?.value);
  }

  if (field.type === "number" && hasInvalidNumber(field, textValues)) {
    return false;
  }

  if (
    field.type === "text" ||
    field.type === "number" ||
    field.type === "dropdown"
  ) {
    return (textValues[field.id] ?? "").trim().length > 0;
  }

  if (field.type === "checkbox") {
    return Boolean(checkboxValues[field.id]);
  }

  if (field.type === "radio") {
    // One chosen button answers for the whole group.
    return getRadioGroup(field, fields).some(
      (button) => checkboxValues[button.id],
    );
  }

  return true;
}

type FieldStamp = Omit<SigningVisibleField, "submittedAt">;

function getVisibleFieldValue(field: FieldStamp) {
  if (field.type === "checkbox" || field.type === "radio") {
    return field.checked ? "Checked" : "Unchecked";
  }

  return field.value?.trim() || getFieldLabel(field);
}

function buildSigningSubmissionPayload(
  record: SigningPayload,
  { checkboxValues, signatureValues, textValues }: EnteredValues,
): SigningSubmission {
  const fields: SigningSubmission["fields"] = [];

  for (const field of record.currentSignerFields) {
    if (field.type === "signature" || field.type === "initials") {
      const entry = signatureValues[field.id];

      if (!entry) {
        continue;
      }

      if (entry.inputMethod === "drawn" && entry.imageDataUrl) {
        fields.push({
          fieldId: field.id,
          imageDataUrl: entry.imageDataUrl,
          inputMethod: "drawn",
          type: field.type,
        });
        continue;
      }

      fields.push({
        fieldId: field.id,
        inputMethod: "typed",
        type: field.type,
        value: entry.value,
      });
      continue;
    }

    if (
      field.type === "text" ||
      field.type === "number" ||
      field.type === "dropdown"
    ) {
      const value = textValues[field.id]?.trim();

      if (value) {
        fields.push({
          fieldId: field.id,
          type: field.type,
          value,
        });
      }

      continue;
    }

    if (field.type === "checkbox" || field.type === "radio") {
      fields.push({
        checked: Boolean(checkboxValues[field.id]),
        fieldId: field.id,
        type: field.type,
      });
    }
  }

  return {
    clientTimezoneOffsetMinutes: new Date().getTimezoneOffset(),
    fields,
  };
}

class WalletConsentError extends Error {}

type SigningWallet = {
  request(input: { method: string; params?: unknown[] }): Promise<unknown>;
};

async function requestWalletConsent(
  consent: NonNullable<SigningPayload["walletConsent"]>,
  submission: SigningSubmission,
): Promise<string> {
  const wallet = (window as Window & { ethereum?: SigningWallet }).ethereum;
  if (typeof wallet?.request !== "function") {
    throw new WalletConsentError(
      "Open this invitation in a browser with your assigned wallet connected, then choose Sign with wallet.",
    );
  }

  const prepareUrl = new URL(consent.prepareUrl, window.location.href);
  if (prepareUrl.origin !== window.location.origin) {
    throw new WalletConsentError(
      "The wallet consent link is invalid. Ask the sender to check your invitation.",
    );
  }
  const response = await fetch(prepareUrl, {
    body: JSON.stringify(submission),
    headers: { "content-type": "application/json" },
    method: "POST",
    mode: "same-origin",
    redirect: "error",
  }).catch(() => {
    throw new WalletConsentError(
      "The wallet consent request could not be prepared. Your entries are still here. Try again.",
    );
  });
  const prepared = await response.json().catch(() => null);
  if (!response.ok && prepared?.state === "closed") {
    window.location.reload();
    throw new WalletConsentError(prepared.error);
  }
  const typedData = prepared?.typedData;
  const address = consent.address.toLowerCase();
  if (
    !response.ok ||
    typedData?.primaryType !== "AgreementConsent" ||
    typedData.domain?.name !== "SignuDoc" ||
    typedData.domain?.version !== "1" ||
    (submission.presentedViewSha256 && typedData.message?.viewSha256 !== `0x${submission.presentedViewSha256}`) ||
    typedData.message?.walletAddress !== address
  ) {
    throw new WalletConsentError(
      !response.ok && typeof prepared?.error === "string"
        ? prepared.error
        : "SignuDoc could not confirm the wallet consent details for this invitation. Your entries are still here.",
    );
  }

  try {
    const accounts = await wallet.request({ method: "eth_requestAccounts" });
    const assigned =
      Array.isArray(accounts) &&
      accounts.find(
        (account: unknown) =>
          typeof account === "string" && account.toLowerCase() === address,
      );
    if (!assigned) {
      throw new WalletConsentError(
        `Connect the assigned account ${consent.address} in your wallet, then try again.`,
      );
    }
    const signature = await wallet.request({
      method: "eth_signTypedData_v4",
      params: [assigned, JSON.stringify(typedData)],
    });
    if (
      typeof signature !== "string" ||
      !/^0x[0-9a-fA-F]{130}$/.test(signature)
    ) {
      throw new WalletConsentError(
        "Your wallet returned an unreadable signature. Your entries are still here. Try again.",
      );
    }
    return signature;
  } catch (error) {
    if (error instanceof WalletConsentError) throw error;
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === 4001
    ) {
      throw new WalletConsentError(
        "You declined the wallet request. Your entries are still here. Choose Sign with wallet when you’re ready.",
      );
    }
    throw new WalletConsentError(
      "Your wallet could not complete the consent request. Check your wallet connection and try again.",
    );
  }
}

function restoreProgress(saved: SigningPayload["savedProgress"]): EnteredValues {
  const values: EnteredValues = { checkboxValues: {}, signatureValues: {}, textValues: {} };
  for (const answer of saved?.fields ?? []) {
    if ("inputMethod" in answer) {
      values.signatureValues[answer.fieldId] =
        answer.inputMethod === "drawn"
          ? {
              inputMethod: "drawn",
              imageDataUrl: answer.imageDataUrl,
              value: answer.type === "initials" ? "Drawn initials" : "Drawn signature",
            }
          : { inputMethod: "typed", value: answer.value };
    } else if ("checked" in answer) {
      values.checkboxValues[answer.fieldId] = answer.checked;
    } else {
      values.textValues[answer.fieldId] = answer.value;
    }
  }
  return values;
}

/** Why a signer came back from their signing provider without signing. */
export type ProviderSignatureProblem =
  "cancelled" | "expired" | "failed" | "name";

function describeProviderProblem(
  problem: ProviderSignatureProblem,
  providerName: string,
): string {
  switch (problem) {
    case "cancelled":
      return `You did not finish signing at ${providerName}. Nothing was signed, so you can try again.`;
    case "expired":
      return "Your earlier signing session ended before it finished. Nothing was signed, so you can try again.";
    case "name":
      return `The certificate you signed with at ${providerName} is not in the name this document was sent to. Nothing was signed. If the name is wrong, ask the sender to send the document again under the name on your certificate.`;
    default:
      return `${providerName} could not complete your signature. Nothing was signed. Try again, or ask the sender for help.`;
  }
}

export function SigningLiveShell({
  rehearsal,
  paymentNotice,
  record,
  signatureProblem = null,
}: {
  record: SigningPayload;
  /** Provided only by an in-browser rehearsal. Guest invitation pages never set it. */
  rehearsal?: { finish: (submission: SigningSubmission) => void; exit: () => void };
  paymentNotice?: string;
  signatureProblem?: ProviderSignatureProblem | null;
}) {
  const isMobile = useIsMobile();
  const [restored] = useState(() => restoreProgress(record.savedProgress));
  const [activePage, setActivePage] = useState(
    record.currentSignerFields[0]?.page ??
      record.visibleFields[0]?.page ??
      record.pages[0]?.pageNumber ??
      1,
  );
  const [checkboxValues, setCheckboxValues] = useState<Record<string, boolean>>(
    restored.checkboxValues,
  );
  const [consentedAt, setConsentedAt] = useState(record.consentedAt);
  const [isConsentChecked, setIsConsentChecked] = useState(false);
  const [isSavingConsent, setIsSavingConsent] = useState(false);
  const [consentError, setConsentError] = useState<string | null>(null);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState("");
  const [isDeclineDialogOpen, setIsDeclineDialogOpen] = useState(false);
  const [isDeclining, setIsDeclining] = useState(false);
  const [isFinishDialogOpen, setIsFinishDialogOpen] = useState(false);
  const [isDocumentPanning, setIsDocumentPanning] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [savingProgress, setSavingProgress] = useState(false);
  const [savedRevision, setSavedRevision] = useState(record.savedProgress?.revision ?? null);
  const [progressMessage, setProgressMessage] = useState(record.savedProgress ? "Your saved answers are ready to continue." : "");
  const [progressError, setProgressError] = useState("");
  // Part 11 envelopes: the signer's email address and password, given again
  // for this signature, and their confirmation of what it means.
  const [reauthEmail, setReauthEmail] = useState("");
  const [reauthPassword, setReauthPassword] = useState("");
  const [isMeaningConfirmed, setIsMeaningConfirmed] = useState(false);
  const part11 = record.part11 ?? null;
  // Signed with a certificate in the signer's own name: Finish goes to the
  // signing provider, which signs, then sends the signer back.
  const providerSignature = record.providerSignature ?? null;
  const confirmation = providerSignature
    ? providerConfirmation(providerSignature)
    : null;
  const isReauthReady =
    part11 === null ||
    (isMeaningConfirmed &&
      reauthEmail.trim().length > 0 &&
      reauthPassword.length > 0);
  const [renderedPdfSha256, setRenderedPdfSha256] = useState<string | null>(null);
  const [pdfRenderState, setPdfRenderState] =
    useState<PdfPageRenderState>("loading");
  const [signatureValues, setSignatureValues] = useState<
    Record<string, SignatureEntry>
  >(restored.signatureValues);
  const [reusableSignatureEntries, setReusableSignatureEntries] =
    useState<ReusableSignatureEntries>({
      initials: null,
      signature: null,
    });
  const [signatureModal, setSignatureModal] =
    useState<SignatureModalState | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [textValues, setTextValues] = useState<Record<string, string>>(restored.textValues);
  const [drawnSignatureVersion, setDrawnSignatureVersion] = useState(0);
  const [zoomLevel, setZoomLevel] = useState(DEFAULT_DOCUMENT_ZOOM_LEVEL);
  const [localDateLabel] = useState(() =>
    new Intl.DateTimeFormat("en-US", {
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(new Date()),
  );
  const paperGridRef = useRef<HTMLDivElement | null>(null);
  const documentPanGestureRef = useRef<DocumentPanGesture | null>(null);
  const answerVersion = useRef(0);

  const activePageRecord =
    record.pages.find((page) => page.pageNumber === activePage) ??
    record.pages[0];
  const pageCurrentFields = record.currentSignerFields.filter(
    (field) => field.page === activePage,
  );
  const pageVisibleFields = record.visibleFields.filter(
    (field) => field.page === activePage,
  );
  const enteredValues: EnteredValues = {
    checkboxValues,
    signatureValues,
    textValues,
  };
  // A group of radio buttons is one question: it is listed and counted once.
  const seenRadioGroups = new Set<string>();
  const actionSummaryFields = record.currentSignerFields.filter((field) => {
    if (!isActionSummaryField(field)) {
      return false;
    }

    if (field.type !== "radio" || field.groupId === undefined) {
      return true;
    }

    if (seenRadioGroups.has(field.groupId)) {
      return false;
    }

    seenRadioGroups.add(field.groupId);

    return true;
  });
  const remainingFields = countAnswerableFields(
    record.currentSignerFields,
    (field) =>
      field.required &&
      !isFieldComplete(field, record.currentSignerFields, enteredValues),
  );
  // An optional number field may be left empty, but not filled with
  // something that is not a number.
  const invalidNumberCount = record.currentSignerFields.filter((field) =>
    hasInvalidNumber(field, textValues),
  ).length;
  const canFinish = remainingFields === 0 && invalidNumberCount === 0 &&
    (!record.verifyPresentedView || (pdfRenderState === "ready" && !!renderedPdfSha256));
  const requiredFieldCount = countAnswerableFields(
    record.currentSignerFields,
    (field) => field.required,
  );
  const completionPercent =
    requiredFieldCount === 0
      ? 100
      : Math.round(
          ((requiredFieldCount - remainingFields) / requiredFieldCount) * 100,
        );
  const isDocumentReady = pdfRenderState === "ready";
  const hasFieldsOnPage =
    pageCurrentFields.length > 0 || pageVisibleFields.length > 0;
  const nextRequiredField = record.currentSignerFields.find(
    (field) =>
      field.page !== activePage &&
      field.required &&
      !isFieldComplete(field, record.currentSignerFields, enteredValues),
  );
  const pageControls: CurrentFieldControls[] = pageCurrentFields.map((field) => ({
    field,
    checkboxValue: Boolean(checkboxValues[field.id]),
    isInvalid: hasInvalidNumber(field, textValues),
    localDateLabel,
    onCheckboxChange: (checked) => {
      markAnswersEdited();
      setCheckboxValues((current) => {
        const next = { ...current, [field.id]: checked };
        if (field.type === "radio" && checked) {
          for (const button of getRadioGroup(field, record.currentSignerFields)) {
            if (button.id !== field.id) next[button.id] = false;
          }
        }
        return next;
      });
    },
    onSignatureClick: () => handleSignatureFieldClick(field),
    onTextChange: (value) => {
      markAnswersEdited();
      setTextValues((current) => ({ ...current, [field.id]: value }));
    },
    signatureEntry: signatureValues[field.id],
    textValue: textValues[field.id] ?? "",
  }));

  function markAnswersEdited() {
    setSubmitError(null);
    if (record.progressUrl) {
      answerVersion.current += 1;
      setProgressError("");
      setProgressMessage("You have unsaved changes.");
    }
  }

  function applyZoomLevel(nextZoomLevel: number) {
    if (nextZoomLevel <= DEFAULT_DOCUMENT_ZOOM_LEVEL) {
      setIsDocumentPanning(false);
      documentPanGestureRef.current = null;
    }

    setZoomLevel(nextZoomLevel);
  }

  function handleSignatureFieldClick(field: SigningCurrentField) {
    const fieldType = getSignatureFieldType(field);

    if (!fieldType) {
      return;
    }

    const existingFieldEntry = signatureValues[field.id];
    const reusableEntry = reusableSignatureEntries[fieldType];

    setDrawnSignatureVersion(0);
    setSubmitError(null);

    if (!existingFieldEntry && reusableEntry) {
      markAnswersEdited();
      setSignatureValues((current) => ({
        ...current,
        [field.id]: reusableEntry,
      }));
      return;
    }

    setSignatureModal({
      fieldId: field.id,
      mode:
        existingFieldEntry?.inputMethod ??
        reusableEntry?.inputMethod ??
        "typed",
      type: fieldType,
    });
  }

  async function handleSaveProgress() {
    if (!record.progressUrl || !consentedAt || savingProgress || isSubmitting) return;
    setSavingProgress(true);
    setProgressError("");
    setProgressMessage("");
    const versionBeingSaved = answerVersion.current;
    try {
      const response = await fetch(record.progressUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fields: buildSigningSubmissionPayload(record, enteredValues).fields,
          revision: savedRevision,
        }),
      });
      const reply = await response.json().catch(() => null) as { revision?: string; error?: string; state?: string } | null;
      if (!response.ok || !reply?.revision) {
        if (reply?.state === "closed") {
          window.location.reload();
          return;
        }
        setProgressError(reply?.error ?? "Progress could not be saved. Try again shortly.");
        return;
      }
      setSavedRevision(reply.revision);
      setProgressMessage(
        answerVersion.current === versionBeingSaved
          ? "Progress saved. Reopen your invitation when you’re ready to continue."
          : "You have unsaved changes.",
      );
    } catch {
      setProgressError("Progress could not be confirmed. Reopen your invitation to check your saved answers.");
    } finally {
      setSavingProgress(false);
    }
  }

  async function handleFinishSigning() {
    if (!canFinish || isSubmitting || !isReauthReady) {
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);

    try {
      if (record.walletConsent && (providerSignature || part11)) {
        throw new WalletConsentError(
          "This invitation has conflicting signature requirements. Ask the sender to check the signing method.",
        );
      }
      const submission = buildSigningSubmissionPayload(record, enteredValues);
      if (rehearsal) {
        rehearsal.finish(submission);
        return;
      }
      if (record.verifyPresentedView) {
        if (!renderedPdfSha256) throw new Error("The signing PDF is still loading.");
        const view = new TextEncoder().encode(signingViewDocument(renderedPdfSha256, record));
        const digest = await crypto.subtle.digest("SHA-256", view);
        submission.presentedViewSha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
      }
      const walletConsentSignature = record.walletConsent
        ? await requestWalletConsent(record.walletConsent, submission)
        : undefined;
      const response = await fetch(
        providerSignature?.startUrl ?? record.submitUrl,
        {
          ...(walletConsentSignature
            ? ({ mode: "same-origin", redirect: "error" } as const)
            : {}),
          body: JSON.stringify({
            ...submission,
            ...(walletConsentSignature ? { walletConsentSignature } : {}),
            ...(part11
              ? {
                  reauthentication: {
                    email: reauthEmail,
                    meaningConfirmed: true,
                    password: reauthPassword,
                  },
                }
              : {}),
          }),
          headers: {
            "content-type": "application/json",
          },
          method: "POST",
        },
      );
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        redirectPath?: string;
        redirectUrl?: string;
        state?: string;
      } | null;

      if (!response.ok) {
        if (payload?.state) {
          window.location.reload();
          return;
        }

        setSubmitError(payload?.error ?? defaultSubmitErrorMessage);
        setReauthPassword("");
        setIsSubmitting(false);
        return;
      }

      if (providerSignature) {
        if (!payload?.redirectUrl) {
          setSubmitError(defaultSubmitErrorMessage);
          setIsSubmitting(false);
          return;
        }

        window.location.assign(payload.redirectUrl);
        return;
      }

      const donePath = `${window.location.pathname.replace(/\/$/, "")}/done`;
      const fallbackRedirectPath = record.quoteVersion
        ? donePath
        : `${donePath}?title=${encodeURIComponent(record.envelopeTitle)}`;

      window.location.assign(payload?.redirectPath ?? fallbackRedirectPath);
    } catch (error) {
      setSubmitError(
        error instanceof WalletConsentError
          ? error.message
          : defaultSubmitErrorMessage,
      );
      setIsSubmitting(false);
    }
  }

  async function handleConsent() {
    if (rehearsal) {
      setConsentedAt(Math.floor(Date.now() / 1000));
      return;
    }
    setIsSavingConsent(true);
    setConsentError(null);

    try {
      const response = await fetch(record.consentUrl, {
        body: JSON.stringify({ disclosureVersion: record.disclosure.version }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as {
        consentedAt?: number;
        error?: string;
        state?: string;
      } | null;

      if (!response.ok || typeof payload?.consentedAt !== "number") {
        if (payload?.state === "closed") {
          window.location.reload();
          return;
        }
        setConsentError(
          payload?.error ?? "Your agreement could not be saved right now.",
        );
        return;
      }

      setConsentedAt(payload.consentedAt);
    } catch {
      setConsentError("Your agreement could not be saved right now.");
    } finally {
      setIsSavingConsent(false);
    }
  }

  async function handleDeclineSigning() {
    if (isDeclining) {
      return;
    }

    setIsDeclining(true);
    setDeclineError(null);

    try {
      const response = await fetch(record.declineUrl, {
        body: JSON.stringify({
          reason: declineReason,
        }),
        headers: {
          "content-type": "application/json",
        },
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        state?: string;
      } | null;

      if (!response.ok) {
        if (payload?.state) {
          window.location.reload();
          return;
        }

        setDeclineError(payload?.error ?? defaultDeclineErrorMessage);
        setIsDeclining(false);
        return;
      }

      window.location.reload();
    } catch {
      setDeclineError(defaultDeclineErrorMessage);
      setIsDeclining(false);
    }
  }

  function beginDocumentPan(event: ReactPointerEvent<HTMLDivElement>) {
    documentPanGestureRef.current = beginDocumentPanGesture({
      event,
      scrollContainer: paperGridRef.current,
      shouldIgnoreTarget: (target) =>
        Boolean(target.closest("[data-signing-field='true']")),
      zoomLevel,
    });
  }

  function handleDocumentPanMove(event: ReactPointerEvent<HTMLDivElement>) {
    moveDocumentPanGesture({
      event,
      gesture: documentPanGestureRef.current,
      onPanStart: () => setIsDocumentPanning(true),
      scrollContainer: paperGridRef.current,
    });
  }

  function endDocumentPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (
      endDocumentPanGesture({
        event,
        gesture: documentPanGestureRef.current,
        onPanEnd: () => setIsDocumentPanning(false),
        scrollContainer: paperGridRef.current,
      })
    ) {
      documentPanGestureRef.current = null;
    }
  }

  return (
    <div className="flex min-h-screen flex-col">
      <header className="sticky top-0 z-20 bg-[rgba(243,244,248,0.88)] backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-[1320px] items-center justify-between gap-4 px-4 py-3 sm:px-6 sm:py-4">
          <div className="flex min-w-0 items-center gap-5">
            <Brand href="/" />
            <div className="hidden min-w-0 border-l border-(--border-strong) pl-5 sm:block">
              <p className="truncate text-sm font-bold text-(--fg)">
                {record.quoteVersion ? quoteVersionName(record.quoteVersion) : record.envelopeTitle}
              </p>
              <p className="mt-0.5 truncate text-[0.8125rem] text-(--tertiary)">
                From {record.senderName}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {!rehearsal && (
              <a
                className="btn-quiet min-h-11 min-w-11 px-3 sm:px-4"
                download="document.pdf"
                href={`${record.documentUrl}?download=1`}
              >
                <DownloadIcon aria-hidden="true" className="size-4" />
                <span className="sr-only sm:not-sr-only">Download PDF</span>
              </a>
            )}
            <ShellButton
              className="min-h-11 px-4"
              disabled={isSubmitting || isDeclining}
              onClick={() => {
                if (rehearsal) return rehearsal.exit();
                setDeclineError(null);
                setIsDeclineDialogOpen(true);
              }}
              variant="secondary"
            >
              {rehearsal ? "Exit rehearsal" : "Decline"}
            </ShellButton>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1320px] flex-1 flex-col gap-5 px-4 pb-8 pt-1 sm:px-6">
        {record.quoteVersion && (
          <section aria-labelledby="signing-quote-version" className="panel rounded-xl px-5 py-4">
            <h1 id="signing-quote-version" className="text-xl font-bold text-(--fg)">
              You are signing {quoteVersionName(record.quoteVersion)}
            </h1>
            {quoteVersionDetails(record.quoteVersion).map((line) => (
              <p key={line} className="mt-1 text-sm text-(--secondary)">{line}</p>
            ))}
          </section>
        )}
        {record.priorVersion && (
          <section className="panel rounded-xl p-4" aria-label="Earlier signatures">
            <h2 className="font-bold">Earlier signatures</h2>
            <p>
              Original agreement {record.priorVersion.businessRef} received{" "}
              {record.priorVersion.signatures.length}{" "}
              {record.priorVersion.signatures.length === 1 ? "signature" : "signatures"} on
              this document before a recipient was corrected. You are signing the replacement
              version.
            </p>
            <details className="mt-2 text-sm">
              <summary>Original version and evidence</summary>
              <p className="break-all">
                Original manifest SHA-256 {record.priorVersion.manifestSha256}
              </p>
              {record.priorVersion.signatures.map((signature, index) => (
                <p key={signature.actionId} className="break-all">
                  Original guest {index + 1}<DualText> · Recorded action </DualText>{signature.actionId} · Evidence
                  SHA-256 {signature.evidenceSha256}
                </p>
              ))}
            </details>
          </section>
        )}
        {signatureProblem && providerSignature ? (
          <div className="notice notice-danger" role="alert">
            {describeProviderProblem(
              signatureProblem,
              providerSignature.providerName,
            )}
          </div>
        ) : null}
        <section className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
          <div className="flex min-w-0 flex-col gap-4">
            <div className="panel scroll-mt-20 rounded-[1.25rem] px-4 py-3" id="signing-page-tools" tabIndex={-1}>
              <div className="flex flex-col gap-3 xl:grid xl:grid-cols-[1fr_auto_1fr] xl:items-center">
                <div className="flex justify-center max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11 xl:justify-start">
                  <DocumentZoomControls
                    onDecrease={() =>
                      applyZoomLevel(
                        clampDocumentZoomLevel(zoomLevel - DOCUMENT_ZOOM_STEP),
                      )
                    }
                    onIncrease={() =>
                      applyZoomLevel(
                        clampDocumentZoomLevel(zoomLevel + DOCUMENT_ZOOM_STEP),
                      )
                    }
                    onReset={() => applyZoomLevel(DEFAULT_DOCUMENT_ZOOM_LEVEL)}
                    zoomLevel={zoomLevel}
                  />
                </div>

                <div className="flex items-center justify-center gap-3">
                  <button
                    aria-label="Previous page"
                    className="btn-quiet size-11 px-0 md:size-10"
                    disabled={activePage === 1}
                    onClick={() =>
                      setActivePage((page) => Math.max(1, page - 1))
                    }
                    type="button"
                  >
                    <ChevronLeftIcon className="size-4" />
                  </button>
                  <div className="min-w-[7.5rem] text-center">
                    <p className="sr-only">Document page</p>
                    <p className="text-sm font-bold text-(--fg)">
                      {`Page ${activePage} of ${record.pageCount}`}
                    </p>
                  </div>
                  <button
                    aria-label="Next page"
                    className="btn-quiet size-11 px-0 md:size-10"
                    disabled={activePage === record.pageCount}
                    onClick={() =>
                      setActivePage((page) =>
                        Math.min(record.pageCount, page + 1),
                      )
                    }
                    type="button"
                  >
                    <ChevronRightIcon className="size-4" />
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-center gap-x-3 xl:justify-end">
                  <SigningToolbarStatus
                    hasLockedFields={pageVisibleFields.length > 0}
                    invalidNumbers={invalidNumberCount}
                    remainingFields={remainingFields}
                  />
                  {isMobile && isDocumentReady && hasFieldsOnPage && (
                    <a className="inline-flex min-h-11 items-center text-sm font-semibold text-(--accent-ink) underline" href="#signing-page-fields">Go to fields</a>
                  )}
                </div>
              </div>
            </div>

            <div className="panel overflow-hidden rounded-[1.25rem]">
              <div
                className={`relative overflow-auto p-3 sm:p-6 ${
                  zoomLevel > DEFAULT_DOCUMENT_ZOOM_LEVEL
                    ? isDocumentPanning
                      ? "cursor-grabbing"
                      : "cursor-grab"
                    : ""
                }`}
                data-paper-grid
                onPointerCancel={endDocumentPan}
                onPointerDown={beginDocumentPan}
                onPointerMove={handleDocumentPanMove}
                onPointerUp={endDocumentPan}
                ref={paperGridRef}
              >
                <div
                  className={`mx-auto ${
                    zoomLevel > DEFAULT_DOCUMENT_ZOOM_LEVEL
                      ? "w-full"
                      : "flex justify-center"
                  }`}
                >
                  <div
                    className="relative overflow-hidden rounded-md bg-white shadow-[0_1px_2px_rgba(28,29,43,0.08),0_12px_32px_rgba(28,29,43,0.12)]"
                    style={{
                      width: `${zoomLevel * 100}%`,
                    }}
                  >
                    <div
                      className="relative overflow-hidden"
                      data-field-viewport
                      style={{
                        aspectRatio: `${activePageRecord?.widthPt ?? 8.5} / ${activePageRecord?.heightPt ?? 11}`,
                      }}
                    >
                      <PdfPageCanvas
                        documentUrl={record.documentUrl}
                        onDocumentDigest={record.verifyPresentedView ? setRenderedPdfSha256 : undefined}
                        onRenderStateChange={setPdfRenderState}
                        pageNumber={activePage}
                      />

                      {isDocumentReady
                        ? pageVisibleFields.map((field) => (
                            <VisibleFieldStamp field={field} key={field.id} />
                          ))
                        : null}

                      {isDocumentReady && pageControls.map((controls, index) => isMobile ? (
                        <MobileFieldLocator field={controls.field} key={controls.field.id} number={index + 1}>
                          <DraftFieldStamp controls={controls} />
                        </MobileFieldLocator>
                      ) : (
                        <CurrentSignerField {...controls} key={controls.field.id} />
                      ))}
                      {isDocumentReady && isMobile && pageVisibleFields.map((field, index) => (
                        <MobileFieldLocator field={field} key={field.id} number={pageControls.length + index + 1} />
                      ))}

                      {isDocumentReady && !isMobile &&
                      pageCurrentFields.length === 0 &&
                      pageVisibleFields.length === 0 ? (
                        <div className="absolute inset-0 z-1 flex items-center justify-center px-6">
                          <div className="max-w-[320px] rounded-[1.25rem] border-2 border-dashed border-(--border-strong) bg-white/92 px-6 py-7 text-center">
                            <p className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)">
                              No signer fields on this page
                            </p>
                            <p className="mt-2 text-sm leading-6 text-(--secondary)">
                              Move between pages to review your assigned fields
                              and any completed values from earlier signers.
                            </p>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
              {isMobile && isDocumentReady && hasFieldsOnPage && (
                <MobilePageFields current={pageControls} locked={pageVisibleFields} page={activePage} />
              )}
              {isMobile && isDocumentReady && !hasFieldsOnPage && (
                <p className="border-t border-(--border) px-4 py-3 text-sm text-(--secondary)">No signer fields on page {activePage}.</p>
              )}
            </div>
          </div>

          <aside className="space-y-4 xl:sticky xl:top-[5.25rem] xl:self-start">
            <section className="panel rounded-[1.25rem] p-5">
              <p className="section-eyebrow">Current signer</p>
              <div className="mt-3 flex items-center gap-3">
                <span className="inline-flex size-11 shrink-0 items-center justify-center rounded-full bg-(--accent-soft) text-[0.9375rem] font-bold text-(--accent-ink)">
                  {getInitials(record.signer.name)}
                </span>
                <div className="min-w-0">
                  <p className="truncate text-[0.9375rem] font-bold text-(--fg)">
                    {record.signer.name}
                  </p>
                  <p className="truncate text-sm text-(--secondary)">
                    {record.signer.email}
                  </p>
                </div>
              </div>

              <div className="well mt-5 p-4">
                <p className="section-eyebrow">Signing progress</p>
                <p className="mt-1.5 text-[0.9375rem] font-bold text-(--fg)">
                  {remainingFields === 0
                    ? "All required fields complete"
                    : `${remainingFields} required field${remainingFields === 1 ? "" : "s"} remaining`}
                </p>
                {invalidNumberCount > 0 ? (
                  <p
                    className="mt-1.5 text-[0.8125rem] font-semibold leading-5 text-(--danger)"
                    role="alert"
                  >
                    A number field marked in red does not hold a number.{" "}
                    {NUMBER_ENTRY_MESSAGE}
                  </p>
                ) : null}
                <div
                  aria-hidden="true"
                  className="mt-3 h-2 overflow-hidden rounded-full bg-(--surface-strong)"
                >
                  <div
                    className={`h-full rounded-full transition-[width] duration-300 ${
                      remainingFields === 0 ? "bg-(--success)" : "bg-(--accent)"
                    }`}
                    style={{ width: `${completionPercent}%` }}
                  />
                </div>
                <p className="mt-3 text-[0.8125rem] leading-5 text-(--secondary)">
                  Previous signer values stay visible but locked. Only your
                  assigned fields are interactive.
                </p>
              </div>

              <div className="mt-4 space-y-2">
                {isMobile && nextRequiredField && (
                  <ShellButton
                    className="w-full"
                    onClick={() => {
                      setActivePage(nextRequiredField.page);
                      const toolbar = document.getElementById("signing-page-tools");
                      toolbar?.focus({ preventScroll: true });
                      toolbar?.scrollIntoView({ block: "start" });
                    }}
                    variant="secondary"
                  >
                    Go to fields on page {nextRequiredField.page}
                  </ShellButton>
                )}
                {record.progressUrl && consentedAt ? (
                  <>
                    <ShellButton
                      className="w-full"
                      disabled={savingProgress || isDeclining || isSubmitting}
                      onClick={() => void handleSaveProgress()}
                      variant="secondary"
                    >
                      {savingProgress ? "Saving…" : "Save progress"}
                    </ShellButton>
                    {progressMessage ? <p className="text-sm text-(--secondary)" role="status">{progressMessage}</p> : null}
                    {progressError ? <p className="text-sm text-(--danger)" role="alert">{progressError}</p> : null}
                  </>
                ) : null}
                <ShellButton
                  className="w-full"
                  disabled={!canFinish || isDeclining || isSubmitting || savingProgress}
                  onClick={() => {
                    setSubmitError(null);
                    setIsFinishDialogOpen(true);
                  }}
                >
                  Finish
                </ShellButton>
              </div>
            </section>

            <section className="panel hidden rounded-[1.25rem] p-5 md:block">
              <div className="flex items-center justify-between gap-3">
                <p className="section-eyebrow">Assigned fields</p>
                <span className="pill pill-neutral">
                  {actionSummaryFields.length}
                </span>
              </div>
              <div className="mt-3 space-y-2">
                {actionSummaryFields.map((field) => (
                  <FieldStatusRow
                    isComplete={isFieldComplete(
                      field,
                      record.currentSignerFields,
                      enteredValues,
                    )}
                    isInvalid={hasInvalidNumber(field, textValues)}
                    key={field.id}
                    label={`${field.label?.trim() || getSummaryLabel(field)} · Page ${field.page}`}
                    required={field.required}
                    value={getCompletionValue(
                      field,
                      record.currentSignerFields,
                      { ...enteredValues, localDateLabel },
                    )}
                  />
                ))}
              </div>
            </section>
          </aside>
        </section>
      </main>

      <PublicLegalFooter />

      {signatureModal ? (
        <SignatureModal
          rehearsal={Boolean(rehearsal)}
          fieldId={signatureModal.fieldId}
          fieldLabel={record.currentSignerFields.find((field) => field.id === signatureModal.fieldId)?.label}
          existingEntry={
            signatureValues[signatureModal.fieldId] ??
            reusableSignatureEntries[signatureModal.type] ??
            undefined
          }
          drawnSignatureVersion={drawnSignatureVersion}
          fieldType={signatureModal.type}
          onApply={(entry) => {
            markAnswersEdited();
            setReusableSignatureEntries((current) => ({
              ...current,
              [signatureModal.type]: entry,
            }));
            setSignatureValues((current) => ({
              ...current,
              [signatureModal.fieldId]: entry,
            }));
            setSignatureModal(null);
          }}
          onClearDrawnSignature={() =>
            setDrawnSignatureVersion((current) => current + 1)
          }
          onClose={() => setSignatureModal(null)}
          onModeChange={(mode) =>
            setSignatureModal((current) =>
              current
                ? {
                    ...current,
                    mode,
                  }
                : null,
            )
          }
          signatureMode={signatureModal.mode}
          signerName={record.signer.name}
        />
      ) : null}

      {isFinishDialogOpen ? (
        <DialogFrame
          description={rehearsal ? `Complete the ${record.signer.name} step in this browser.` : `You are signing "${record.envelopeTitle}" from ${record.senderName}.`}
          title={rehearsal ? "Finish this practice step?" : "Finish signing?"}
          onClose={() => {
            if (isSubmitting) {
              return;
            }

            setIsFinishDialogOpen(false);
            setSubmitError(null);
          }}
        >
          {paymentNotice && <p className="well p-3">{paymentNotice}</p>}
          {record.walletConsent ? (
            <div className="grid gap-2 text-sm leading-6 text-(--secondary)">
              <p><DualText>
                Review the consent message in your wallet. Approving it signs
                this agreement and the answers you entered, and authorizes
                SignuDoc to record your consent on Dual Sandbox.
              </DualText></p>
              <p>
                Assigned wallet{" "}
                <code className="break-all">
                  {record.walletConsent.address}
                </code>
              </p>
            </div>
          ) : confirmation ? (
            <div className="grid gap-3 text-sm leading-6 text-(--secondary)">
              <p>{confirmation.requirement}</p>
              <p>{confirmation.next}</p>
            </div>
          ) : (
            <p className="text-sm leading-6 text-(--secondary)">
              {rehearsal ? "This adds your practice answers to the rehearsal copy." :
                "By clicking Finish, you confirm that your electronic signature is intended to be binding for this document."}
            </p>
          )}
          {part11 ? (
            <div className="grid gap-4">
              <div className="well rounded-xl px-3.5 py-3">
                <p className="text-xs font-semibold text-(--tertiary)">
                  Meaning of your signature
                </p>
                <p className="mt-0.5 text-sm font-semibold text-(--fg)">
                  {part11.meaningLabel}: {part11.meaningStatement}
                </p>
              </div>
              <label className="flex items-start gap-3 text-sm leading-6 text-(--secondary)">
                <Checkbox
                  aria-label="I confirm the meaning of my signature"
                  checked={isMeaningConfirmed}
                  className="mt-1"
                  disabled={isSubmitting}
                  onCheckedChange={(checked) =>
                    setIsMeaningConfirmed(checked === true)
                  }
                />
                <span>
                  I confirm this meaning. My name, the date and time, and this
                  meaning will be printed with my signature.
                </span>
              </label>
              <p className="text-sm leading-6 text-(--secondary)">
                Enter your account&apos;s email address and password to sign.
              </p>
              <FieldShell
                autoComplete="username"
                disabled={isSubmitting}
                label="Email address"
                name="reauth-email"
                onChange={(event) => setReauthEmail(event.target.value)}
                readOnly={false}
                type="email"
                value={reauthEmail}
              />
              <FieldShell
                autoComplete="current-password"
                disabled={isSubmitting}
                label="Password"
                name="reauth-password"
                onChange={(event) => setReauthPassword(event.target.value)}
                readOnly={false}
                type="password"
                value={reauthPassword}
              />
            </div>
          ) : null}
          {submitError ? (
            <div className="notice notice-danger" role="alert">
              {submitError}
            </div>
          ) : null}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <ShellButton
              disabled={isDeclining || isSubmitting}
              onClick={() => {
                setIsFinishDialogOpen(false);
                setSubmitError(null);
              }}
              variant="secondary"
            >
              Back
            </ShellButton>
            <ShellButton
              disabled={!isReauthReady}
              loading={isSubmitting}
              onClick={handleFinishSigning}
            >
              {record.walletConsent
                ? isSubmitting
                  ? "Finishing with wallet…"
                  : "Sign with wallet"
                : providerSignature
                  ? isSubmitting
                    ? "Preparing..."
                    : `Continue to ${providerSignature.providerName}`
                  : isSubmitting
                    ? "Finishing..."
                    : rehearsal ? "Finish practice step" : "Finish signing"}
            </ShellButton>
          </div>
        </DialogFrame>
      ) : null}

      {consentedAt === null && !isDeclineDialogOpen ? (
        <DialogFrame
          description={rehearsal ? record.envelopeTitle : `${record.senderName} sent you "${record.envelopeTitle}" to sign electronically.`}
          onClose={() => undefined}
          title={rehearsal ? `Try signing as ${record.signer.name}` : "Before you sign"}
        >
          <div className="well max-h-[45vh] space-y-4 overflow-y-auto px-4 py-4 text-sm leading-6 text-(--secondary) sm:px-5">
            {record.disclosure.sections.map((section) => (
              <section key={section.heading}>
                <h3 className="font-bold text-(--fg)">{section.heading}</h3>
                <p className="mt-1">{section.text}</p>
              </section>
            ))}
          </div>
          <label className="flex items-start gap-3 text-sm leading-6 text-(--fg)">
            <Checkbox
              aria-label={rehearsal ? record.disclosure.statement : "I agree to use electronic records and signatures"}
              checked={isConsentChecked}
              className="mt-1"
              disabled={isSavingConsent}
              onCheckedChange={(checked) =>
                setIsConsentChecked(checked === true)
              }
            />
            <span>{record.disclosure.statement}</span>
          </label>
          {consentError ? (
            <div className="notice notice-danger" role="alert">
              {consentError}
            </div>
          ) : null}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <ShellButton
              disabled={isSavingConsent}
              onClick={() => {
                if (rehearsal) return rehearsal.exit();
                setDeclineError(null);
                setIsDeclineDialogOpen(true);
              }}
              variant="secondary"
            >
              {rehearsal ? "Back to review" : "Decline"}
            </ShellButton>
            <ShellButton
              disabled={!isConsentChecked}
              loading={isSavingConsent}
              onClick={handleConsent}
            >
              {rehearsal ? "Start practice step" : "Agree and continue"}
            </ShellButton>
          </div>
        </DialogFrame>
      ) : null}

      {isDeclineDialogOpen ? (
        <DialogFrame
          description={`The sender (${record.senderName}) will be notified that you declined. This cannot be undone.`}
          title="Decline to sign?"
          onClose={() => {
            if (isDeclining) {
              return;
            }

            setDeclineError(null);
            setIsDeclineDialogOpen(false);
          }}
        >
          <label className="grid gap-1.5">
            <span className="text-[0.8125rem] font-semibold text-(--secondary)">
              Reason (optional)
            </span>
            <Textarea
              autoFocus
              className="min-h-28"
              id="signing-decline-reason"
              name="signing-decline-reason"
              onChange={(event) => setDeclineReason(event.target.value)}
              placeholder="I'd like to discuss some terms first..."
              value={declineReason}
            />
          </label>
          {declineError ? (
            <div className="notice notice-danger" role="alert">
              {declineError}
            </div>
          ) : null}
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
            <ShellButton
              disabled={isDeclining}
              onClick={() => {
                setDeclineError(null);
                setIsDeclineDialogOpen(false);
              }}
              variant="secondary"
            >
              Cancel
            </ShellButton>
            <ShellButton
              loading={isDeclining}
              onClick={handleDeclineSigning}
              variant="danger"
            >
              {isDeclining ? "Declining..." : "Decline to sign"}
            </ShellButton>
          </div>
        </DialogFrame>
      ) : null}
    </div>
  );
}

function SigningToolbarStatus({
  hasLockedFields,
  invalidNumbers,
  remainingFields,
}: {
  hasLockedFields: boolean;
  invalidNumbers: number;
  remainingFields: number;
}) {
  const ready = remainingFields === 0 && invalidNumbers === 0;
  return (
    <div className="inline-flex min-h-10 items-center gap-2.5 rounded-full bg-(--surface) py-1.5 pl-2.5 pr-4">
      <span
        aria-hidden="true"
        className={`inline-flex size-6 items-center justify-center rounded-full ${
          ready
            ? "bg-(--success-soft) text-(--success)"
            : "bg-(--accent) text-white"
        }`}
      >
        {ready ? (
          <svg
            aria-hidden="true"
            className="size-3.5"
            fill="none"
            viewBox="0 0 16 16"
          >
            <path
              d="M3.5 8.5 6.5 11.5 12.5 4.5"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
            />
          </svg>
        ) : (
          <span className="text-[11px] font-bold leading-none">
            {invalidNumbers > 0 ? "!" : remainingFields}
          </span>
        )}
      </span>
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-bold leading-tight text-(--fg)">
          {invalidNumbers > 0
            ? "Check your number entry"
            : ready
            ? "Ready to finish"
            : `${remainingFields} required remaining`}
        </p>
        <p className="text-xs leading-tight text-(--tertiary)">
          {hasLockedFields ? "Locked values visible" : "Current signer view"}
        </p>
      </div>
    </div>
  );
}

function CurrentSignerField({
  checkboxValue,
  field,
  isInvalid,
  localDateLabel,
  onCheckboxChange,
  onSignatureClick,
  onTextChange,
  signatureEntry,
  textValue,
}: CurrentFieldControls) {
  const frame = getFieldFrame(field);
  const showInlineLabel = shouldShowInlineFieldLabel(field);
  const showInlineValue = shouldShowInlineFieldValue(field);

  if (field.type === "signature" || field.type === "initials") {
    return (
      <button
        aria-label={getSummaryLabel(field)}
        className={`absolute z-2 overflow-hidden rounded-[0.375rem] border-2 border-(--accent) text-(--accent-ink) transition ${
          signatureEntry?.value
            ? "bg-[rgb(var(--accent-rgb)/0.10)]"
            : "bg-[rgb(var(--accent-rgb)/0.07)] hover:bg-[rgb(var(--accent-rgb)/0.16)]"
        }`}
        data-signing-field="true"
        id={`signing-field-${field.id}`}
        onClick={onSignatureClick}
        style={frame}
        type="button"
      >
        <span className="pointer-events-none flex h-full w-full items-center justify-center overflow-hidden px-1 text-center">
          {signatureEntry?.inputMethod === "drawn" &&
          signatureEntry.imageDataUrl ? (
            <span className="relative block h-full w-full">
              <Image
                alt={`${field.type === "initials" ? "Initials" : "Signature"} preview`}
                className="object-contain p-1"
                fill
                src={signatureEntry.imageDataUrl}
                unoptimized
              />
            </span>
          ) : signatureEntry?.value && showInlineValue ? (
            <span
              className="block max-w-full truncate px-1 text-sm"
              style={{
                fontFamily:
                  signatureEntry.inputMethod === "typed"
                    ? typedSignatureFont
                    : undefined,
                fontSize:
                  signatureEntry.inputMethod === "typed"
                    ? "1.05rem"
                    : undefined,
              }}
            >
              {signatureEntry.value}
            </span>
          ) : showInlineLabel ? (
            <span className="block max-w-full truncate px-1 text-xs font-bold">
              {getCanvasFieldLabel(field)}
            </span>
          ) : null}
        </span>
      </button>
    );
  }

  if (field.type === "date") {
    return (
      <div
        className="absolute z-2 overflow-hidden rounded-[0.375rem] border border-(--border-strong) bg-white/92 text-sm text-(--fg)"
        data-signing-field="true"
        style={frame}
      >
        {showInlineValue ? (
          <p className="flex h-full items-center truncate px-2 text-[12px] font-semibold">
            {localDateLabel}
          </p>
        ) : null}
      </div>
    );
  }

  if (field.type === "text") {
    return (
      <div
        className="absolute z-2 overflow-hidden rounded-[0.375rem] border-2 border-(--accent) bg-[rgb(var(--accent-rgb)/0.07)] focus-within:bg-white"
        data-signing-field="true"
        style={frame}
      >
        <input
          aria-label={getFieldLabel(field)}
          className="h-full w-full border-none bg-transparent px-2 text-sm text-(--fg) outline-none placeholder:text-(--placeholder)"
          id={`signing-field-${field.id}`}
          name={`signing-field-${field.id}`}
          onChange={(event) => onTextChange(event.target.value)}
          placeholder={showInlineLabel ? getFieldLabel(field) : ""}
          value={textValue}
        />
      </div>
    );
  }

  if (field.type === "number") {
    return (
      <div
        className={`absolute z-2 overflow-hidden rounded-[0.375rem] border-2 focus-within:bg-white ${
          isInvalid
            ? "border-(--danger) bg-(--danger-soft)"
            : "border-(--accent) bg-[rgb(var(--accent-rgb)/0.07)]"
        }`}
        data-signing-field="true"
        style={frame}
        title={isInvalid ? NUMBER_ENTRY_MESSAGE : undefined}
      >
        <input
          aria-invalid={isInvalid ? true : undefined}
          aria-label={getFieldLabel(field)}
          autoComplete="off"
          className="h-full w-full border-none bg-transparent px-2 text-sm text-(--fg) outline-none placeholder:text-(--placeholder)"
          id={`signing-field-${field.id}`}
          inputMode="decimal"
          name={`signing-field-${field.id}`}
          onChange={(event) => onTextChange(event.target.value)}
          placeholder={showInlineLabel ? "Number" : ""}
          value={textValue}
        />
      </div>
    );
  }

  if (field.type === "dropdown") {
    return (
      <div
        className="absolute z-2 overflow-hidden rounded-[0.375rem] border-2 border-(--accent) bg-[rgb(var(--accent-rgb)/0.07)] focus-within:bg-white"
        data-signing-field="true"
        style={frame}
      >
        <select
          aria-label={getFieldLabel(field)}
          className={`h-full w-full cursor-pointer border-none bg-transparent bg-size-[0.75rem] bg-position-[right_0.25rem_center] pr-5 pl-1.5 text-sm outline-none ${
            textValue ? "text-(--fg)" : "text-(--secondary)"
          }`}
          id={`signing-field-${field.id}`}
          name={`signing-field-${field.id}`}
          onChange={(event) => onTextChange(event.target.value)}
          value={textValue}
        >
          <option value="">
            {field.required ? "Choose one" : "No answer"}
          </option>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
    );
  }

  if (field.type === "radio") {
    return (
      <button
        aria-checked={checkboxValue}
        aria-label={getFieldLabel(field)}
        className={`absolute z-2 flex items-center justify-center rounded-full border-2 border-(--accent) text-(--accent-ink) transition ${
          checkboxValue
            ? "bg-[rgb(var(--accent-rgb)/0.14)]"
            : "bg-white hover:bg-[rgb(var(--accent-rgb)/0.10)]"
        }`}
        data-signing-field="true"
        // An answer that is needed can be changed but not taken back; one
        // that is optional can be cleared by choosing it again.
        onClick={() => onCheckboxChange(field.required ? true : !checkboxValue)}
        role="radio"
        style={frame}
        type="button"
      >
        {checkboxValue ? (
          <span
            aria-hidden="true"
            className="block size-[52%] max-h-3 max-w-3 rounded-full bg-current"
          />
        ) : null}
      </button>
    );
  }

  return (
    <button
      aria-label={getFieldLabel(field)}
      aria-pressed={checkboxValue}
      className={`absolute z-2 flex items-center justify-center rounded-[0.25rem] border-2 border-(--accent) text-(--accent-ink) transition ${
        checkboxValue
          ? "bg-[rgb(var(--accent-rgb)/0.14)]"
          : "bg-white hover:bg-[rgb(var(--accent-rgb)/0.10)]"
      }`}
      data-signing-field="true"
      onClick={() => onCheckboxChange(!checkboxValue)}
      style={frame}
      type="button"
    >
      {checkboxValue ? (
        <svg
          aria-hidden="true"
          className="h-[68%] w-[68%] max-h-4 max-w-4 text-current"
          fill="none"
          viewBox="0 0 16 16"
        >
          <path
            d="M3.5 8.5 6.5 11.5 12.5 4.5"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
          />
        </svg>
      ) : null}
    </button>
  );
}

function DraftFieldStamp({ controls }: { controls: CurrentFieldControls }) {
  const { field, checkboxValue, localDateLabel, signatureEntry, textValue } = controls;
  const value = field.type === "date" ? localDateLabel : signatureEntry?.value || textValue.trim();
  if (!value && !checkboxValue && !signatureEntry?.imageDataUrl) return null;

  return (
    <div aria-hidden="true" className="contents">
      <VisibleFieldStamp field={{
        ...field,
        checked: checkboxValue,
        imageDataUrl: signatureEntry?.imageDataUrl,
        inputMethod: signatureEntry?.inputMethod,
        value,
      }} />
    </div>
  );
}

function VisibleFieldStamp({ field }: { field: FieldStamp }) {
  const frame = getFieldFrame(field);
  const showInlineLabel = shouldShowInlineFieldLabel(field);
  const showInlineValue = shouldShowInlineFieldValue(field);

  if (field.type === "radio") {
    return (
      <div
        className="pointer-events-none absolute z-1 flex items-center justify-center rounded-full border border-(--border-strong) bg-[rgba(28,29,43,0.03)]"
        data-signing-field="true"
        style={frame}
      >
        {field.checked ? (
          <span
            aria-hidden="true"
            className="block size-[52%] max-h-3 max-w-3 rounded-full bg-(--secondary)"
          />
        ) : null}
      </div>
    );
  }

  if (field.type === "checkbox") {
    return (
      <div
        className="pointer-events-none absolute z-1 flex items-center justify-center rounded-[0.25rem] border border-(--border-strong) bg-[rgba(28,29,43,0.03)]"
        data-signing-field="true"
        style={frame}
      >
        {field.checked ? (
          <svg
            aria-hidden="true"
            className="h-[68%] w-[68%] max-h-4 max-w-4 text-(--secondary)"
            fill="none"
            viewBox="0 0 16 16"
          >
            <path
              d="M3.5 8.5 6.5 11.5 12.5 4.5"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth="2"
            />
          </svg>
        ) : null}
      </div>
    );
  }

  if (
    (field.type === "signature" || field.type === "initials") &&
    field.imageDataUrl
  ) {
    return (
      <div
        className="pointer-events-none absolute z-1 overflow-hidden rounded-[0.375rem] border border-(--border-strong) bg-[rgba(28,29,43,0.03)]"
        data-signing-field="true"
        style={frame}
      >
        <Image
          alt={`${field.signerName} completed ${field.type}`}
          className="object-contain"
          fill
          src={field.imageDataUrl}
          unoptimized
        />
      </div>
    );
  }

  return (
    <div
      className="pointer-events-none absolute z-1 overflow-hidden rounded-[0.375rem] border border-(--border-strong) bg-[rgba(28,29,43,0.03)] text-(--secondary)"
      data-signing-field="true"
      style={frame}
    >
      <div className="flex h-full w-full items-center overflow-hidden px-1">
        {showInlineValue ? (
          <p
            className={`truncate ${
              showInlineLabel ? "text-[12px]" : "w-full text-center text-[11px]"
            } font-medium`}
            style={{
              fontFamily:
                field.inputMethod === "typed" &&
                (field.type === "signature" || field.type === "initials")
                  ? typedSignatureFont
                  : undefined,
              fontSize:
                field.inputMethod === "typed" &&
                (field.type === "signature" || field.type === "initials")
                  ? "1rem"
                  : undefined,
            }}
          >
            {getVisibleFieldValue(field)}
          </p>
        ) : showInlineLabel ? (
          <p className="w-full truncate text-center text-[11px] font-semibold text-(--tertiary)">
            {getCanvasFieldLabel(field)}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function SignatureModal({
  rehearsal,
  existingEntry,
  drawnSignatureVersion,
  fieldId,
  fieldLabel,
  fieldType,
  onApply,
  onClearDrawnSignature,
  onClose,
  onModeChange,
  signatureMode,
  signerName,
}: {
  rehearsal: boolean;
  existingEntry?: SignatureEntry;
  drawnSignatureVersion: number;
  fieldId: string;
  fieldLabel?: string;
  fieldType: "initials" | "signature";
  onApply: (entry: SignatureEntry) => void;
  onClearDrawnSignature: () => void;
  onClose: () => void;
  onModeChange: (mode: "drawn" | "typed") => void;
  signatureMode: "drawn" | "typed";
  signerName: string;
}) {
  const [drawnSignatureDataUrl, setDrawnSignatureDataUrl] = useState<
    string | null
  >(
    existingEntry?.inputMethod === "drawn"
      ? (existingEntry.imageDataUrl ?? null)
      : null,
  );
  const [typedSignatureValue, setTypedSignatureValue] = useState(() => {
    if (existingEntry?.inputMethod === "typed" && existingEntry.value.trim()) {
      return existingEntry.value;
    }

    return fieldType === "initials" ? getInitials(signerName) : signerName;
  });
  const drawPreviewMessage =
    drawnSignatureVersion === 0
      ? "Draw with mouse or finger"
      : `Canvas cleared ${drawnSignatureVersion} time${drawnSignatureVersion === 1 ? "" : "s"}`;
  const typedPlaceholder =
    fieldType === "initials" ? "Type your initials" : "Type your signature";
  const normalizedTypedSignatureValue = typedSignatureValue.trim();
  const canApply =
    signatureMode === "typed"
      ? normalizedTypedSignatureValue.length > 0
      : Boolean(drawnSignatureDataUrl);

  function handleTypedSignatureValueChange(value: string) {
    if (fieldType === "initials") {
      setTypedSignatureValue(value.toUpperCase().slice(0, 4));
      return;
    }

    setTypedSignatureValue(value);
  }

  return (
    <DialogFrame
      description={rehearsal ? "Use a practice name or draw a mark for this rehearsal." : "By signing, you agree that this electronic signature is the legal equivalent of your manual signature."}
      title={
        fieldType === "initials" ? "Add your initials" : "Add your signature"
      }
      onClose={onClose}
      returnFocusId={`signing-field-${fieldId}`}
    >
      {fieldLabel && <p className="font-semibold text-(--fg) [overflow-wrap:anywhere]">{fieldLabel}</p>}
      <Tabs
        className="gap-4"
        onValueChange={(value) => onModeChange(value as "typed" | "drawn")}
        value={signatureMode}
      >
        <TabsList className="segmented flex h-auto w-full p-1 group-data-horizontal/tabs:h-auto">
          <TabsTrigger
            className="segmented-item h-auto min-h-10 flex-1 data-active:bg-white data-active:text-(--fg) data-active:shadow-[0_1px_3px_rgba(28,29,43,0.12)] after:hidden"
            value="typed"
          >
            Type
          </TabsTrigger>
          <TabsTrigger
            className="segmented-item h-auto min-h-10 flex-1 data-active:bg-white data-active:text-(--fg) data-active:shadow-[0_1px_3px_rgba(28,29,43,0.12)] after:hidden"
            value="drawn"
          >
            Draw
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {signatureMode === "typed" ? (
        <div className="space-y-4">
          <label className="grid gap-1.5">
            <span className="text-[0.8125rem] font-semibold text-(--secondary)">
              {fieldType === "initials" ? "Type initials" : "Type signature"}
            </span>
            <input
              autoFocus
              className="field-input"
              id={`signature-modal-${fieldType}`}
              maxLength={fieldType === "initials" ? 4 : 80}
              name={`signature-modal-${fieldType}`}
              onChange={(event) =>
                handleTypedSignatureValueChange(event.target.value)
              }
              placeholder={typedPlaceholder}
              value={typedSignatureValue}
            />
          </label>

          <div className="well px-6 py-8 text-center">
            <p
              className={`text-[40px] leading-none [overflow-wrap:anywhere] sm:text-[52px] ${
                normalizedTypedSignatureValue
                  ? "text-(--fg)"
                  : "text-(--placeholder)"
              }`}
              style={{ fontFamily: typedSignatureFont }}
            >
              {normalizedTypedSignatureValue || typedPlaceholder}
            </p>
            <p className="mt-4 text-xs font-medium text-(--tertiary)">
              Rendered in signature style
            </p>
          </div>
        </div>
      ) : (
        <div className="well p-3">
          <SignatureDrawCanvas
            emptyMessage={drawPreviewMessage}
            initialDataUrl={
              drawnSignatureVersion === 0 &&
              existingEntry?.inputMethod === "drawn"
                ? (existingEntry.imageDataUrl ?? null)
                : null
            }
            key={drawnSignatureVersion}
            onChange={setDrawnSignatureDataUrl}
          />
          <div className="mt-2 flex justify-end">
            <ShellButton
              className="min-h-10 px-4 text-sm"
              onClick={() => {
                setDrawnSignatureDataUrl(null);
                onClearDrawnSignature();
              }}
              variant="ghost"
            >
              Clear
            </ShellButton>
          </div>
        </div>
      )}

      <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
        <ShellButton onClick={onClose} variant="secondary">
          Cancel
        </ShellButton>
        <ShellButton
          disabled={!canApply}
          onClick={() =>
            onApply(
              signatureMode === "drawn"
                ? {
                    imageDataUrl: drawnSignatureDataUrl,
                    inputMethod: "drawn",
                    value:
                      fieldType === "initials"
                        ? "Drawn initials"
                        : "Drawn signature",
                  }
                : {
                    imageDataUrl: null,
                    inputMethod: "typed",
                    value: normalizedTypedSignatureValue,
                  },
            )
          }
        >
          {fieldType === "initials" ? "Apply initials" : "Apply signature"}
        </ShellButton>
      </div>
    </DialogFrame>
  );
}

function SignatureDrawCanvas({
  emptyMessage,
  initialDataUrl,
  onChange,
}: {
  emptyMessage: string;
  initialDataUrl?: string | null;
  onChange: (value: string | null) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef(false);
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const storedDataUrlRef = useRef<string | null>(initialDataUrl ?? null);
  const [hasSignature, setHasSignature] = useState(Boolean(initialDataUrl));

  useEffect(() => {
    const canvas = canvasRef.current;

    if (!canvas) {
      return;
    }

    const redrawStoredImage = () => {
      const context = canvas.getContext("2d");

      if (!context) {
        return;
      }

      context.clearRect(0, 0, canvas.width, canvas.height);

      if (!storedDataUrlRef.current) {
        return;
      }

      const image = new window.Image();

      image.onload = () => {
        context.drawImage(image, 0, 0, canvas.clientWidth, canvas.clientHeight);
      };
      image.src = storedDataUrlRef.current;
    };

    const resizeCanvas = () => {
      const ratio = Math.max(window.devicePixelRatio || 1, 1);
      const width = Math.max(canvas.offsetWidth, 1);
      const height = Math.max(canvas.offsetHeight, 1);

      canvas.width = Math.floor(width * ratio);
      canvas.height = Math.floor(height * ratio);
      const context = canvas.getContext("2d");

      if (!context) {
        return;
      }

      context.scale(ratio, ratio);
      context.lineCap = "round";
      context.lineJoin = "round";
      context.lineWidth = 2.2;
      context.strokeStyle = "#111111";
      redrawStoredImage();
    };

    resizeCanvas();
    setHasSignature(Boolean(storedDataUrlRef.current));
    window.addEventListener("resize", resizeCanvas);

    return () => {
      window.removeEventListener("resize", resizeCanvas);
    };
  }, [onChange]);

  function getCanvasPoint(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;

    if (!canvas) {
      return null;
    }

    const rect = canvas.getBoundingClientRect();

    if (rect.width === 0 || rect.height === 0) {
      return null;
    }

    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;

    return { x, y };
  }

  function commitDrawing() {
    const canvas = canvasRef.current;

    if (!canvas) {
      return;
    }

    const dataUrl = canvas.toDataURL("image/png");

    storedDataUrlRef.current = dataUrl;
    setHasSignature(true);
    onChange(dataUrl);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    const point = getCanvasPoint(event);

    if (!canvas || !context || !point) {
      return;
    }

    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    isDrawingRef.current = true;
    lastPointRef.current = point;
    context.beginPath();
    context.arc(point.x, point.y, 1.2, 0, Math.PI * 2);
    context.fillStyle = "#111111";
    context.fill();
    context.beginPath();
    context.moveTo(point.x, point.y);
    setHasSignature(true);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    const point = getCanvasPoint(event);

    if (
      !isDrawingRef.current ||
      !canvas ||
      !context ||
      !point ||
      !lastPointRef.current
    ) {
      return;
    }

    event.preventDefault();
    context.beginPath();
    context.moveTo(lastPointRef.current.x, lastPointRef.current.y);
    context.lineTo(point.x, point.y);
    context.stroke();
    lastPointRef.current = point;
    setHasSignature(true);
  }

  function handlePointerEnd(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;

    if (!isDrawingRef.current || !canvas) {
      return;
    }

    event.preventDefault();
    isDrawingRef.current = false;
    lastPointRef.current = null;
    canvas.releasePointerCapture(event.pointerId);
    commitDrawing();
  }

  return (
    <div className="relative overflow-hidden rounded-xl border-2 border-dashed border-(--border-strong) bg-white">
      <canvas
        aria-label="Draw signature canvas"
        className="h-[220px] w-full touch-none"
        onPointerCancel={handlePointerEnd}
        onPointerDown={handlePointerDown}
        onPointerLeave={handlePointerEnd}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        ref={canvasRef}
      />
      {!hasSignature ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-sm text-(--tertiary)">
          {emptyMessage}
        </div>
      ) : null}
    </div>
  );
}

function DialogFrame({
  children,
  description,
  onClose,
  returnFocusId,
  title,
}: {
  children: ReactNode;
  description: string;
  onClose: () => void;
  returnFocusId?: string;
  title: string;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] max-w-[600px] overflow-y-auto p-0"
        onCloseAutoFocus={(event) => {
          const trigger = returnFocusId && document.getElementById(returnFocusId);
          if (trigger) {
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }
        }}
        showCloseButton={false}
      >
        <div>
          <DialogHeader className="space-y-2 px-6 pt-6 sm:px-8 sm:pt-8">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-5 px-6 pb-6 pt-5 sm:px-8 sm:pb-8">
            {children}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FieldStatusRow({
  isComplete,
  isInvalid,
  label,
  required,
  value,
}: {
  isComplete: boolean;
  /** Filled in, but with something the field cannot take. */
  isInvalid: boolean;
  label: string;
  required: boolean;
  value: string;
}) {
  return (
    <div className="well flex items-center justify-between gap-3 rounded-xl px-3.5 py-3">
      <div className="min-w-0">
        <p className="text-xs font-semibold text-(--tertiary) [overflow-wrap:anywhere]">{label}</p>
        <p className="mt-0.5 truncate text-sm font-semibold text-(--fg)">
          {value}
        </p>
      </div>
      <span
        className={`pill shrink-0 ${
          isInvalid
            ? "pill-danger"
            : isComplete
              ? "pill-success"
              : required ? "pill-accent" : "pill-neutral"
        }`}
      >
        {isInvalid ? "Fix this" : isComplete ? "Complete" : required ? "Required" : "Optional"}
      </span>
    </div>
  );
}
