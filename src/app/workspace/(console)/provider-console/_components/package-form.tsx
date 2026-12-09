"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";
import { Minus, Plus } from "lucide-react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";
import {
  PACKAGE_KIND_LABELS,
  PACKAGE_KINDS,
  SIGNING_PERIOD_DAYS,
  type PackageApproval,
  type PackageKind,
  type ReminderPolicy,
} from "@/lib/managed-provider/protocol";

export type PackageFormValues = {
  accent: string | null;
  approval: PackageApproval;
  brandLabel: string;
  description: string | null;
  kind: PackageKind;
  name: string;
  reminder: ReminderPolicy;
  signingRoles: { label: string }[];
  titlePrefix: string;
};

const QUOTE_VARIATION_DEFAULTS: PackageFormValues = {
  accent: null,
  approval: "none",
  brandLabel: "",
  description: null,
  kind: "quote_variation",
  name: "Quote variation",
  reminder: {
    expireAfterDays: 10,
    followUpAfterDays: 3,
    signingPeriodDays: 14,
  },
  signingRoles: [{ label: "Customer" }],
  titlePrefix: "Quote variation",
};

/**
 * A service package's whole configuration. Each part is used: the roles and
 * approval decide which of a client's templates it can map to, the title
 * prefix and brand are what the client's owner sees on the prepared draft,
 * and the reminder policy sets when the console flags a follow-up and when
 * an unstarted draft expires.
 */
