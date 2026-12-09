"use client";

import {
  ArrowDown,
  ArrowLeft,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Plus,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { PdfPageCanvas } from "@/components/envelopes/pdf-page-canvas";
import { Button } from "@/components/ui/button";
import { useIsWorkspaceOwner } from "@/components/workspace/workspace-ui";
import {
  agreementLimits,
  type AgreementInput,
  type AgreementTemplate,
} from "@/lib/agreement-library/catalog";

import styles from "./agreement-library-editor.module.css";

const layouts = [
  { value: "editorial", label: "Editorial" },
  { value: "ledger", label: "Ledger" },
  { value: "minimal", label: "Minimal" },
] as const;

const palettes = [
  { value: "indigo", label: "Indigo" },
  { value: "copper", label: "Copper" },
  { value: "forest", label: "Forest" },
] as const;

const documentFields = [
  { field: "title", label: "Document title", limit: agreementLimits.title },
  { field: "reference", label: "Reference", limit: agreementLimits.reference },
  { field: "from", label: "From", limit: agreementLimits.party },
  { field: "to", label: "To", limit: agreementLimits.party },
] as const;

type DocumentDetails = Omit<AgreementInput, "sections">;
type Section = AgreementInput["sections"][number] & { key: number };
type Operation = "preview" | "save";
type Preview = { filename: string; pageCount: number; url: string };

type AgreementResponse = {
  code?: string;
  envelopeId?: string;
  error?: string;
  filename?: string;
  pageCount?: number;
  pdfBase64?: string;
  redirectPath?: string;
};

export function AgreementLibraryEditor({
  template,
}: {
  template: AgreementTemplate;
}) {
  const owner = useIsWorkspaceOwner();

  return (
    <div className={styles.editor}>
      <Link className="btn-quiet" href="/workspace/agreements/library">
        <ArrowLeft aria-hidden="true" className="size-4" />
        Agreement library
      </Link>

      <header className={styles.heading}>
        <h1>{template.name}</h1>
        <p>{template.description}</p>
      </header>

      {owner ? (
        <AgreementComposer key={template.id} template={template} />
      ) : (
        <p className="panel px-5 py-4 text-sm text-(--secondary)">
          The workspace owner can edit templates and save agreement drafts.
        </p>
      )}
    </div>
  );
}

function AgreementComposer({ template }: { template: AgreementTemplate }) {
  const router = useRouter();
  const { sections: initialSections, ...initialDetails } = template.initial;
  const [details, setDetails] = useState<DocumentDetails>(initialDetails);
  const [sections, setSections] = useState<Section[]>(() =>
    initialSections.map((section, key) => ({ ...section, key })),
  );
  const nextKey = useRef(initialSections.length);
  const focusSection = useRef<number | null>(null);
  const addSectionButton = useRef<HTMLButtonElement>(null);
  const agreementForm = useRef<HTMLFormElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const saveRequest = useRef<FormData | null>(null);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [issue, setIssue] = useState<{
    action: Operation;
    message: string;
  } | null>(null);
  const [uncertainSave, setUncertainSave] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [showPdf, setShowPdf] = useState(false);
  const [page, setPage] = useState(1);
  const [pdfRenderFailed, setPdfRenderFailed] = useState(false);

  const previewUrl = preview?.url;
  const busy = operation !== null;
  const editingDisabled = busy || uncertainSave;
  const totalBodyLength = sections.reduce(
    (sum, section) => sum + section.body.length,
    0,
  );
  const pdfVisible = Boolean(preview && showPdf);

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(
    () => () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    },
    [previewUrl],
  );
  useEffect(() => {
    stage.current?.scrollTo({ top: 0 });
  }, [page, pdfVisible]);

  function documentChanged() {
    setPreview(null);
    setShowPdf(false);
    setIssue(null);
  }

  function changeDetails<Field extends keyof DocumentDetails>(
    field: Field,
    value: DocumentDetails[Field],
  ) {
    setDetails((current) => ({ ...current, [field]: value }));
    documentChanged();
  }

  function changeSection(
    key: number,
    field: "heading" | "body",
    value: string,
  ) {
    setSections((current) =>
      current.map((section) =>
        section.key === key ? { ...section, [field]: value } : section,
      ),
    );
    documentChanged();
  }

  function addSection() {
    const key = nextKey.current++;
    focusSection.current = key;
    setSections((current) => [...current, { key, heading: "", body: "" }]);
    documentChanged();
  }

  function removeSection(key: number) {
    setSections((current) => current.filter((section) => section.key !== key));
    requestAnimationFrame(() => addSectionButton.current?.focus());
    documentChanged();
  }

  async function submit(action: Operation, signer?: FormData) {
    if (pending.current) return;
    setIssue(null);
    const retryBody = action === "save" ? saveRequest.current : null;
    if (!retryBody && !agreementForm.current?.reportValidity()) return;
    if (!retryBody && totalBodyLength > agreementLimits.totalBody) {
      setIssue({
        action,
        message: `Shorten the terms to ${agreementLimits.totalBody.toLocaleString("en-AU")} characters or fewer.`,
      });
      return;
    }

    const controller = new AbortController();
    pending.current = controller;
    setOperation(action);
    let navigating = false;

    try {
      const body = retryBody ?? signer ?? new FormData();
      if (!retryBody) {
        const document: AgreementInput = {
          ...details,
          sections: sections.map(({ heading, body }) => ({ heading, body })),
        };
        body.set("action", action);
        body.set("document", JSON.stringify(document));
        if (action === "save") {
          body.set("requestId", crypto.randomUUID());
          saveRequest.current = body;
        }
      }

      const response = await fetch("/api/workspace/agreements/from-library", {
        method: "POST",
        body,
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(35_000),
        ]),
      });
      const result = (await response
        .json()
        .catch(() => null)) as AgreementResponse | null;

      if (!response.ok) {
        const knownSaveOutcome =
          (response.status === 400 && result?.code === "invalid_request") ||
          (response.status === 409 && result?.code === "mismatch") ||
          (response.status === 410 && result?.code === "not_found");
        if (action === "save" && !knownSaveOutcome) {
          setUncertainSave(true);
          setIssue({
            action,
            message: result?.error ?? "The save could not be confirmed.",
          });
        } else {
          if (action === "save") {
            saveRequest.current = null;
            setUncertainSave(false);
          }
          setIssue({
            action,
            message:
              result?.error ??
              "The request failed. Check the details and try again.",
          });
        }
        return;
      }

      if (action === "save") {
        const expectedPath = result?.envelopeId
          ? `/workspace/agreements/${encodeURIComponent(result.envelopeId)}`
          : null;
        if (!expectedPath || result?.redirectPath !== expectedPath) {
          setUncertainSave(true);
          return;
        }

        router.push(expectedPath);
        navigating = true;
        return;
      }

      if (
        !result?.pdfBase64 ||
        !result.filename ||
        typeof result.pageCount !== "number" ||
        !Number.isSafeInteger(result.pageCount) ||
        result.pageCount < 1
      ) {
        throw new Error("The preview response did not include a complete PDF.");
      }

      const bytes = Uint8Array.from(atob(result.pdfBase64), (byte) =>
        byte.charCodeAt(0),
      );
      if (controller.signal.aborted) return;

      setPreview({
        filename: result.filename,
        pageCount: result.pageCount,
        url: URL.createObjectURL(
          new Blob([bytes], { type: "application/pdf" }),
        ),
      });
      setPage(1);
      setPdfRenderFailed(false);
      setShowPdf(true);
    } catch {
      if (controller.signal.aborted) return;
      if (action === "save") {
        if (saveRequest.current) setUncertainSave(true);
        else
          setIssue({
            action,
            message: "The save could not be started. Try again.",
          });
      } else {
        setIssue({ action, message: "Could not generate the PDF. Try again." });
      }
    } finally {
      if (!navigating && !controller.signal.aborted) {
        pending.current = null;
        setOperation(null);
      }
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit("save", new FormData(event.currentTarget));
  }

  return (
    <>
      <nav aria-label="Editor shortcuts" className={styles.shortcuts}>
        <a href="#agreement-preview">
          Live preview <ArrowDown aria-hidden="true" size={15} />
        </a>
        <a href="#agreement-signer">
          Signer and save <ArrowDown aria-hidden="true" size={15} />
        </a>
      </nav>

      <div className={styles.canvas}>
        <div className={styles.controls}>
          <form
            ref={agreementForm}
            className={styles.controls}
            onSubmit={(event) => event.preventDefault()}
            onInvalid={(event) => {
              // Reveal invalid terms before the browser focuses the field.
              if (event.target instanceof HTMLElement) {
                event.target.closest("details")?.setAttribute("open", "");
              }
            }}
          >
            <fieldset className={styles.formPanel} disabled={editingDisabled}>
              <legend className="sr-only">Appearance</legend>
              <h2>Appearance</h2>
              <fieldset className={styles.options}>
                <legend>Layout</legend>
                <div className={styles.choices}>
                  {layouts.map(({ value, label }) => (
                    <label className={styles.choice} key={value}>
                      <input
                        checked={details.layout === value}
                        name="layout"
                        onChange={() => changeDetails("layout", value)}
                        type="radio"
                        value={value}
                      />
                      <span>
                        <span
                          className={styles.layoutIcon}
                          data-layout={value}
                          aria-hidden="true"
                        >
                          <i />
                          <i />
                          <i />
                        </span>
                        {label}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset className={styles.options}>
                <legend>Colour</legend>
                <div className={styles.choices}>
                  {palettes.map(({ value, label }) => (
                    <label className={styles.choice} key={value}>
                      <input
                        checked={details.palette === value}
                        name="palette"
                        onChange={() => changeDetails("palette", value)}
                        type="radio"
                        value={value}
                      />
                      <span>
                        <span
                          className={styles.swatch}
                          data-palette={value}
                          aria-hidden="true"
                        />
                        {label}
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </fieldset>

            <fieldset className={styles.formPanel} disabled={editingDisabled}>
              <legend className="sr-only">Agreement details</legend>
              <h2>Agreement details</h2>
              <div className={styles.detailsGrid}>
                {documentFields.map(({ field, label, limit }) => (
                  <label className={styles.field} key={field}>
                    {label}
                    <input
                      className="field-input"
                      maxLength={limit}
                      onChange={(event) =>
                        changeDetails(field, event.target.value)
                      }
                      required
                      value={details[field]}
                    />
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset className={styles.formPanel} disabled={editingDisabled}>
              <legend className="sr-only">Terms</legend>
              <div className={styles.panelHeading}>
                <h2>Terms</h2>
                <Button
                  disabled={sections.length >= agreementLimits.maxSections}
                  onClick={addSection}
                  ref={addSectionButton}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <Plus aria-hidden="true" /> Add section
                </Button>
              </div>
              <div className={styles.sections}>
                {sections.map((section, index) => (
                  <details
                    className={styles.section}
                    key={section.key}
                    open={index === 0}
                  >
                    <summary>
                      <span className={styles.sectionNumber}>{index + 1}.</span>
                      <span>{section.heading.trim() || "New section"}</span>
                      <ChevronDown aria-hidden="true" size={17} />
                    </summary>
                    <div className={styles.sectionFields}>
                      <label className={styles.field}>
                        Section heading
                        <input
                          className="field-input"
                          maxLength={agreementLimits.sectionHeading}
                          onChange={(event) =>
                            changeSection(
                              section.key,
                              "heading",
                              event.target.value,
                            )
                          }
                          ref={(input) => {
                            if (input && focusSection.current === section.key) {
                              input
                                .closest("details")
                                ?.setAttribute("open", "");
                              input.focus();
                              focusSection.current = null;
                            }
                          }}
                          required
                          value={section.heading}
                        />
                      </label>
                      <label className={styles.field}>
                        Section text
                        <textarea
                          className="field-input"
                          maxLength={agreementLimits.sectionBody}
                          onChange={(event) =>
                            changeSection(
                              section.key,
                              "body",
                              event.target.value,
                            )
                          }
                          required
                          rows={4}
                          value={section.body}
                        />
                      </label>
                      {sections.length > agreementLimits.minSections && (
                        <Button
                          className={styles.removeSection}
                          onClick={() => removeSection(section.key)}
                          size="sm"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2 aria-hidden="true" /> Remove section
                        </Button>
                      )}
                    </div>
                  </details>
                ))}
              </div>
              <p
                className={styles.count}
                data-over-limit={totalBodyLength > agreementLimits.totalBody}
              >
                {totalBodyLength.toLocaleString("en-AU")} of{" "}
                {agreementLimits.totalBody.toLocaleString("en-AU")} terms
                characters used
              </p>
            </fieldset>
          </form>

          <form
            aria-labelledby="agreement-signer"
            className={styles.signer}
            onSubmit={save}
          >
            <fieldset className={styles.formPanel} disabled={busy}>
              <legend className="sr-only">Signer and save</legend>
              <h2 id="agreement-signer">Signer and save</h2>
              <p className={styles.helper}>
                Add one guest to save a private draft. You can send the
                invitation from the agreement when it’s ready.
              </p>
              <div className={styles.detailsGrid}>
                <label className={styles.field}>
                  Guest name
                  <input
                    className="field-input"
                    name="guestName"
                    maxLength={120}
                    disabled={uncertainSave}
                    required
                  />
                </label>
                <label className={styles.field}>
                  Guest email
                  <input
                    className="field-input"
                    name="guestEmail"
                    maxLength={320}
                    type="email"
                    disabled={uncertainSave}
                    required
                  />
                </label>
              </div>
              {issue?.action === "save" && (
                <p className="notice notice-danger" role="alert">
                  {issue.message}
                </p>
              )}
              {uncertainSave && (
                <div className="notice notice-warning" role="alert">
                  <p>
                    Retry this save to open the same draft if it was already
                    saved.
                  </p>
                </div>
              )}
              {uncertainSave ? (
                <Button
                  className={styles.save}
                  type="button"
                  onClick={() => void submit("save")}
                >
                  {operation === "save" ? "Saving draft…" : "Retry save"}
                </Button>
              ) : (
                <Button className={styles.save} type="submit">
                  {operation === "save"
                    ? "Saving draft…"
                    : "Save private draft"}
                </Button>
              )}
            </fieldset>
          </form>
        </div>

        <section aria-labelledby="agreement-preview" className={styles.preview}>
          <div className={styles.previewHeader}>
            <h2 id="agreement-preview">
              {pdfVisible ? "PDF preview" : "Live preview"}
            </h2>
            {pdfVisible ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setShowPdf(false)}
              >
                Live preview
              </Button>
            ) : (
              <Button
                disabled={editingDisabled}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (preview) setShowPdf(true);
                  else void submit("preview");
                }}
              >
                <FileText aria-hidden="true" />
                {operation === "preview" ? "Generating PDF…" : "Preview PDF"}
              </Button>
            )}
          </div>

          {issue?.action === "preview" && (
            <p className="notice notice-danger" role="alert">
              {issue.message}
            </p>
          )}

          <div
            aria-label={pdfVisible ? "Exact document PDF" : "Live document"}
            className={styles.stage}
            ref={stage}
            role="region"
            tabIndex={0}
          >
            {pdfVisible && preview ? (
              <div className={styles.pdfPage} data-field-viewport>
                <PdfPageCanvas
                  documentUrl={preview.url}
                  onRenderStateChange={(state) =>
                    setPdfRenderFailed(state === "error")
                  }
                  pageNumber={page}
                />
                {pdfRenderFailed && (
                  <p className={styles.pdfError} role="alert">
                    This page couldn’t be displayed. You can still download the
                    PDF.
                  </p>
                )}
              </div>
            ) : (
              <LiveAgreement
                details={details}
                sections={sections}
                templateName={template.name}
              />
            )}
          </div>

          {pdfVisible && preview && (
            <div className={styles.previewFooter}>
              <div
                aria-label="PDF page navigation"
                className={styles.pagination}
                role="group"
              >
                <Button
                  aria-label="Previous page"
                  disabled={page <= 1}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                  onClick={() => setPage((current) => current - 1)}
                >
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <span aria-live="polite">
                  Page {page} of {preview.pageCount}
                </span>
                <Button
                  aria-label="Next page"
                  disabled={page >= preview.pageCount}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                  onClick={() => setPage((current) => current + 1)}
                >
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
              <Button asChild size="sm" variant="outline">
                <a download={preview.filename} href={preview.url}>
                  <Download aria-hidden="true" />
                  Download PDF
                </a>
              </Button>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function LiveAgreement({
  details,
  sections,
  templateName,
}: {
  details: DocumentDetails;
  sections: Section[];
  templateName: string;
}) {
  const fields = [
    { label: "From", value: details.from },
    { label: "To", value: details.to },
  ];
  const reference = { label: "Reference", value: details.reference };
  if (details.layout === "minimal") fields.unshift(reference);
  else fields.push(reference);
  return (
    <article
      className={styles.paper}
      data-layout={details.layout}
      data-palette={details.palette}
    >
      <div className={styles.paperHeading}>
        <p className={styles.templateName}>{templateName}</p>
        <h3>{details.title.trim() || "Untitled agreement"}</h3>
      </div>
      <dl className={styles.parties}>
        {fields.map(({ label, value }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value.trim() || "—"}</dd>
          </div>
        ))}
      </dl>
      <div className={styles.paperTerms}>
        {sections.map(({ key, heading, body }, index) => (
          <section className={styles.paperSection} key={key}>
            <h4>
              {details.layout === "ledger" && (
                <span>{String(index + 1).padStart(2, "0")}</span>
              )}
              {heading.trim() || "New section"}
            </h4>
            {body.trim() && <p>{body}</p>}
          </section>
        ))}
      </div>
      <div className={styles.signature}>
        <p>Signature</p>
        <div aria-hidden="true" />
      </div>
    </article>
  );
}
