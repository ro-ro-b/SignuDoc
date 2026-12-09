import type { TenantRouting } from "../dual-tenant/protocol.ts";
import {
  templateNameSchema,
  templateRoleNameSchema,
} from "../schemas/template.ts";
import {
  MAX_SIGNERS_PER_ENVELOPE,
  MAX_UPLOAD_SIZE_BYTES,
} from "../types/domain.ts";
import type {
  DocuSignImportIssue,
  DocuSignImportRole,
  DocuSignImportTab,
  DocuSignMappedType,
  DocuSignTemplateImport,
} from "./model.ts";

function issue(
  code: string,
  message: string,
  tabId?: string,
): DocuSignImportIssue {
  return { code, message, ...(tabId ? { tabId } : {}) };
}

const MAX_PDF_BASE64_LENGTH = Math.ceil(MAX_UPLOAD_SIZE_BYTES / 3) * 4;
export const MAX_DOCUSIGN_JSON_LENGTH = MAX_PDF_BASE64_LENGTH + 512 * 1024;
const MAX_TABS = 500;

const tabTypes = {
  signHereTabs: { type: "signature", label: "Signature" },
  initialHereTabs: { type: "initials", label: "Initials" },
  dateSignedTabs: { type: "date", label: "Date signed" },
  textTabs: { type: "text", label: "Text" },
  checkboxTabs: { type: "checkbox", label: "Checkbox" },
  numberTabs: { type: "number", label: "Number" },
} as const satisfies Record<
  string,
  { type: DocuSignMappedType; label: string }
>;

type JsonObject = Record<string, unknown>;

function object(value: unknown, name: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`The DocuSign export has an invalid ${name}.`);
  }
  return value as JsonObject;
}

function array(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value))
    throw new Error(`The DocuSign export has an invalid ${name} list.`);
  return value;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function identifier(value: unknown, name: string): string {
  const id =
    Number.isSafeInteger(value) && Number(value) >= 0
      ? String(value)
      : string(value);
  if (!id || !/^[a-z0-9._-]{1,120}$/i.test(id)) {
    throw new Error(`The DocuSign export has an invalid ${name}.`);
  }
  return id;
}

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (typeof value === "object" && Object.keys(value).length === 0)
  );
}

function number(value: unknown): number | undefined {
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim())) {
    value = Number(value);
  }
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function positiveInteger(value: unknown, label: string): number {
  const count = number(value);
  if (count === undefined || !Number.isSafeInteger(count) || count < 1) {
    throw new Error(`The DocuSign export has an invalid ${label}.`);
  }
  return count;
}

function flag(value: unknown): boolean | undefined {
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return undefined;
}

function optionalFlag(value: unknown, name: string): boolean | undefined {
  if (value == null || value === "") return undefined;
  const result = flag(value);
  if (result === undefined)
    throw new Error(`The DocuSign export has an invalid ${name}.`);
  return result;
}

function keys(list: string): Set<string> {
  return new Set(list.split(/\s+/).filter(Boolean));
}

type SupportedProperties = {
  names: Set<string>;
  defaults?: Record<string, string | boolean>;
};

const templateProperties: SupportedProperties = {
  names:
    keys(`name description envelopeTemplateDefinition envelope documents recipients templateId templateUri
    emailSubject emailBlurb emailSettings notification pageCount uri status
    created createdDateTime lastUsed lastUsedDateTime lastModified lastModifiedDateTime lastModifiedBy
    folderId folderIds folderName owner shared sharedWith sender favorite isFavorite
    documentsUri documentsCombinedUri recipientsUri templatesUri certificateUri notificationUri
    autoNavigation disableResponsiveDocument envelopeLocation envelopeIdStamping autoMatch autoMatchSpecifiedByUser
    customFields customFieldsUri brandId`),
  defaults: {
    allowMarkup: false,
    allowReassign: false,
    authoritativeCopy: false,
    enableWetSign: false,
    enforceSignerVisibility: false,
    passwordProtected: false,
    messageLock: false,
    recipientsLock: false,
    brandLock: false,
    allowRecipientRecursion: false,
    signerCanSignOnMobile: true,
    useDisclosure: true,
    signingLocation: "online",
    is21CFRPart11: false,
    isSignatureProviderEnvelope: false,
  },
};

