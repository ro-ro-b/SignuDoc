import { Check, LockKeyhole, PenLine } from "lucide-react";
import Image from "next/image";
import type { ReactNode } from "react";

import { NUMBER_ENTRY_MESSAGE } from "@/lib/field-choices";
import type {
  SigningCurrentField,
  SigningVisibleField,
} from "@/lib/schemas/signing";

type PageField = SigningCurrentField | SigningVisibleField;

export type SignatureEntry = {
  imageDataUrl?: string | null;
  inputMethod: "drawn" | "typed";
  value: string;
};

export type CurrentFieldControls = {
  field: SigningCurrentField;
  checkboxValue: boolean;
  isInvalid: boolean;
  localDateLabel: string;
  onCheckboxChange: (checked: boolean) => void;
  onSignatureClick: () => void;
  onTextChange: (value: string) => void;
  signatureEntry?: SignatureEntry;
  textValue: string;
};

export function getFieldFrame(field: PageField) {
  return {
    height: `${field.height * 100}%`,
    left: `${field.x * 100}%`,
    top: `${field.y * 100}%`,
    width: `${field.width * 100}%`,
  };
}

const defaultFieldLabels: Record<PageField["type"], string> = {
  signature: "Sign here",
  initials: "Initial here",
  date: "Date",
  text: "Enter text",
  checkbox: "Checkbox",
  number: "Enter a number",
  dropdown: "Choose one",
  radio: "Option",
};

export function getFieldLabel(field: Pick<PageField, "label" | "type">) {
  return field.label?.trim() ? field.label : defaultFieldLabels[field.type];
}

function fieldControlId(field: PageField) {
  return `signing-field-${field.id}`;
}

