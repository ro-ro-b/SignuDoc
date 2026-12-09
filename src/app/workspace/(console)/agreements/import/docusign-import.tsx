"use client";

import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  FileCode2,
  FileText,
  FlaskConical,
  LockKeyhole,
  MousePointer2,
  RotateCcw,
  UploadCloud,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";

import { PdfPageCanvas } from "@/components/envelopes/pdf-page-canvas";
import {
  ImportSigningTrial,
  type RehearsalProgress,
} from "@/components/workspace/import-signing-trial";
import {
  parseDocuSignTemplate,
  reviewDocuSignTemplate,
  type DocuSignReviewedTab,
  type DocuSignTabResolution,
} from "@/lib/docusign-import/model";
import { getImportPdfPages, MAX_IMPORT_BYTES } from "@/lib/docusign-import/pdf";
import { emailSchema, nameSchema } from "@/lib/schemas/common";

import styles from "./docusign-import.module.css";

const SAMPLE_NAME = "docusign-work-order.json";
const SAMPLE_URL = "/samples/" + SAMPLE_NAME;
const IMPORT_API = "/api/workspace/agreements/import";
const FIELD_COLOURS = ["blue", "violet", "amber", "green"] as const;
const EMPTY_REHEARSAL: RehearsalProgress = { answers: [], completed: [] };

type Template = ReturnType<typeof parseDocuSignTemplate>;
type Review = ReturnType<typeof reviewDocuSignTemplate>;
type PageSize = Parameters<typeof reviewDocuSignTemplate>[1][number];
type Decisions = Record<string, DocuSignTabResolution>;
type Placement = Extract<DocuSignTabResolution, { action: "place" }>;
type Guest = { name: string; email: string };
type Mode = "review" | "rehearse" | "draft";

function messageFor(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

async function openPdf(template: Template, separatePdf: File | null) {
  let file = separatePdf;
  if (template.document.base64) {
    const raw = atob(template.document.base64);
    const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
    file = new File([bytes], template.document.name || "document.pdf", {
      type: "application/pdf",
    });
  }
  if (!file) return null;

  const pages = await getImportPdfPages(
    new Uint8Array(await file.arrayBuffer()),
  );
  return { file, pages, url: URL.createObjectURL(file) };
}

function roleColour(template: Template, roleId: string) {
  const index = template.roles.findIndex((role) => role.id === roleId);
  return FIELD_COLOURS[Math.max(0, index) % FIELD_COLOURS.length];
}

function pointAsPercent(coordinate: number) {
  return Number((coordinate * 100).toFixed(2));
}

function ImportProgress({ loaded, mode }: { loaded: boolean; mode: Mode }) {
  const current = !loaded ? 0 : mode === "review" ? 1 : 2;
  return (
    <ol className={styles.progress} aria-label="Import progress">
      {["Choose files", "Review mapping", "Finish import"].map(
        (label, index) => (
          <li aria-current={current === index ? "step" : undefined} key={label}>
            <span>
              {current > index ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                index + 1
              )}
            </span>
            {label}
          </li>
        ),
      )}
    </ol>
  );
}

function FileChooser({
  accept,
  disabled,
  icon: Icon,
  label,
  name,
  onSelect,
}: {
  accept: string;
  disabled: boolean;
  icon: typeof FileCode2;
  label: string;
  name?: string;
  onSelect: (file: File) => void;
}) {
  return (
    <label className={styles.fileChooser} data-filled={Boolean(name)}>
      <span className={styles.fileIcon}>
        <Icon size={20} aria-hidden="true" />
      </span>
      <span className={styles.fileDescription}>
        <strong>{label}</strong>
        <small>{name || accept.split(",")[0].toUpperCase()}</small>
      </span>
      <span className={styles.fileButton}>
        {name ? "Replace file" : "Choose file"}
      </span>
      <input
        accept={accept}
        className="sr-only"
        disabled={disabled}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          if (file) onSelect(file);
          event.currentTarget.value = "";
        }}
        type="file"
      />
    </label>
  );
}