const documentProperties: SupportedProperties = {
  names: keys("documentBase64 name documentId fileExtension order pages uri"),
  defaults: {
    documentGroup: "content",
    display: "inline",
    includeInDownload: true,
    signerMustAcknowledge: "no_interaction",
    templateLocked: false,
    templateRequired: false,
    transformPdfFields: false,
    requireSignature: false,
  },
};

const signerProperties: SupportedProperties = {
  names:
    keys(`recipientId recipientIdGuid roleName routingOrder tabs completedCount
    email name note emailNotification inheritEmailNotificationConfiguration autoNavigation
    `),
  defaults: {
    recipientType: "signer",
    deliveryMethod: "email",
    agentCanEditEmail: false,
    agentCanEditName: false,
    defaultRecipient: false,
    requireIdLookup: false,
    signInEachLocation: false,
    templateAccessCodeRequired: false,
    templateLocked: false,
    templateRequired: false,
    addAccessCodeToEmail: false,
    requireSignerCertificate: false,
    requireSignOnPaper: false,
    recipientSuppliesTabs: false,
  },
};

const tabProperties: SupportedProperties = {
  names:
    keys(`documentId recipientId pageNumber xPosition yPosition width height anchorString
    anchorXOffset anchorYOffset anchorUnits anchorIgnoreIfNotPresent anchorCaseSensitive
    anchorMatchWholeWord anchorHorizontalAlignment anchorTabProcessorVersion
    tabLabel name tabId tabType required optional scaleValue font fontColor fontSize
    bold italic underline disableAutoSize`),
  defaults: {
    locked: false,
    templateLocked: false,
    templateRequired: false,
    concealValueOnDocument: false,
    requireAll: false,
    requireInitialOnSharedChange: false,
    shared: false,
    collaborative: false,
    selected: false,
    stampType: "signature",
  },
};

function unsupportedProperties(
  record: JsonObject,
  properties: SupportedProperties,
): string[] {
  return Object.keys(record).filter((key) => {
    const value = record[key];
    if (properties.names.has(key) || isEmpty(value)) return false;
    const defaults = properties.defaults;
    if (!defaults || !Object.hasOwn(defaults, key)) return true;
    const expected = defaults[key];
    return (
      (typeof expected === "boolean"
        ? flag(value)
        : string(value)?.toLowerCase()) !== expected
    );
  });
}

function applyUnsupported(
  issues: DocuSignImportIssue[],
  record: JsonObject,
  properties: SupportedProperties,
  context: string,
) {
  for (const key of unsupportedProperties(record, properties)) {
    issues.push(
      issue(
        "unsupported_setting",
        `${context} uses ${key.slice(0, 64)}, which this import cannot preserve.`,
      ),
    );
  }
}

function pdfBase64(value: unknown): string | undefined {
  if (value === "" || value === null || value === undefined) return undefined;
  if (typeof value !== "string")
    throw new Error("The embedded PDF is invalid.");
  const base64 = value.replace(/[\t\n\r ]+/g, "");
  const length = base64.length;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  if (
    length === 0 ||
    length > MAX_PDF_BASE64_LENGTH ||
    length % 4 !== 0 ||
    (length / 4) * 3 - padding > MAX_UPLOAD_SIZE_BYTES ||
    !/^[a-z0-9+/]+$/i.test(base64.slice(0, length - padding)) ||
    atob(base64.slice(0, 8)).slice(0, 5) !== "%PDF-"
  ) {
    throw new Error(
      "The embedded PDF is invalid or exceeds the PDF upload limit.",
    );
  }
  return base64;
}

function templateRouting(roles: readonly DocuSignImportRole[]): TenantRouting {
  const groups = [...new Set(roles.map((role) => role.routingOrder))];
  if (groups.length === roles.length) return "ordered";
  if (groups.length === 1) return "parallel";
  return `mixed:${roles.map((role) => groups.indexOf(role.routingOrder) + 1).join(",")}`;
}