function FieldNumber({
  number,
  locked = false,
}: {
  number: number;
  locked?: boolean;
}) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-md px-1 text-xs font-bold tabular-nums ${locked ? "bg-(--surface-strong) text-(--secondary)" : "bg-(--accent) text-white"}`}
    >
      {number}
    </span>
  );
}

/** The document rectangle stays in PDF coordinates; its touch target can be larger. */
export function MobileFieldLocator({
  children,
  field,
  number,
}: {
  children?: ReactNode;
  field: PageField;
  number: number;
}) {
  const locked = "submittedAt" in field;
  const targetId = fieldControlId(field);
  return (
    <>
      {children}
      {!locked && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute z-1 rounded-sm border border-(--accent) bg-[rgb(var(--accent-rgb)/0.07)]"
          style={getFieldFrame(field)}
        />
      )}
      <button
        aria-controls={targetId}
        aria-label={`Go to field ${number} on page ${field.page}, ${getFieldLabel(field)}`}
        className="absolute z-3 flex min-h-11 min-w-11 -translate-1/2 items-start justify-start rounded-lg"
        data-signing-field="true"
        onClick={() => {
          const control = document.getElementById(targetId);
          control?.focus({ preventScroll: true });
          control?.closest("li")?.scrollIntoView({ block: "center" });
        }}
        style={{
          width: `${field.width * 100}%`,
          height: `${field.height * 100}%`,
          left: `clamp(1.375rem, ${(field.x + field.width / 2) * 100}%, calc(100% - 1.375rem))`,
          top: `clamp(1.375rem, ${(field.y + field.height / 2) * 100}%, calc(100% - 1.375rem))`,
        }}
        type="button"
      >
        <FieldNumber locked={locked} number={number} />
      </button>
    </>
  );
}

function CurrentFieldRow({
  controls,
  number,
}: {
  controls: CurrentFieldControls;
  number: number;
}) {
  const {
    field,
    checkboxValue,
    isInvalid,
    localDateLabel,
    onCheckboxChange,
    onSignatureClick,
    onTextChange,
    signatureEntry,
    textValue,
  } = controls;
  const id = fieldControlId(field);
  const label = getFieldLabel(field);
  const descriptionId = `${id}-status`;
  const signature = field.type === "signature" || field.type === "initials";
  const choice = field.type === "checkbox" || field.type === "radio";
  const answered =
    field.type !== "date" &&
    !isInvalid &&
    Boolean(checkboxValue || signatureEntry || textValue.trim());
  const action = `${signatureEntry ? "Edit" : "Add"} ${field.type}`;
  const description = (
    <span
      className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs leading-5 text-(--secondary)"
      id={descriptionId}
    >
      <span>{field.required ? "Required" : "Optional"}</span>
      {isInvalid ? (
        <span className="font-semibold text-(--danger)">
          {NUMBER_ENTRY_MESSAGE}
        </span>
      ) : field.type === "date" ? (
        <span>Added when you sign</span>
      ) : answered ? (
        <span className="inline-flex items-center gap-1 font-semibold text-(--success)">
          <Check aria-hidden="true" className="size-3.5" />
          {field.type === "radio" ? "Selected" : "Complete"}
        </span>
      ) : field.type === "radio" ? (
        <span>Choose one</span>
      ) : null}
    </span>
  );
  const name = (
    <span
      className="block text-[0.9375rem] font-semibold leading-snug text-(--fg) [overflow-wrap:anywhere]"
      id={`${id}-label`}
    >
      {label}
    </span>
  );
  return (
    <li className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 py-3.5">
      <FieldNumber number={number} />
      <div className="min-w-0">
        {choice ? (
          <label
            className="relative flex min-h-11 cursor-pointer items-center justify-between gap-3"
            htmlFor={id}
          >
            <span className="min-w-0">
              {name}
              {description}
            </span>
            <input
              aria-describedby={descriptionId}
              aria-labelledby={`${id}-label`}
              checked={checkboxValue}
              className="peer absolute inset-0 size-full cursor-pointer opacity-0"
              id={id}
              name={field.type === "radio" ? (field.groupId ?? id) : id}
              onChange={(event) => onCheckboxChange(event.target.checked)}
              required={field.required}
              type={field.type}
            />
            <span
              aria-hidden="true"
              className={`pointer-events-none grid size-5 shrink-0 place-items-center border-2 border-(--border-strong) peer-checked:border-(--accent) peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-(--accent) ${field.type === "radio" ? "rounded-full" : "rounded peer-checked:bg-(--accent)"}`}
            >
              {checkboxValue &&
                (field.type === "radio" ? (
                  <span className="size-2.5 rounded-full bg-(--accent)" />
                ) : (
                  <Check className="size-3.5 text-white" />
                ))}
            </span>
          </label>
        ) : (
          <>
            <label htmlFor={id}>{name}</label>
            {description}
          </>
        )}
        {field.type === "radio" && !field.required && checkboxValue && (
          <button
            className="min-h-11 text-sm font-semibold text-(--accent-ink) underline"
            onClick={() => onCheckboxChange(false)}
            type="button"
          >
            Clear selection
          </button>
        )}
        {signature && (
          <>
            {signatureEntry?.imageDataUrl ? (
              <Image
                alt="Your drawn mark"
                className="mt-2 h-10 w-auto max-w-full object-contain"
                height={48}
                src={signatureEntry.imageDataUrl}
                unoptimized
                width={160}
              />
            ) : signatureEntry ? (
              <p className="mt-2 text-sm leading-snug text-(--fg) [overflow-wrap:anywhere]">
                {signatureEntry.value}
              </p>
            ) : null}
            <button
              aria-describedby={descriptionId}
              aria-labelledby={`${id}-action ${id}-label`}
              className="mt-2.5 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg bg-(--accent-soft) px-3 text-sm font-semibold text-(--accent-ink) hover:bg-(--accent-soft-hover)"
              id={id}
              onClick={onSignatureClick}
              type="button"
            >
              <PenLine aria-hidden="true" className="size-4" />
              <span id={`${id}-action`}>{action}</span>
            </button>
          </>
        )}
        {field.type === "text" && (
          <textarea
            aria-describedby={descriptionId}
            autoComplete="off"
            className="field-input mt-2 block max-h-64 resize-y text-base leading-normal [field-sizing:content]"
            id={id}
            name={id}
            // The PDF field stores one line. Soft wrapping is only for reading and editing.
            onChange={(event) => onTextChange(event.target.value.replace(/\r?\n/g, " "))}
            required={field.required}
            rows={2}
            value={textValue}
            wrap="soft"
          />
        )}
        {field.type === "number" && (
          <input
            aria-describedby={descriptionId}
            aria-invalid={isInvalid || undefined}
            autoComplete="off"
            className="field-input mt-2 text-base"
            id={id}
            inputMode="decimal"
            name={id}
            onChange={(event) => onTextChange(event.target.value)}
            required={field.required}
            value={textValue}
          />
        )}
        {field.type === "dropdown" && (
          <select
            aria-describedby={descriptionId}
            className="field-input mt-2 text-base"
            id={id}
            name={id}
            onChange={(event) => onTextChange(event.target.value)}
            required={field.required}
            value={textValue}
          >
            <option value="">
              {field.required ? "Choose one" : "No answer"}
            </option>
            {field.options?.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        )}
        {field.type === "date" && (
          <output
            aria-describedby={descriptionId}
            aria-labelledby={`${id}-label`}
            className="mt-2 block text-sm font-medium"
            id={id}
            tabIndex={-1}
          >
            {localDateLabel}
          </output>
        )}
      </div>
    </li>
  );
}

function LockedFieldRow({
  field,
  number,
}: {
  field: SigningVisibleField;
  number: number;
}) {
  const value =
    field.type === "checkbox"
      ? field.checked
        ? "Checked"
        : "Unchecked"
      : field.type === "radio"
        ? field.checked
          ? "Selected"
          : "Unselected"
        : field.value?.trim() || "No answer";
  return (
    <li
      className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2.5 py-3.5"
      id={fieldControlId(field)}
      tabIndex={-1}
    >
      <FieldNumber locked number={number} />
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <p className="text-[0.9375rem] font-semibold leading-snug">
          {getFieldLabel(field)}
        </p>
        <p className="mt-1 text-xs leading-5 text-(--secondary)">
          <LockKeyhole
            aria-hidden="true"
            className="mr-1 inline size-3.5 align-text-bottom"
          />
          Locked · {field.signerName}
        </p>
        {field.imageDataUrl ? (
          <Image
            alt={`${field.signerName}’s drawn ${field.type}`}
            className="mt-2 h-10 w-auto max-w-full object-contain"
            height={48}
            src={field.imageDataUrl}
            unoptimized
            width={160}
          />
        ) : (
          <p className="mt-2 text-sm">{value}</p>
        )}
      </div>
    </li>
  );
}

export function MobilePageFields({
  current,
  locked,
  page,
}: {
  current: CurrentFieldControls[];
  locked: SigningVisibleField[];
  page: number;
}) {
  return (
    <section
      aria-labelledby="signing-page-fields"
      className="border-t border-(--border) px-4 pt-4"
    >
      <h2
        className="scroll-mt-20 text-base font-bold"
        id="signing-page-fields"
        tabIndex={-1}
      >
        Fields on page {page}
      </h2>
      <ol className="divide-y divide-(--border)">
        {current.map((controls, index) => (
          <CurrentFieldRow
            controls={controls}
            key={controls.field.id}
            number={index + 1}
          />
        ))}
        {locked.map((field, index) => (
          <LockedFieldRow
            field={field}
            key={field.id}
            number={current.length + index + 1}
          />
        ))}
      </ol>
    </section>
  );
}