export function PackageForm({
  initial,
  packageId,
  providerName,
}: {
  initial?: PackageFormValues;
  packageId?: string;
  providerName: string;
}) {
  const router = useRouter();
  const ids = {
    accent: useId(),
    brand: useId(),
    description: useId(),
    expire: useId(),
    followUp: useId(),
    kind: useId(),
    name: useId(),
    period: useId(),
    prefix: useId(),
  };
  const [values, setValues] = useState<PackageFormValues>(
    initial ?? {
      ...QUOTE_VARIATION_DEFAULTS,
      brandLabel: `Prepared by ${providerName}`.slice(0, 60),
    },
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    tone: "danger" | "success";
  } | null>(null);

  function set<K extends keyof PackageFormValues>(
    key: K,
    value: PackageFormValues[K],
  ) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  function setReminder<K extends keyof ReminderPolicy>(
    key: K,
    value: ReminderPolicy[K],
  ) {
    setValues((current) => ({
      ...current,
      reminder: { ...current.reminder, [key]: value },
    }));
  }

  function setRole(index: number, label: string) {
    setValues((current) => ({
      ...current,
      signingRoles: current.signingRoles.map((role, at) =>
        at === index ? { label } : role,
      ),
    }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;

    setBusy(true);
    setMessage(null);

    const answer = await postWorkspace<{ package?: { id: string } }>(
      packageId
        ? `/api/workspace/provider-console/packages/${packageId}`
        : "/api/workspace/provider-console/packages",
      {
        ...values,
        accent: values.accent || null,
        action: packageId ? "update" : "create",
        description: values.description?.trim() ? values.description : null,
      },
    );

    setBusy(false);

    if (!answer.ok) {
      setMessage({
        text: answer.data?.error ?? "The package was not saved.",
        tone: "danger",
      });
      return;
    }

    if (!packageId && answer.data?.package?.id) {
      router.push(
        `/workspace/provider-console/packages/${answer.data.package.id}`,
      );
      return;
    }

    setMessage({ text: "Saved.", tone: "success" });
    router.refresh();
  }

  const label = "block text-[0.8125rem] font-semibold text-(--secondary)";

  return (
    <form className="space-y-5" onSubmit={submit}>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.name}>
            Package name
          </label>
          <input
            className="field-input"
            id={ids.name}
            maxLength={80}
            minLength={2}
            required
            onChange={(event) => set("name", event.target.value)}
            value={values.name}
          />
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.kind}>
            Kind
          </label>
          <select
            className="field-input"
            id={ids.kind}
            onChange={(event) => set("kind", event.target.value as PackageKind)}
            value={values.kind}
          >
            {PACKAGE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {PACKAGE_KIND_LABELS[kind]}
              </option>
            ))}
          </select>
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.brand}>
            Brand line on the client&apos;s prepared draft
          </label>
          <input
            className="field-input"
            id={ids.brand}
            maxLength={60}
            minLength={2}
            required
            onChange={(event) => set("brandLabel", event.target.value)}
            value={values.brandLabel}
          />
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.accent}>
            Brand colour (optional)
          </label>
          <div className="flex items-center gap-2">
            <input
              className="h-11 w-14 cursor-pointer rounded-lg border border-(--border) bg-(--paper)"
              id={ids.accent}
              onChange={(event) => set("accent", event.target.value)}
              type="color"
              value={values.accent ?? "#5b4fd6"}
            />
            {values.accent && (
              <button
                className="btn-quiet"
                onClick={() => set("accent", null)}
                type="button"
              >
                No colour
              </button>
            )}
          </div>
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.prefix}>
            Draft title starts with
          </label>
          <input
            className="field-input"
            id={ids.prefix}
            maxLength={60}
            minLength={2}
            required
            onChange={(event) => set("titlePrefix", event.target.value)}
            value={values.titlePrefix}
          />
          <p className="text-xs text-(--tertiary)">
            A reference such as QT-1042 is added per draft: “
            {values.titlePrefix || "Title"} · QT-1042”.
          </p>
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.description}>
            Description (optional)
          </label>
          <input
            className="field-input"
            id={ids.description}
            maxLength={280}
            onChange={(event) => set("description", event.target.value)}
            value={values.description ?? ""}
          />
        </div>
      </div>

      <fieldset className="space-y-2">
        <legend className={label}>Signing roles, in signing order</legend>
        <p className="text-xs text-(--tertiary)">
          A client&apos;s template must have exactly this many roles for this
          package to map to it.
        </p>
        <ol className="space-y-2">
          {values.signingRoles.map((role, index) => (
            <li className="flex items-center gap-2" key={index}>
              <span className="w-6 text-right text-sm font-bold text-(--tertiary)">
                {index + 1}.
              </span>
              <input
                aria-label={`Signing role ${String(index + 1)}`}
                className="field-input"
                maxLength={40}
                onChange={(event) => setRole(index, event.target.value)}
                required
                value={role.label}
              />
            </li>
          ))}
        </ol>
        <div className="flex gap-2">
          <button
            className="btn-quiet"
            disabled={values.signingRoles.length >= 10}
            type="button"
            onClick={() =>
              set("signingRoles", [...values.signingRoles, { label: "" }])
            }
          >
            <Plus aria-hidden="true" className="size-4" /> Add a role
          </button>
          <button
            className="btn-quiet"
            disabled={values.signingRoles.length <= 1}
            type="button"
            onClick={() =>
              set("signingRoles", values.signingRoles.slice(0, -1))
            }
          >
            <Minus aria-hidden="true" className="size-4" /> Remove the last
          </button>
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className={label}>Approval before sending</legend>
        <div className="flex flex-col gap-2">
          <label className="flex items-start gap-2 text-sm">
            <input
              checked={values.approval === "none"}
              className="mt-1 size-4"
              name="approval"
              onChange={() => set("approval", "none")}
              type="radio"
            />
            Any of the client&apos;s templates with the right roles
          </label>
          <label className="flex items-start gap-2 text-sm">
            <input
              checked={values.approval === "required"}
              className="mt-1 size-4"
              name="approval"
              onChange={() => set("approval", "required")}
              type="radio"
            />
            Only templates that require the client&apos;s approval before
            sending (their own approver or route)
          </label>
        </div>
      </fieldset>

      <fieldset className="grid gap-4 md:grid-cols-3">
        <legend className={`${label} mb-2 md:col-span-3`}>
          Reminder policy
        </legend>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.followUp}>
            Flag a follow-up after (days)
          </label>
          <input
            className="field-input"
            id={ids.followUp}
            max={14}
            min={1}
            required
            type="number"
            onChange={(event) =>
              setReminder("followUpAfterDays", Number(event.target.value))
            }
            value={values.reminder.followUpAfterDays}
          />
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.expire}>
            Unstarted drafts expire after (days)
          </label>
          <input
            className="field-input"
            id={ids.expire}
            max={30}
            min={2}
            required
            type="number"
            onChange={(event) =>
              setReminder("expireAfterDays", Number(event.target.value))
            }
            value={values.reminder.expireAfterDays}
          />
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={ids.period}>
            Suggested signing period
          </label>
          <select
            className="field-input"
            id={ids.period}
            onChange={(event) =>
              setReminder(
                "signingPeriodDays",
                Number(
                  event.target.value,
                ) as ReminderPolicy["signingPeriodDays"],
              )
            }
            value={values.reminder.signingPeriodDays}
          >
            {SIGNING_PERIOD_DAYS.map((days) => (
              <option key={days} value={days}>
                {days === 1 ? "1 day" : `${String(days)} days`}
              </option>
            ))}
          </select>
        </div>
        <p className="text-xs leading-5 text-(--tertiary) md:col-span-3">
          The console flags each prepared draft for follow-up and stops it being
          started once it expires. The signing period is shown to the
          client&apos;s owner as a suggestion: they choose it themselves when
          they send. SignuDoc sends no reminder email for prepared drafts.
        </p>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} type="submit">
          {busy ? "Saving…" : packageId ? "Save changes" : "Create package"}
        </Button>
        {message && (
          <p
            className={
              message.tone === "danger"
                ? "text-sm text-(--danger)"
                : "text-sm text-(--success)"
            }
            role={message.tone === "danger" ? "alert" : "status"}
          >
            {message.text}
          </p>
        )}
      </div>
    </form>
  );
}