function parseTab(
  raw: JsonObject,
  kind: string,
  tabId: string,
  roleId: string,
  documentId: string,
): DocuSignImportTab {
  const mapping = Object.hasOwn(tabTypes, kind)
    ? tabTypes[kind as keyof typeof tabTypes]
    : undefined;
  const label =
    string(raw.tabLabel) ?? string(raw.name) ?? mapping?.label ?? kind;
  const requiredFlag = optionalFlag(raw.required, "field required setting");
  const optionalFlagValue = optionalFlag(
    raw.optional,
    "field optional setting",
  );
  if (requiredFlag !== undefined && optionalFlagValue === requiredFlag) {
    throw new Error(
      "The DocuSign export has conflicting required and optional field settings.",
    );
  }
  const required = requiredFlag ?? !(optionalFlagValue ?? false);
  const sourceId = isEmpty(raw.tabId)
    ? undefined
    : identifier(raw.tabId, "field ID");
  const tab: DocuSignImportTab = {
    id: tabId,
    sourceId,
    roleId,
    kind,
    label,
    required,
    type: mapping?.type,
    canPlace: false,
    canExclude: false,
  };
  const optionalNote = !required && kind === "noteTabs";
  const settings =
    optionalNote && typeof raw.value === "string"
      ? Object.fromEntries(
          Object.entries(raw).filter(([key]) => key !== "value"),
        )
      : raw;
  const unsupported = unsupportedProperties(settings, tabProperties);
  if (unsupported.length) {
    return {
      ...tab,
      issue: issue(
        "unsupported_tab_setting",
        `This field uses ${unsupported[0].slice(0, 64)}, which this import cannot preserve.`,
        tabId,
      ),
    };
  }
  if (
    (!isEmpty(raw.documentId) &&
      identifier(raw.documentId, "field document ID") !== documentId) ||
    (!isEmpty(raw.recipientId) &&
      identifier(raw.recipientId, "field recipient ID") !== roleId)
  ) {
    return {
      ...tab,
      issue: issue(
        "wrong_owner",
        "This field refers to another document or signer.",
        tabId,
      ),
    };
  }
  if (
    !isEmpty(raw.tabType) &&
    string(raw.tabType)?.toLowerCase() !==
      kind.replace(/Tabs$/, "").toLowerCase()
  ) {
    return {
      ...tab,
      issue: issue(
        "conflicting_tab_type",
        "The exported field type conflicts with its field group.",
        tabId,
      ),
    };
  }
  if (label.startsWith("\\*")) {
    return {
      ...tab,
      issue: issue(
        "linked_tab_label",
        "This field label links values across fields in DocuSign.",
        tabId,
      ),
    };
  }
  if (
    !mapping ||
    (["signature", "initials", "date"].includes(mapping.type) && !required)
  ) {
    const canExclude = optionalNote;
    return {
      ...tab,
      canExclude,
      issue: issue(
        "unsupported_tab",
        canExclude
          ? "SignuDoc has no equivalent optional note field. Review the note in DocuSign before omitting it."
          : "SignuDoc cannot preserve this field type and requirement.",
        tabId,
      ),
    };
  }
  // DocuSign exports can include labels longer than the native field limit.
  // Keep the label intact and fail closed instead of hiding its meaning.
  if (label.length > 120) {
    return {
      ...tab,
      issue: issue(
        "invalid_label",
        "This field label exceeds SignuDoc's 120-character limit.",
        tabId,
      ),
    };
  }

  tab.canPlace = true;
  tab.canExclude = !required;
  if (!isEmpty(raw.anchorString)) {
    if (!string(raw.anchorString))
      throw new Error("The DocuSign export has an invalid field anchor.");
    return {
      ...tab,
      issue: issue(
        "anchor",
        `Find “${string(raw.anchorString)?.slice(0, 100)}” on the PDF. If it appears in one intended location, place the field there. For repeated anchors, update the source template before importing.`,
        tabId,
      ),
    };
  }
  if (!isEmpty(raw.scaleValue) && number(raw.scaleValue) !== 1) {
    return {
      ...tab,
      issue: issue(
        "field_scale",
        "Review the source size and place this scaled DocuSign field on the PDF.",
        tabId,
      ),
    };
  }
  const page = number(raw.pageNumber);
  const x = number(raw.xPosition);
  const y = number(raw.yPosition);
  const width = number(raw.width);
  const height = number(raw.height);
  if (
    page === undefined ||
    x === undefined ||
    y === undefined ||
    !width ||
    !height
  ) {
    return {
      ...tab,
      issue: issue(
        "missing_position",
        "This field has no complete fixed rectangle. Place it on the PDF.",
        tabId,
      ),
    };
  }
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    x < 0 ||
    y < 0 ||
    width < 0 ||
    height < 0
  ) {
    return {
      ...tab,
      issue: issue(
        "invalid_position",
        "This field has an invalid page or rectangle. Verify the correct location before placing it.",
        tabId,
      ),
    };
  }
  // Fixed DocuSign Sign Here placement adds a 21-point offset to the supplied y value.
  // https://developers.docusign.com/docs/esign-rest-api/v2/reference/envelopes/enveloperecipienttabs
  tab.position = {
    page,
    x,
    y: y + (mapping.type === "signature" ? 21 : 0),
    width,
    height,
  };
  return tab;
}