function DocumentPreview({
  documentName,
  onPage,
  onPoint,
  onSelect,
  page,
  pages,
  placement,
  selected,
  template,
  url,
  visibleTabs,
}: {
  documentName: string;
  onPage: (page: number) => void;
  onPoint: (event: MouseEvent<HTMLDivElement>) => void;
  onSelect: (tab: DocuSignReviewedTab) => void;
  page: number;
  pages: PageSize[];
  placement: Placement | null;
  selected: string | null;
  template: Template;
  url: string;
  visibleTabs: DocuSignReviewedTab[];
}) {
  const size = pages[page - 1];
  const isPlacing = placement?.page === page;

  if (!size) return null;

  return (
    <section
      className={styles.preview}
      aria-labelledby="import-document"
      id="pdf-placement"
    >
      <div className={styles.previewHeader}>
        <FileText size={19} aria-hidden="true" />
        <div>
          <h2 id="import-document">Document preview</h2>
          <p>{documentName}</p>
        </div>
        <span>Source PDF</span>
      </div>
      {isPlacing && (
        <p className={styles.placingHint}>
          <MousePointer2 size={15} aria-hidden="true" />
          Click where the field should go, or enter its position in Field
          mapping.
        </p>
      )}
      <div className={styles.previewStage}>
        <div
          className={styles.pdfPage}
          data-field-viewport
          data-placing={isPlacing}
          onClick={isPlacing ? onPoint : undefined}
          style={{ aspectRatio: size.widthPt / size.heightPt }}
        >
          <PdfPageCanvas documentUrl={url} pageNumber={page} />
          {visibleTabs.map((tab) => {
            const field = tab.field;
            if (
              !field ||
              field.page !== page ||
              (isPlacing && selected === tab.id)
            )
              return null;
            return (
              <button
                aria-label={tab.label + " on page " + page}
                className={styles.pdfField}
                data-colour={roleColour(template, tab.roleId)}
                data-selected={selected === tab.id}
                key={tab.id}
                onClick={(event) => {
                  event.stopPropagation();
                  onSelect(tab);
                }}
                style={{
                  left: field.x * 100 + "%",
                  top: field.y * 100 + "%",
                  width: field.width * 100 + "%",
                  height: field.height * 100 + "%",
                }}
                title={tab.label}
                type="button"
              >
                <span>{tab.label}</span>
              </button>
            );
          })}
          {isPlacing && (
            <span
              aria-hidden="true"
              className={styles.placementMarker}
              style={{
                left: placement.x * 100 + "%",
                top: placement.y * 100 + "%",
                width: placement.width * 100 + "%",
                height: placement.height * 100 + "%",
              }}
            />
          )}
        </div>
      </div>
      <div className={styles.previewFooter}>
        <button
          aria-label="Previous PDF page"
          disabled={page === 1}
          onClick={() => onPage(page - 1)}
          type="button"
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span>
          Page {page} of {pages.length}
        </span>
        <button
          aria-label="Next PDF page"
          disabled={page === pages.length}
          onClick={() => onPage(page + 1)}
          type="button"
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

function FieldDetails({
  decision,
  onExclude,
  onPlace,
  onReset,
  onSavePlacement,
  onUpdatePlacement,
  pages,
  placement,
  tab,
}: {
  decision?: DocuSignTabResolution;
  onExclude: (reason: string) => void;
  onPlace: () => void;
  onReset: () => void;
  onSavePlacement: () => void;
  onUpdatePlacement: (placement: Placement) => void;
  pages: PageSize[];
  placement: Placement | null;
  tab: DocuSignReviewedTab;
}) {
  const [excluding, setExcluding] = useState(false);
  const [reason, setReason] = useState("");

  return (
    <div className={styles.fieldDetails}>
      <p>
        Source field <strong>{tab.kind}</strong> ·{" "}
        {tab.required ? "Required" : "Optional"}
      </p>
      {tab.field && <p>Placed on page {tab.field.page}</p>}
      {tab.excludedReason && <p>Omitted because {tab.excludedReason}</p>}
      {tab.issues.map((issue, index) => (
        <p className={styles.issueText} key={issue.code + index}>
          {issue.message}
        </p>
      ))}

      {placement ? (
        <form
          className={styles.repairForm}
          onSubmit={(event) => {
            event.preventDefault();
            onSavePlacement();
          }}
        >
          <label>
            Page
            <select
              onChange={(event) =>
                onUpdatePlacement({
                  ...placement,
                  page: Number(event.currentTarget.value),
                })
              }
              value={placement.page}
            >
              {pages.map((_, index) => (
                <option key={index}>{index + 1}</option>
              ))}
            </select>
          </label>
          <div className={styles.coordinates}>
            {(
              [
                ["x", "Left"],
                ["y", "Top"],
                ["width", "Width"],
                ["height", "Height"],
              ] as const
            ).map(([key, label]) => (
              <label key={key}>
                {label} (%)
                <input
                  max={100}
                  min={key === "x" || key === "y" ? 0 : 0.1}
                  onChange={(event) =>
                    onUpdatePlacement({
                      ...placement,
                      [key]:
                        event.currentTarget.value === ""
                          ? 0
                          : Number(event.currentTarget.value) / 100,
                    })
                  }
                  required
                  step="any"
                  type="number"
                  value={pointAsPercent(placement[key])}
                />
              </label>
            ))}
          </div>
          <div className={styles.fieldActions}>
            <button className={styles.primary} type="submit">
              Apply placement
            </button>
            <button
              className={styles.secondary}
              onClick={onReset}
              type="button"
            >
              Cancel
            </button>
            <a className={styles.secondary} href="#pdf-placement">
              Jump to PDF
            </a>
          </div>
        </form>
      ) : (
        <div className={styles.fieldActions}>
          {tab.canPlace && !tab.excludedReason && (
            <button
              className={styles.secondary}
              onClick={onPlace}
              type="button"
            >
              {tab.field ? "Move field" : "Place on PDF"}
            </button>
          )}
          {tab.canExclude && !tab.excludedReason && (
            <button
              aria-expanded={excluding}
              className={styles.secondary}
              onClick={() => setExcluding(!excluding)}
              type="button"
            >
              Omit optional field
            </button>
          )}
          {decision && (
            <button
              className={styles.secondary}
              onClick={onReset}
              type="button"
            >
              <RotateCcw size={13} aria-hidden="true" /> Restore source
            </button>
          )}
        </div>
      )}

      {excluding && !placement && !tab.excludedReason && (
        <form
          className={styles.repairForm}
          onSubmit={(event) => {
            event.preventDefault();
            if (!reason.trim()) return;
            onExclude(reason.trim());
            setExcluding(false);
          }}
        >
          <label>
            Reason for omitting this field
            <input
              maxLength={160}
              onChange={(event) => setReason(event.currentTarget.value)}
              required
              value={reason}
            />
          </label>
          <button className={styles.secondary} type="submit">
            Confirm omission
          </button>
        </form>
      )}
    </div>
  );
}

function FieldReview({
  onPage,
  onPlacement,
  onSelect,
  onUpdate,
  onReset,
  decisions,
  page,
  pages,
  placement,
  review,
  selected,
  template,
}: {
  onPage: (page: number) => void;
  onPlacement: (placement: Placement | null) => void;
  onSelect: (id: string | null) => void;
  onUpdate: (tabId: string, decision: DocuSignTabResolution) => void;
  onReset: (tabId: string) => void;
  decisions: Decisions;
  page: number;
  pages: PageSize[];
  placement: Placement | null;
  review: Review;
  selected: string | null;
  template: Template;
}) {
  const blockers = review.issues.filter((issue) => !issue.tabId);

  return (
    <section className={styles.mapping} aria-labelledby="field-mapping">
      <div className={styles.mappingHeader}>
        <h2 id="field-mapping">Field mapping</h2>
        <p>Check each signer, field and signing step.</p>
      </div>
      <div
        className={styles.reviewNotice}
        data-ready={review.ready}
        role="status"
      >
        {review.ready ? (
          <Check size={17} aria-hidden="true" />
        ) : (
          <CircleAlert size={17} aria-hidden="true" />
        )}
        <span>
          {review.ready
            ? "Mapping ready"
            : `${review.issues.length} ${review.issues.length === 1 ? "item needs" : "items need"} review`}
        </span>
      </div>
      {blockers.length > 0 && (
        <ul className={styles.blockers}>
          {blockers.map((issue, index) => (
            <li key={issue.code + index}>{issue.message}</li>
          ))}
        </ul>
      )}
      <ol className={styles.roles} aria-label="Signing order">
        {template.roles.map((role) => (
          <li key={role.id}>
            <div className={styles.roleHeading}>
              <div
                className={styles.roleNumber}
                data-colour={roleColour(template, role.id)}
              >
                {role.routingOrder}
              </div>
              <div>
                <h3>{role.name}</h3>
                <p>
                  {template.routing === "parallel"
                    ? "Signs in parallel"
                    : `Signing step ${role.routingOrder}`}
                </p>
              </div>
            </div>
            <ul className={styles.fields}>
              {review.tabs
                .filter((tab) => tab.roleId === role.id)
                .map((tab) => {
                  const isSelected = selected === tab.id;
                  const status =
                    tab.issues.length > 0
                      ? "Needs review"
                      : tab.excludedReason
                        ? "Omitted"
                        : decisions[tab.id]?.action === "place"
                          ? "Placed by you"
                          : "Mapped";
                  return (
                    <li
                      className={styles.fieldRow}
                      data-active={isSelected}
                      key={tab.id}
                    >
                      <button
                        aria-expanded={isSelected}
                        className={styles.fieldToggle}
                        id={"import-field-" + tab.id}
                        onClick={() => {
                          onSelect(isSelected ? null : tab.id);
                          if (tab.field && !isSelected) onPage(tab.field.page);
                        }}
                        type="button"
                      >
                        <span>{tab.label}</span>
                        <small data-status={status}>{status}</small>
                      </button>
                      {isSelected && (
                        <FieldDetails
                          decision={decisions[tab.id]}
                          onExclude={(reason) =>
                            onUpdate(tab.id, { action: "exclude", reason })
                          }
                          onPlace={() =>
                            onPlacement({
                              action: "place",
                              page: tab.field?.page ?? page,
                              x: tab.field?.x ?? 0.12,
                              y: tab.field?.y ?? 0.78,
                              width: tab.field?.width ?? 0.24,
                              height: tab.field?.height ?? 0.038,
                            })
                          }
                          onReset={() =>
                            placement ? onPlacement(null) : onReset(tab.id)
                          }
                          onSavePlacement={() => {
                            if (placement) onUpdate(tab.id, placement);
                          }}
                          onUpdatePlacement={onPlacement}
                          pages={pages}
                          placement={placement}
                          tab={tab}
                        />
                      )}
                    </li>
                  );
                })}
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function DocuSignImport({
  previewOnly = false,
}: {
  previewOnly?: boolean;
}) {
  const router = useRouter();
  const [source, setSource] = useState<File | null>(null);
  const [separatePdf, setSeparatePdf] = useState<File | null>(null);
  const [template, setTemplate] = useState<Template | null>(null);
  const [pdf, setPdf] = useState<Awaited<ReturnType<typeof openPdf>>>(null);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const [decisions, setDecisions] = useState<Decisions>({});
  const [guests, setGuests] = useState<Record<string, Guest>>({});
  const [keepTemplate, setKeepTemplate] = useState(true);
  const [mode, setMode] = useState<Mode>("review");
  const [rehearsal, setRehearsal] = useState(EMPTY_REHEARSAL);
  const [busy, setBusy] = useState<"sample" | "read" | "draft" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const requestInProgress = useRef(false);
  const requestIds = useRef(new Map<string, string>());
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const draftHeading = useRef<HTMLHeadingElement>(null);

  const review =
    template && pdf
      ? reviewDocuSignTemplate(template, pdf.pages, decisions)
      : null;
  const url = pdf?.url;
  const loaded = Boolean(review && url);

  useEffect(() => {
    if (url) return () => URL.revokeObjectURL(url);
  }, [url]);

  useEffect(() => {
    if (loaded && mode === "review") reviewHeading.current?.focus();
    if (mode === "draft") draftHeading.current?.focus();
  }, [loaded, mode]);

  async function readSource(
    nextSource: File,
    kind: "read" | "sample",
    nextPdf: File | null = null,
  ) {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    requestIds.current.clear();
    setBusy(kind);
    setProblem(null);
    setSource(nextSource);
    setSeparatePdf(nextPdf);
    setTemplate(null);
    setPdf(null);
    setPage(1);
    setSelected(null);
    setPlacement(null);
    setDecisions({});
    setRehearsal(EMPTY_REHEARSAL);
    setGuests({});
    setKeepTemplate(true);
    setMode("review");
    try {
      if (!nextSource.size)
        throw new Error("Choose a DocuSign template JSON file.");
      if (nextSource.size + (nextPdf?.size ?? 0) > MAX_IMPORT_BYTES) {
        throw new Error(
          "Choose a template and PDF that together are 4 MB or smaller.",
        );
      }
      const parsed = parseDocuSignTemplate(await nextSource.text());
      setTemplate(parsed);
      setPdf(await openPdf(parsed, nextPdf));
    } catch (error) {
      setProblem(messageFor(error, "This template could not be imported."));
    } finally {
      setBusy(null);
      requestInProgress.current = false;
    }
  }

  async function sample() {
    if (requestInProgress.current) return;
    requestInProgress.current = true;
    setBusy("sample");
    setProblem(null);
    try {
      const response = await fetch(SAMPLE_URL);
      if (!response.ok)
        throw new Error(
          "The sample work order could not be loaded. Try again or upload your own JSON.",
        );
      const file = new File([await response.blob()], SAMPLE_NAME, {
        type: "application/json",
      });
      requestInProgress.current = false;
      await readSource(file, "sample");
    } catch (error) {
      setProblem(
        messageFor(error, "The sample work order could not be loaded."),
      );
      setBusy(null);
      requestInProgress.current = false;
    }
  }

  function updateGuest(roleId: string, key: keyof Guest, value: string) {
    setGuests((before) => ({
      ...before,
      [roleId]: {
        ...(before[roleId] ?? { name: "", email: "" }),
        [key]: value,
      },
    }));
  }

  async function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!template || !source || !review?.ready || requestInProgress.current)
      return;
    const form = new FormData();
    const emails = new Set<string>();
    for (const role of template.roles) {
      const name = nameSchema.safeParse(guests[role.id]?.name);
      const email = emailSchema.safeParse(guests[role.id]?.email);
      if (!name.success || !email.success) {
        setProblem("Enter a name and a valid email address for each signer.");
        return;
      }
      const normalized = email.data.toLowerCase();
      if (emails.has(normalized)) {
        setProblem("Enter a different email address for each signer.");
        return;
      }
      emails.add(normalized);
      form.append("guestName", name.data);
      form.append("guestEmail", email.data);
    }
    form.set("template", source);
    if (separatePdf && !template.document.base64) form.set("pdf", separatePdf);
    const serializedDecisions = JSON.stringify(
      Object.fromEntries(
        Object.entries(decisions).sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    form.set("decisions", serializedDecisions);
    form.set("action", "draft");
    form.set("keepTemplate", keepTemplate ? "yes" : "no");
    const requestKey = JSON.stringify([
      serializedDecisions,
      form.getAll("guestName"),
      form.getAll("guestEmail"),
      keepTemplate,
    ]);
    const requestId = requestIds.current.get(requestKey) ?? crypto.randomUUID();
    requestIds.current.set(requestKey, requestId);
    form.set("requestId", requestId);

    requestInProgress.current = true;
    setBusy("draft");
    setProblem(null);
    try {
      const response = await fetch(IMPORT_API, { body: form, method: "POST" });
      const result = (await response.json().catch(() => ({}))) as {
        redirectPath?: string;
        message?: string;
        error?: string;
      };
      if (
        !response.ok ||
        !result.redirectPath ||
        !/^\/workspace\/agreements\/[a-z0-9-]+$/i.test(result.redirectPath)
      ) {
        throw new Error(
          result.message ||
            result.error ||
            "The draft could not be saved. Try again.",
        );
      }
      router.push(result.redirectPath);
    } catch (error) {
      setProblem(messageFor(error, "The draft could not be saved."));
      setBusy(null);
      requestInProgress.current = false;
    }
  }

  function selectTab(id: string | null) {
    setSelected(id);
    setPlacement(null);
  }

  function updatePlacement(next: Placement | null) {
    setPlacement(next);
    if (next) setPage(next.page);
  }

  function pointToPlacement(event: MouseEvent<HTMLDivElement>) {
    if (!placement) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    setPlacement({
      ...placement,
      x: Number(Math.max(0, Math.min(x, 1 - placement.width)).toFixed(4)),
      y: Number(Math.max(0, Math.min(y, 1 - placement.height)).toFixed(4)),
    });
  }

  function backToReview() {
    setProblem(null);
    setMode("review");
  }

  return (
    <div className={styles.importer}>
      <nav className={styles.trail} aria-label="Breadcrumb">
        {previewOnly ? (
          <span aria-current="page">Signing preview</span>
        ) : (
          <>
            <Link href="/workspace/agreements">Prepare &amp; send</Link>
            <ChevronRight size={14} aria-hidden="true" />
            <span aria-current="page">DocuSign import</span>
          </>
        )}
      </nav>

      <header className={styles.intro}>
        <h1>Import a DocuSign template</h1>
        <p>
          {previewOnly
            ? "Bring your PDF and signing fields into SignuDoc. Check the mapping and test each signing step in this browser."
            : "Bring your PDF and signing fields into SignuDoc. Check the mapping before you test signing or save a private draft."}
        </p>
      </header>
      <ImportProgress loaded={loaded} mode={mode} />

      {!loaded && (
        <div className={styles.startGrid}>
          <section className={styles.source} aria-labelledby="choose-import">
            <div className={styles.sectionIcon}>
              <UploadCloud size={23} aria-hidden="true" />
            </div>
            <h2 id="choose-import">Choose your template files</h2>
            <p>
              Upload one DocuSign template export in JSON format. Add its
              original PDF if the export does not include it.
            </p>
            <div className={styles.choosers}>
              <FileChooser
                accept=".json,application/json"
                disabled={Boolean(busy)}
                icon={FileCode2}
                label="Template export"
                name={source?.name}
                onSelect={(file) => void readSource(file, "read")}
              />
              <FileChooser
                accept=".pdf,application/pdf"
                disabled={
                  Boolean(busy) ||
                  !template ||
                  Boolean(template.document.base64)
                }
                icon={FileText}
                label="Source PDF"
                name={
                  template?.document.base64
                    ? template.document.name
                    : separatePdf?.name
                }
                onSelect={(file) => {
                  if (source) void readSource(source, "read", file);
                }}
              />
            </div>
            <div className={styles.sourceHelp}>
              <LockKeyhole size={15} aria-hidden="true" />
              {previewOnly
                ? "Your files stay in this browser."
                : "Files stay in this browser until you save a workspace draft."}
            </div>
            {busy === "read" && (
              <p role="status" className={styles.sourceStatus}>
                Reading template and PDF…
              </p>
            )}
            {template &&
              !pdf &&
              !template.document.base64 &&
              !busy &&
              !problem && (
                <p role="status" className={styles.sourceStatus}>
                  Choose the original PDF to review this template.
                </p>
              )}
            {problem && (
              <p role="alert" className={styles.alert}>
                {problem}
              </p>
            )}
          </section>
          <aside className={styles.sample} aria-labelledby="import-sample">
            <div aria-hidden="true" className={styles.sampleArt}>
              <div />
              <div>
                <FileCode2 size={22} />
              </div>
              <div>
                <FileText size={22} />
                <i />
                <i />
                <span />
              </div>
            </div>
            <div className={styles.sampleText}>
              <h2 id="import-sample">Start with a sample</h2>
              <p>
                A fictional work order with two signers and a field you can
                place yourself.
              </p>
              <button
                className={styles.sampleButton}
                disabled={Boolean(busy)}
                onClick={() => void sample()}
                type="button"
              >
                {busy === "sample"
                  ? "Opening sample…"
                  : "Try a sample work order"}
                <ArrowRight size={16} aria-hidden="true" />
              </button>
              <a
                className={styles.download}
                download={SAMPLE_NAME}
                href={SAMPLE_URL}
              >
                <ArrowDownToLine size={15} aria-hidden="true" /> Download sample
                JSON
              </a>
            </div>
          </aside>
        </div>
      )}

      {loaded && template && pdf && url && review && mode === "review" && (
        <>
          <div className={styles.reviewHeading}>
            <div>
              <h2 ref={reviewHeading} tabIndex={-1}>
                {template.name}
              </h2>
              <p>
                {template.roles.length}{" "}
                {template.roles.length === 1 ? "signer" : "signers"} ·{" "}
                {review.tabs.length}{" "}
                {review.tabs.length === 1 ? "field" : "fields"}
              </p>
            </div>
            <button
              className={styles.secondary}
              onClick={() => {
                setSource(null);
                setTemplate(null);
                setPdf(null);
                setSeparatePdf(null);
                setRehearsal(EMPTY_REHEARSAL);
                setProblem(null);
              }}
              type="button"
            >
              Choose different files
            </button>
          </div>
          {template.notices.length > 0 && (
            <details className={styles.importNotices}>
              <summary>Settings to review in SignuDoc</summary>
              <ul>
                {template.notices.map((notice) => (
                  <li key={notice}>{notice}</li>
                ))}
              </ul>
            </details>
          )}
          <div className={styles.reviewGrid}>
            <DocumentPreview
              documentName={pdf.file.name}
              onPage={(nextPage) => {
                if (placement)
                  updatePlacement({ ...placement, page: nextPage });
                else setPage(nextPage);
              }}
              onPoint={pointToPlacement}
              onSelect={(tab) => {
                selectTab(tab.id);
                requestAnimationFrame(() => {
                  const field = document.getElementById(
                    "import-field-" + tab.id,
                  );
                  field?.focus({ preventScroll: true });
                  field?.scrollIntoView({ block: "nearest" });
                });
              }}
              page={page}
              pages={pdf.pages}
              placement={placement}
              selected={selected}
              template={template}
              url={url}
              visibleTabs={review.tabs}
            />
            <FieldReview
              decisions={decisions}
              onPage={setPage}
              onPlacement={updatePlacement}
              onReset={(tabId) => {
                setRehearsal(EMPTY_REHEARSAL);
                setDecisions((current) => {
                  const next = { ...current };
                  delete next[tabId];
                  return next;
                });
              }}
              onSelect={selectTab}
              onUpdate={(tabId, decision) => {
                setRehearsal(EMPTY_REHEARSAL);
                setDecisions((current) => ({ ...current, [tabId]: decision }));
                setPlacement(null);
              }}
              page={page}
              pages={pdf.pages}
              placement={placement}
              review={review}
              selected={selected}
              template={template}
            />
          </div>
          <div className={styles.finish}>
            <p>
              {review.ready && !placement
                ? previewOnly
                  ? "Ready to test the signing flow."
                  : "You can test the signing flow or save the corrected template as a private agreement draft."
                : "Resolve the items in Field mapping before continuing."}
            </p>
            <div>
              <button
                className={styles.secondary}
                disabled={!review.ready || Boolean(placement)}
                onClick={() => setMode("rehearse")}
                type="button"
              >
                <FlaskConical size={16} aria-hidden="true" />
                {rehearsal.completed.length === template.roles.length
                  ? "View rehearsal results"
                  : rehearsal.completed.length
                    ? "Continue rehearsal"
                    : "Try signing"}
              </button>
              {!previewOnly && (
                <button
                  className={styles.primary}
                  disabled={!review.ready || Boolean(placement)}
                  onClick={() => setMode("draft")}
                  type="button"
                >
                  Continue to private draft{" "}
                  <ArrowRight size={16} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {template && pdf && review?.ready && mode === "rehearse" && (
        <ImportSigningTrial
          fields={review.fields}
          onBack={backToReview}
          onProgress={setRehearsal}
          pages={pdf.pages}
          progress={rehearsal}
          pdf={pdf.file}
          url={pdf.url}
          roles={template.roles}
          title={template.name}
        />
      )}

      {!previewOnly && template && review?.ready && mode === "draft" && (
        <section className={styles.draft} aria-labelledby="draft-heading">
          <button
            className={styles.back}
            disabled={Boolean(busy)}
            onClick={backToReview}
            type="button"
          >
            <ArrowLeft size={16} aria-hidden="true" /> Back to mapping
          </button>
          <h2 id="draft-heading" ref={draftHeading} tabIndex={-1}>
            Who will sign?
          </h2>
          <p>
            Assign a person to each role. Saving creates a draft in this
            workspace. Invitations are sent only when you send the agreement
            separately.
          </p>
          <form className={styles.draftForm} onSubmit={saveDraft}>
            {template.roles.map((role) => (
              <fieldset
                className={styles.guest}
                disabled={Boolean(busy)}
                key={role.id}
              >
                <legend>
                  {role.routingOrder}. {role.name}
                </legend>
                <div className={styles.guestInputs}>
                  <label>
                    Full name
                    <input
                      maxLength={120}
                      onChange={(event) =>
                        updateGuest(role.id, "name", event.currentTarget.value)
                      }
                      required
                      value={guests[role.id]?.name ?? ""}
                    />
                  </label>
                  <label>
                    Email address
                    <input
                      maxLength={254}
                      onChange={(event) =>
                        updateGuest(role.id, "email", event.currentTarget.value)
                      }
                      required
                      type="email"
                      value={guests[role.id]?.email ?? ""}
                    />
                  </label>
                </div>
              </fieldset>
            ))}
            {problem && (
              <p role="alert" className={styles.alert}>
                {problem}
              </p>
            )}
            <label className={styles.keepTemplate}>
              <input
                checked={keepTemplate}
                disabled={Boolean(busy)}
                onChange={(event) =>
                  setKeepTemplate(event.currentTarget.checked)
                }
                type="checkbox"
              />
              Also save as a reusable workspace template
            </label>
            <button
              className={styles.primary}
              disabled={Boolean(busy)}
              type="submit"
            >
              <LockKeyhole size={16} aria-hidden="true" />
              {busy === "draft" ? "Saving draft…" : "Save private draft"}
            </button>
          </form>
        </section>
      )}
    </div>
  );
}
