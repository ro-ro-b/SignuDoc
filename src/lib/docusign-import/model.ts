import type { TenantRouting } from "../dual-tenant/protocol.ts";
import { fieldPlacementSchema, type FieldPlacement } from "../schemas/field.ts";
export { MAX_DOCUSIGN_JSON_LENGTH, parseDocuSignTemplate } from "./source.ts";

export type DocuSignMappedType =
  "signature" | "initials" | "date" | "text" | "checkbox" | "number";

export type DocuSignImportIssue = {
  code: string;
  message: string;
  tabId?: string;
};

export type DocuSignPosition = {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
};
type Page = { widthPt: number; heightPt: number; rotation?: number };
export type DocuSignImportRole = {
  id: string;
  name: string;
  routingOrder: number;
};

export type DocuSignImportTab = {
  id: string;
  sourceId?: string;
  roleId: string;
  kind: string;
  label: string;
  required: boolean;
  type?: DocuSignMappedType;
  canPlace: boolean;
  canExclude: boolean;
  position?: DocuSignPosition;
  issue?: DocuSignImportIssue;
};

export type DocuSignTemplateImport = {
  name: string;
  document: { id: string; name: string; base64?: string; pageCount?: number };
  roles: DocuSignImportRole[];
  routing: TenantRouting;
  tabs: DocuSignImportTab[];
  issues: DocuSignImportIssue[];
  notices: string[];
};

export type DocuSignTabResolution =
  | ({ action: "place"; type?: DocuSignMappedType } & DocuSignPosition)
  | { action: "exclude"; reason: string };

export type DocuSignReviewedTab = DocuSignImportTab & {
  field?: FieldPlacement;
  excludedReason?: string;
  issues: DocuSignImportIssue[];
};

function issue(
  code: string,
  message: string,
  tabId?: string,
): DocuSignImportIssue {
  return { code, message, ...(tabId ? { tabId } : {}) };
}

export function reviewDocuSignTemplate(
  template: DocuSignTemplateImport,
  pages: readonly Page[],
  resolutions: Record<string, DocuSignTabResolution> = {},
): {
  fields: FieldPlacement[];
  tabs: DocuSignReviewedTab[];
  issues: DocuSignImportIssue[];
  ready: boolean;
} {
  const fields: FieldPlacement[] = [];
  const issues = [...template.issues];
  if (pages.length === 0)
    issues.push(issue("missing_pdf", "Choose the original template PDF."));
  if (
    pages.length &&
    template.document.pageCount !== undefined &&
    template.document.pageCount !== pages.length
  ) {
    issues.push(
      issue(
        "page_count_mismatch",
        "The PDF page count differs from the DocuSign export.",
      ),
    );
  }
  if (
    pages.some(
      (page) =>
        !Number.isFinite(page.widthPt) ||
        page.widthPt <= 0 ||
        !Number.isFinite(page.heightPt) ||
        page.heightPt <= 0 ||
        (page.rotation !== undefined && page.rotation % 360 !== 0),
    )
  ) {
    issues.push(
      issue(
        "unsupported_page_geometry",
        "The template PDF needs unrotated pages with valid dimensions.",
      ),
    );
  }

  const ids = new Set(template.tabs.map(({ id }) => id));
  for (const key of Object.keys(resolutions)) {
    if (!ids.has(key))
      issues.push(
        issue(
          "unknown_tab",
          "A review decision refers to a field outside this template.",
        ),
      );
  }

  const tabs = template.tabs.map((tab): DocuSignReviewedTab => {
    const reviewed: DocuSignReviewedTab = { ...tab, issues: [] };
    const resolution = Object.hasOwn(resolutions, tab.id)
      ? resolutions[tab.id]
      : undefined;
    if (resolution?.action === "exclude" && tab.canExclude) {
      const reason =
        typeof resolution.reason === "string" ? resolution.reason.trim() : "";
      if (reason && reason.length <= 500) reviewed.excludedReason = reason;
      else
        reviewed.issues.push(
          issue(
            "invalid_exclusion",
            "Explain the omission in 1 to 500 characters.",
            tab.id,
          ),
        );
    } else if (
      resolution?.action === "place" &&
      tab.canPlace &&
      tab.type &&
      (resolution.type === undefined || resolution.type === tab.type)
    ) {
      // Select the rectangle keys explicitly. The placement cannot change the signer or required status.
      const { page, x, y, width, height } = resolution;
      validatePlacement(reviewed, pages, { page, x, y, width, height });
    } else if (resolution !== undefined) {
      if (tab.issue) reviewed.issues.push(tab.issue);
      reviewed.issues.push(
        issue(
          "invalid_resolution",
          "This review decision would change a field this import must preserve.",
          tab.id,
        ),
      );
    } else if (tab.issue) {
      reviewed.issues.push(tab.issue);
    } else if (tab.position) {
      const dimensions = pages[tab.position.page - 1];
      if (!dimensions)
        reviewed.issues.push(
          issue(
            "missing_page",
            "The source field's PDF page is unavailable.",
            tab.id,
          ),
        );
      else
        validatePlacement(reviewed, pages, {
          page: tab.position.page,
          x: tab.position.x / dimensions.widthPt,
          y: tab.position.y / dimensions.heightPt,
          width: tab.position.width / dimensions.widthPt,
          height: tab.position.height / dimensions.heightPt,
        });
    }
    if (reviewed.field) fields.push(reviewed.field);
    issues.push(...reviewed.issues);
    return reviewed;
  });

  for (const role of template.roles) {
    if (
      !fields.some(
        (field) =>
          field.signerId === role.id &&
          field.type === "signature" &&
          field.required,
      )
    ) {
      issues.push(
        issue(
          "missing_signature",
          `Role ${role.name} needs a required signature on the PDF.`,
        ),
      );
    }
  }
  return { fields, tabs, issues, ready: issues.length === 0 };
}

function validatePlacement(
  tab: DocuSignReviewedTab,
  pages: readonly Page[],
  position: DocuSignPosition,
) {
  const field = fieldPlacementSchema.safeParse({
    ...position,
    signerId: tab.roleId,
    type: tab.type,
    label: tab.label,
    required: tab.required,
  });
  if (
    !field.success ||
    !pages[position.page - 1] ||
    position.x + position.width > 1 ||
    position.y + position.height > 1
  ) {
    tab.issues.push(
      issue(
        "outside_pdf",
        "Place this field fully inside a page of the template PDF.",
        tab.id,
      ),
    );
  } else {
    tab.field = field.data;
  }
}