export function parseDocuSignTemplate(source: string): DocuSignTemplateImport {
  if (source.length > MAX_DOCUSIGN_JSON_LENGTH) {
    throw new Error("The DocuSign export exceeds the import size limit.");
  }
  let json: unknown;
  try {
    json = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Choose a valid DocuSign template JSON export.");
  }
  const outer = object(json, "template");
  const issues: DocuSignImportIssue[] = [];
  const notices: string[] = [];
  const wrapper =
    outer.envelopeTemplate === undefined
      ? outer
      : object(outer.envelopeTemplate, "template wrapper");
  if (outer !== wrapper) {
    applyUnsupported(
      issues,
      outer,
      { names: keys("envelopeTemplate") },
      "The export wrapper",
    );
  }
  const definition =
    wrapper.envelopeTemplateDefinition == null
      ? {}
      : object(wrapper.envelopeTemplateDefinition, "template definition");
  const template =
    wrapper.envelope === undefined
      ? wrapper
      : object(wrapper.envelope, "template envelope");
  if (
    template !== wrapper &&
    (wrapper.documents !== undefined || wrapper.recipients !== undefined)
  ) {
    throw new Error("The DocuSign export has conflicting envelope locations.");
  }
  const templateRecords = [...new Set([wrapper, definition, template])];
  for (const record of templateRecords) {
    if (!isEmpty(record.emailSettings)) {
      const settings = object(record.emailSettings, "email settings");
      applyUnsupported(
        issues,
        settings,
        { names: keys("replyEmailAddressOverride replyEmailNameOverride") },
        "The template email settings",
      );
    }
    applyUnsupported(issues, record, templateProperties, "The template");
    const status = string(record.status);
    if (status && status.toLowerCase() !== "created") {
      issues.push(
        issue(
          "envelope_status",
          "Import a template export from DocuSign. This export is for an envelope that has already been used.",
        ),
      );
    }
  }
  const names = templateRecords.flatMap((record) => string(record.name) ?? []);
  if (new Set(names).size > 1)
    throw new Error("The DocuSign export has conflicting template names.");
  const name = templateNameSchema.safeParse(names[0]);
  if (!name.success)
    throw new Error(
      "The DocuSign export needs a template name of up to 160 characters.",
    );

  const documents = array(template.documents, "document");
  if (documents.length !== 1)
    throw new Error("Import a DocuSign template with exactly one PDF.");
  const rawDocument = object(documents[0], "document");
  applyUnsupported(issues, rawDocument, documentProperties, "The document");
  if (
    rawDocument.fileExtension !== undefined &&
    !isEmpty(rawDocument.fileExtension) &&
    string(rawDocument.fileExtension)?.toLowerCase() !== "pdf"
  ) {
    throw new Error("The DocuSign template document must be a PDF.");
  }
  const documentName = string(rawDocument.name);
  if (!documentName)
    throw new Error("The DocuSign export needs a document name.");
  const counts = [
    ...templateRecords.map((record) => record.pageCount),
    rawDocument.pages,
  ]
    .filter((value) => !isEmpty(value))
    .map((value) => positiveInteger(value, "PDF page count"));
  if (new Set(counts).size > 1)
    throw new Error("The DocuSign export has conflicting PDF page counts.");
  const document = {
    id: identifier(rawDocument.documentId, "document ID"),
    name: documentName,
    base64: pdfBase64(rawDocument.documentBase64),
    pageCount: counts[0],
  };

  const recipients = object(template.recipients, "recipients");
  for (const [kind, group] of Object.entries(recipients)) {
    if (["signers", "recipientCount"].includes(kind) || isEmpty(group))
      continue;
    issues.push(
      issue(
        "unsupported_recipient",
        `This template uses ${kind.slice(0, 64)}, which may change who signs, views, or receives the agreement.`,
      ),
    );
  }
  const signers =
    recipients.signers == null ? [] : array(recipients.signers, "signer");
  if (signers.length > MAX_SIGNERS_PER_ENVELOPE) {
    throw new Error(
      `Import between 1 and ${MAX_SIGNERS_PER_ENVELOPE} signing roles.`,
    );
  }
  if (!signers.length)
    issues.push(
      issue("no_signer", "The template needs at least one signing role."),
    );
  if (
    !isEmpty(recipients.recipientCount) &&
    number(recipients.recipientCount) !== signers.length &&
    !issues.some((problem) => problem.code === "unsupported_recipient")
  ) {
    issues.push(
      issue(
        "recipient_count",
        "The recipient count does not match the signing roles in the export.",
      ),
    );
  }
  const tabs: DocuSignImportTab[] = [];
  const roles: DocuSignImportRole[] = [];
  const roleIds = new Set<string>();
  const roleNames = new Set<string>();
  const tabIds = new Set<string>();
  for (const value of signers) {
    const signer = object(value, "signer");
    const roleName = templateRoleNameSchema.safeParse(signer.roleName);
    if (!roleName.success)
      throw new Error(
        "Every signer needs a named template role of up to 60 characters.",
      );
    const roleId = identifier(signer.recipientId, "signer ID");
    if (roleIds.has(roleId) || roleNames.has(roleName.data.toLowerCase())) {
      throw new Error(
        "Every signing role needs a unique name and recipient ID.",
      );
    }
    roleIds.add(roleId);
    roleNames.add(roleName.data.toLowerCase());
    const routingOrder =
      signers.length === 1 && signer.routingOrder === undefined
        ? 1
        : positiveInteger(signer.routingOrder, "signing order");
    roles.push({ id: roleId, name: roleName.data, routingOrder });
    applyUnsupported(issues, signer, signerProperties, `Role ${roleName.data}`);
    if (signer.tabs == null) continue;
    for (const [kind, group] of Object.entries(
      object(signer.tabs, "signer tabs"),
    )) {
      if (group === null) continue;
      for (const item of array(group, "signing field")) {
        if (tabs.length >= MAX_TABS)
          throw new Error(`Import at most ${MAX_TABS} DocuSign fields.`);
        const tab = parseTab(
          object(item, "field"),
          kind,
          `tab-${tabs.length + 1}`,
          roleId,
          document.id,
        );
        if (tab.sourceId && tabIds.has(tab.sourceId)) {
          throw new Error("The DocuSign export repeats a field ID.");
        }
        if (tab.sourceId) tabIds.add(tab.sourceId);
        tabs.push(tab);
      }
    }
  }

  if (
    templateRecords.some((record) =>
      [
        "notification",
        "emailSettings",
        "emailBlurb",
        "emailSubject",
        "envelopeIdStamping",
        "brandId",
      ].some((key) => !isEmpty(record[key])),
    )
  ) {
    notices.push(
      "SignuDoc supplies the email, reminder, expiry and document stamp settings for the new agreement.",
    );
  }
  if (
    signers.some((signer) => {
      const value = signer as JsonObject;
      return ["email", "name", "note", "emailNotification"].some(
        (key) => !isEmpty(value[key]),
      );
    })
  ) {
    notices.push(
      "Choose recipients in SignuDoc. The export's recipient details and messages stay with the source template.",
    );
  }
  if (templateRecords.some((record) => !isEmpty(record.customFields))) {
    notices.push(
      "Template-level DocuSign metadata stays with the source template.",
    );
  }

  roles.sort((a, b) => a.routingOrder - b.routingOrder);
  return {
    name: name.data,
    document,
    roles,
    routing: templateRouting(roles),
    tabs,
    issues,
    notices,
  };
}
