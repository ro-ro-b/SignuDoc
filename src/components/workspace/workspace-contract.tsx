"use client";

import { WorkspaceFileUses } from "@/components/document-use/file-uses";

import { ItemProgress } from "@/components/workspace/progress/item-progress";
import type { ProgressView } from "@/lib/workspace-progress/display";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";

import { ContractSuccessor } from "./contract-successor";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Download,
  ExternalLink,
  FileSignature,
  Plus,
  ShieldCheck,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DUE_LABELS,
  KIND_LABELS,
  relativeDue,
} from "@/components/workspace/workspace-contracts";
import {
  CopyValue,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  postWorkspace,
  RefreshButton,
  useIsWorkspaceOwner,
  useMainnetSigning,
  useWorkspacePublicOrigin,
} from "@/components/workspace/workspace-ui";
import {
  dayNumberOf,
  dueStateOf,
  formatDueOn,
  localCalendarDate,
} from "@/lib/dual-contracts/due";
import type { ItemProof, ItemSettlement } from "@/lib/dual-contracts/items";
import type {
  ContractItemView,
  ContractProof,
  ContractView,
} from "@/lib/dual-contracts/register";
import { cn } from "@/lib/cn";

// One signed agreement of the register: its details, its proof (proved on
// opening and on request: the published record, the sealed PDF and Dual's
// public routes, with every check shown), and its obligations and renewals.
// The owner opens, reschedules and closes them; each change is recorded once
// on Dual with their own account and read back exactly before it shows as
// done. Teammates see everything and change nothing.

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const objectLink = (id: string) => `/public/objects/${encodeURIComponent(id)}`;
const templateLink = (id: string) => `/public/templates/${encodeURIComponent(id)}`;
const actionLink = (id: string) =>
  `/public/action-logs?id=${encodeURIComponent(id)}&limit=1`;

const PROOF_COPY: Record<
  ContractProof["agreement"]["outcome"],
  { label: string; text: string; tone: Tone }
> = {
  behind: {
    label: "Dual catching up",
    text: "Dual is still settling the agreement’s last action. Check again in a minute or two.",
    tone: "warning",
  },
  fail: {
    label: "Proof failed",
    text: "Something differs: the published record, the sealed PDF or what Dual shows is not this agreement as completed. Its obligations and renewals cannot be changed until it proves again.",
    tone: "danger",
  },
  pass: {
    label: "Verified on Dual",
    text: "The sealed PDF matched the published record, and the agreement’s object, template, actions and history on Dual all matched at the last check.",
    tone: "success",
  },
  unavailable: {
    label: "Dual unavailable",
    text: "The check could not read the sealed PDF or reach Dual. Try again in a moment.",
    tone: "warning",
  },
};

const ITEM_PROOF: Record<ItemProof["state"], { label: string; tone: Tone }> = {
  behind: { label: "Dual catching up", tone: "warning" },
  mismatch: { label: "Dual differs", tone: "danger" },
  unavailable: { label: "Dual unavailable", tone: "warning" },
  verified: { label: "Verified on Dual", tone: "success" },
};

const CHECK_TONE: Record<string, Tone> = {
  fail: "danger",
  not_run: "neutral",
  pass: "success",
  unavailable: "warning",
};

type LoadState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { data: ContractView; refreshing: boolean; status: "ready"; today: string };

type ProofState =
  | { status: "checking" }
  | { message: string; status: "error" }
  | { data: ContractProof; status: "ready" };

type Notice = { text: string; tone: Tone } | null;

type Confirmation = {
  body: Record<string, unknown>;
  confirmLabel: string;
  description: string;
  destructive?: boolean;
  done: string;
  onDone?: () => void;
  title: string;
};

const newRequestId = () => crypto.randomUUID();

function settlementNotice(settlement: ItemSettlement | undefined, done: string): Notice {
  switch (settlement?.state) {
    case "confirmed":
      return { text: done, tone: "success" };
    case "pending":
      return {
        text: `Sent to Dual, and still being confirmed. ${settlement.reason}`,
        tone: "warning",
      };
    case "not_applied":
      return {
        text: `${settlement.reason}${settlement.removed ? " Nothing was kept; you can open it again." : " The item stays as it was."}`,
        tone: "danger",
      };
    default:
      return { text: "Nothing was waiting to be confirmed.", tone: "neutral" };
  }
}

function Chip({ label, tone }: { label: string; tone: Tone }) {
  return <span className={cn("pill shrink-0", `pill-${tone}`)}>{dualLabel(label)}</span>;
}

function DualLink({ href, label }: { href: string; label: string }) {
  const origin = useWorkspacePublicOrigin();
  return (
    <a className="btn-quiet" href={origin + href} rel="noreferrer" target="_blank">
      <ExternalLink aria-hidden="true" className="size-4" />
      {dualLabel(label)}
    </a>
  );
}

function ProofPanel({
  onProve,
  proof,
  view,
}: {
  onProve: () => void;
  proof: ProofState;
  view: ContractView;
}) {
  const shown = proof.status === "ready" ? proof.data.agreement : view.proof;
  const copy = shown ? PROOF_COPY[shown.outcome] : null;
  const { agreement } = view;

  return (
    <section aria-labelledby="contract-proof" className="panel space-y-4 p-6 sm:p-8">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5" role="status">
          <h2
            className="flex flex-wrap items-center gap-2 text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
            id="contract-proof"
          >
            <ShieldCheck aria-hidden="true" className="size-5 text-(--secondary)" />
            Proof
            {proof.status === "checking" ? (
              <Chip label="Checking proof…" tone="neutral" />
            ) : copy ? (
              <Chip label={copy.label} tone={copy.tone} />
            ) : null}
          </h2>
          <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
            {dualLabel(proof.status === "error"
              ? proof.message
              : proof.status === "checking"
                ? "Reading the published record, the sealed PDF and Dual now."
                : (copy?.text ?? "The agreement is recorded on Dual. Check its sealed PDF against that record."))}
          </p>
          {shown ? (
            <p className="text-xs text-(--tertiary)">
              Last checked {formatDateTime(shown.checkedAt)}
            </p>
          ) : null}
        </div>
        <RefreshButton
          busy={proof.status === "checking"}
          label={shown ? "Check again" : "Check proof"}
          onRefresh={onProve}
        />
      </div>

      {shown && shown.checks.length > 0 ? (
        <ul className="divide-y divide-(--border) rounded-2xl border border-(--border)">
          {shown.checks.map((check) => (
            <li className="space-y-1 px-4 py-3" key={check.id}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-(--fg)">{check.title}</p>
                <Chip
                  label={
                    check.status === "not_run"
                      ? "Not checked"
                      : check.status === "unavailable"
                        ? "Unavailable"
                        : check.status === "pass"
                          ? "Holds"
                          : "Differs"
                  }
                  tone={CHECK_TONE[check.status] ?? "neutral"}
                />
              </div>
              {check.detail ? (
                <p className="break-words text-xs leading-5 text-(--secondary)">
                  {dualLabel(check.detail)}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <a className="btn-quiet" href={agreement.verifyPath}>
          <ShieldCheck aria-hidden="true" className="size-4" />
          Public verification
        </a>
        {agreement.objectId ? (
          <DualLink href={objectLink(agreement.objectId)} label="Dual object" />
        ) : null}
        {agreement.templateId ? (
          <DualLink href={templateLink(agreement.templateId)} label="Dual template" />
        ) : null}
        {agreement.completionActionId ? (
          <DualLink
            href={actionLink(agreement.completionActionId)}
            label="Completion action"
          />
        ) : null}
      </div>
    </section>
  );
}

function DetailsPanel({ view }: { view: ContractView }) {
  const { agreement } = view;
  const rows: Array<[string, ReactNode]> = [
    ["Reference", <CopyValue full key="ref" label="reference" value={agreement.businessRef} />],
    ["Signed", formatDateTime(agreement.completedAt)],
    ["Document", `${agreement.filename} · ${String(agreement.pageCount)} page${agreement.pageCount === 1 ? "" : "s"}`],
    [
      "Signers",
      agreement.signers
        .map(
          (signer) =>
            `${signer.name}${signer.signedAt ? ` (${formatDateTime(signer.signedAt)})` : ""}`,
        )
        .join(", ") || "None",
    ],
    ["Organization", <CopyValue key="org" label="organization" value={agreement.organizationId} />],
    ["Owner account", <CopyValue key="owner" label="owner account" value={agreement.owner} />],
  ];

  if (agreement.finalSha256) {
    rows.push([
      "Sealed PDF SHA-256",
      <CopyValue key="sha" label="SHA-256" value={agreement.finalSha256} />,
    ]);
  }

  return (
    <section aria-labelledby="contract-details" className="panel space-y-4 p-6 sm:p-8">
      <h2
        className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
        id="contract-details"
      >
        Details
      </h2>
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-[minmax(9rem,auto)_1fr]">
        {rows.map(([label, value]) => (
          <div className="contents" key={label}>
            <dt className="text-[0.8125rem] font-semibold text-(--secondary)">{dualLabel(label)}</dt>
            <dd className="min-w-0 break-words text-sm text-(--fg)">{value}</dd>
          </div>
        ))}
      </dl>
      {agreement.finalSha256 && <WorkspaceFileUses sha256={agreement.finalSha256} />}
    </section>
  );
}

function titleProblem(title: string): string | null {
  const trimmed = title.trim();

  if (!trimmed) {
    return "Give the item a title.";
  }

  return [...trimmed].length > 160 ? "Keep the title to 160 characters." : null;
}

function dateProblem(dueOn: string): string | null {
  if (dayNumberOf(dueOn) === null) {
    return "Choose a due date.";
  }

  return dueOn < "2000-01-01" || dueOn > "2100-12-31"
    ? "Choose a due date between 2000 and 2100."
    : null;
}

function NewItem({
  busy,
  disabled,
  onConfirm,
}: {
  busy: boolean;
  disabled: string | null;
  onConfirm: (confirmation: Confirmation) => void;
}) {
  const id = useId();
  const requestId = useRef<string>(newRequestId());
  const [kind, setKind] = useState<"obligation" | "renewal">("obligation");
  const [title, setTitle] = useState("");
  const [dueOn, setDueOn] = useState("");
  const [shown, setShown] = useState(false);
  const problems = { dueOn: dateProblem(dueOn), title: titleProblem(title) };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setShown(true);

    if (problems.title || problems.dueOn) {
      return;
    }

    onConfirm({
      body: {
        action: "open",
        confirm: true,
        dueOn,
        kind,
        requestId: requestId.current,
        title: title.trim(),
      },
      confirmLabel: "Record on Dual",
      description: `Dual will record this ${KIND_LABELS[kind].toLowerCase()} on its own object in your organization, bound to this signed agreement and its sealed PDF. Only a salted digest of its title and due date (${formatDueOn(dueOn)}) goes on Dual; they stay private here. It is paid from your test DUAL.`,
      done: "Recorded on Dual and read back exactly.",
      onDone: () => {
        requestId.current = newRequestId();
        setTitle("");
        setDueOn("");
        setShown(false);
      },
      title: `Open this ${KIND_LABELS[kind].toLowerCase()}?`,
    });
  }

  return (
    <form className="well space-y-4 p-4 sm:p-5" noValidate onSubmit={submit}>
      <p className="text-[0.9375rem] font-bold text-(--fg)">Add an obligation or renewal</p>
      {disabled ? (
        <p className="text-sm leading-6 text-(--secondary)" role="status">
          {disabled}
        </p>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-[10rem_1fr_11rem]">
        <div className="space-y-1.5">
          <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={`${id}-kind`}>
            Kind
          </label>
          <select
            className="field-input"
            disabled={busy || !!disabled}
            id={`${id}-kind`}
            onChange={(event) =>
              setKind(event.currentTarget.value === "renewal" ? "renewal" : "obligation")
            }
            value={kind}
          >
            <option value="obligation">Obligation</option>
            <option value="renewal">Renewal</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={`${id}-title`}>
            Title
          </label>
          <input
            aria-describedby={shown && problems.title ? `${id}-title-problem` : undefined}
            aria-invalid={shown && !!problems.title}
            className="field-input"
            disabled={busy || !!disabled}
            id={`${id}-title`}
            maxLength={160}
            onChange={(event) => setTitle(event.currentTarget.value)}
            placeholder="Deliver the quarterly report"
            value={title}
          />
          {shown && problems.title ? (
            <p className="text-xs font-semibold text-(--danger)" id={`${id}-title-problem`}>
              {problems.title}
            </p>
          ) : null}
        </div>
        <div className="space-y-1.5">
          <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={`${id}-due`}>
            Due date
          </label>
          <input
            aria-describedby={shown && problems.dueOn ? `${id}-due-problem` : undefined}
            aria-invalid={shown && !!problems.dueOn}
            className="field-input"
            disabled={busy || !!disabled}
            id={`${id}-due`}
            max="2100-12-31"
            min="2000-01-01"
            onChange={(event) => setDueOn(event.currentTarget.value)}
            type="date"
            value={dueOn}
          />
          {shown && problems.dueOn ? (
            <p className="text-xs font-semibold text-(--danger)" id={`${id}-due-problem`}>
              {problems.dueOn}
            </p>
          ) : null}
        </div>
      </div>
      <Button disabled={busy || !!disabled} type="submit">
        <Plus aria-hidden="true" /><DualText>
        Add and record on Dual
      </DualText></Button>
    </form>
  );
}

function ItemCard({
  busy,
  canChange,
  item,
  onConfirm,
  proof,
  proving,
  today,
}: {
  busy: boolean;
  canChange: boolean;
  item: ContractItemView;
  onConfirm: (confirmation: Confirmation) => void;
  proof: ItemProof | null;
  proving: boolean;
  today: string;
}) {
  const origin = useWorkspacePublicOrigin();
  const id = useId();
  const [rescheduling, setRescheduling] = useState(false);
  const [newDue, setNewDue] = useState(item.dueOn ?? "");
  const title = item.title ?? item.pending?.title ?? "";
  const dueOn = item.dueOn ?? item.pending?.dueOn ?? null;
  const opening = item.revision === 0;
  const status = item.status ?? "open";
  const due = dueOn ? DUE_LABELS[dueStateOf({ dueOn, status }, today)] : null;
  const open = item.status === "open" && !item.pending;
  const newDueProblem = rescheduling
    ? dateProblem(newDue) ?? (newDue === item.dueOn ? "That is already its due date." : null)
    : null;

  return (
    <li className="well space-y-3 p-4 sm:p-5" id={`item-${item.id}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="break-words text-[0.9375rem] font-bold text-(--fg)">{title}</p>
          <p className="text-xs text-(--tertiary)">
            {KIND_LABELS[item.kind]} · Due {formatDueOn(dueOn)}
            {dueOn && status === "open" ? ` · ${relativeDue(dueOn, today)}` : ""}
            {item.revision > 0 ? ` · Revision ${String(item.revision)}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {item.pending ? (
            <Chip
              label={
                opening
                  ? "Opening on Dual"
                  : item.pending.transition === "closed"
                    ? "Closing on Dual"
                    : "Rescheduling on Dual"
              }
              tone="accent"
            />
          ) : null}
          {due ? <Chip label={due.label} tone={due.tone} /> : null}
          {item.revision > 0 && !item.pending ? (
            proving ? (
              <Chip label="Proving…" tone="neutral" />
            ) : proof ? (
              <Chip label={ITEM_PROOF[proof.state].label} tone={ITEM_PROOF[proof.state].tone} />
            ) : null
          ) : null}
        </div>
      </div>

      {item.pending ? (
        <p className="text-sm leading-6 text-(--secondary)" role="status">
          {dualLabel(item.pending.transition === "rescheduled"
            ? `New due date ${formatDueOn(item.pending.dueOn)} is being confirmed on Dual.`
            : item.pending.transition === "closed"
              ? "Closing is being confirmed on Dual."
              : "Its opening is being confirmed on Dual.")}{" "}
          {item.pending.problem ?? "It is never sent twice."}
        </p>
      ) : null}

      {proof && proof.state !== "verified" && proof.problems.length > 0 ? (
        <p className="break-words text-xs leading-5 text-(--secondary)">
          {proof.problems.join("; ")}
        </p>
      ) : null}

      {rescheduling && canChange && open ? (
        <form
          className="flex flex-wrap items-end gap-2"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();

            if (newDueProblem) {
              return;
            }

            onConfirm({
              body: {
                action: "reschedule",
                confirm: true,
                dueOn: newDue,
                expectedRevision: item.revision,
                itemId: item.id,
              },
              confirmLabel: "Record new date",
              description: `Dual will record that "${title}" is now due ${formatDueOn(newDue)} instead of ${formatDueOn(item.dueOn)}, as the next revision of its object. Only a salted digest of the new date goes on Dual.`,
              done: "The new due date is recorded on Dual and read back exactly.",
              onDone: () => setRescheduling(false),
              title: "Reschedule this item?",
            });
          }}
        >
          <div className="space-y-1.5">
            <label className="block text-[0.8125rem] font-semibold text-(--secondary)" htmlFor={`${id}-due`}>
              New due date
            </label>
            <input
              aria-describedby={newDueProblem ? `${id}-due-problem` : undefined}
              aria-invalid={!!newDueProblem}
              className="field-input"
              disabled={busy}
              id={`${id}-due`}
              max="2100-12-31"
              min="2000-01-01"
              onChange={(event) => setNewDue(event.currentTarget.value)}
              type="date"
              value={newDue}
            />
          </div>
          <Button disabled={busy || !!newDueProblem} type="submit">
            Record new date
          </Button>
          <Button
            disabled={busy}
            onClick={() => setRescheduling(false)}
            type="button"
            variant="outline"
          >
            Cancel
          </Button>
          {newDueProblem ? (
            <p className="basis-full text-xs font-semibold text-(--danger)" id={`${id}-due-problem`}>
              {newDueProblem}
            </p>
          ) : null}
        </form>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {canChange && open && !rescheduling ? (
          <>
            <Button
              disabled={busy}
              onClick={() => {
                setNewDue(item.dueOn ?? "");
                setRescheduling(true);
              }}
              type="button"
              variant="outline"
            >
              Reschedule
            </Button>
            <Button
              disabled={busy}
              onClick={() =>
                onConfirm({
                  body: {
                    action: "close",
                    confirm: true,
                    expectedRevision: item.revision,
                    itemId: item.id,
                  },
                  confirmLabel: "Close on Dual",
                  description: `Dual will record that "${title}" is done, as the final revision of its object. A closed item stays closed.`,
                  destructive: true,
                  done: "Closed, recorded on Dual and read back exactly.",
                  title: "Close this item as done?",
                })
              }
              type="button"
              variant="outline"
            >
              Close as done
            </Button>
          </>
        ) : null}
        {canChange && item.pending ? (
          <Button
            disabled={busy}
            onClick={() =>
              onConfirm({
                body: { action: "check", itemId: item.id },
                confirmLabel: "",
                description: "",
                done: "Confirmed on Dual and read back exactly.",
                title: "",
              })
            }
            type="button"
            variant="outline"
          ><DualText>
            Check on Dual
          </DualText></Button>
        ) : null}
        {item.objectId ? <DualLink href={objectLink(item.objectId)} label="Dual object" /> : null}
        {item.actionId ? <DualLink href={actionLink(item.actionId)} label="Latest action" /> : null}
      </div>

      {item.history.length > 0 ? (
        <details className="text-[0.8125rem] text-(--secondary)">
          <summary className="w-fit cursor-pointer font-semibold underline-offset-4 hover:underline"><DualText>
            Revisions on Dual
          </DualText></summary>
          <ol className="mt-2 space-y-1">
            {item.history.map((entry) => (
              <li className="break-words" key={entry.revision}>
                {String(entry.revision)}.{" "}
                {entry.transition === "opened"
                  ? `Opened, due ${formatDueOn(entry.dueOn)}`
                  : entry.transition === "rescheduled"
                    ? `Rescheduled to ${formatDueOn(entry.dueOn)}`
                    : "Closed"}{" "}
                · {formatDateTime(entry.at)} ·{" "}
                <a
                  className="underline underline-offset-2"
                  href={origin + actionLink(entry.actionId)}
                  rel="noreferrer"
                  target="_blank"
                >
                  action
                </a>
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </li>
  );
}

export function WorkspaceContract({ id, initialProgress }: { id: string; initialProgress?: ProgressView }) {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const mainnet = useMainnetSigning();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [proof, setProof] = useState<ProofState>({ status: "checking" });
  const [reads, setReads] = useState(0);
  const [proofs, setProofs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [confirming, setConfirming] = useState<Confirmation | null>(null);

  const ended = useCallback(
    (status: number, code?: string) => {
      if (status === 401) {
        router.replace("/workspace/start?mode=sign-in&ended=1");
        return true;
      }

      if (status === 409 && code === "wrong_step") {
        router.replace("/workspace/start");
        return true;
      }

      return false;
    },
    [router],
  );

  useEffect(() => {
    const controller = new AbortController();

    fetch(`/api/workspace/contracts/${encodeURIComponent(id)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
          view?: ContractView;
        } | null;

        if (ended(response.status, payload?.code)) {
          return;
        }

        if (!response.ok || !payload?.view) {
          setState({
            message: payload?.error ?? "This agreement could not be read.",
            status: "error",
          });
          return;
        }

        setState({
          data: payload.view,
          refreshing: false,
          status: "ready",
          today: localCalendarDate(),
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setState({ message: "The connection dropped. Try again.", status: "error" });
        }
      });

    return () => controller.abort();
  }, [ended, id, reads]);

  useEffect(() => {
    const controller = new AbortController();

    fetch(`/api/workspace/contracts/${encodeURIComponent(id)}?proof=1`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = (await response.json().catch(() => null)) as {
          code?: string;
          error?: string;
          proof?: ContractProof;
          view?: ContractView;
        } | null;

        if (ended(response.status, payload?.code)) {
          return;
        }

        if (!response.ok || !payload?.proof) {
          setProof({
            message: payload?.error ?? "The proof could not be run. Try again.",
            status: "error",
          });
          return;
        }

        setProof({ data: payload.proof, status: "ready" });

        if (payload.view) {
          const view = payload.view;

          setState((current) =>
            current.status === "ready"
              ? { ...current, data: view }
              : { data: view, refreshing: false, status: "ready", today: localCalendarDate() },
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setProof({ message: "The connection dropped. Try again.", status: "error" });
        }
      });

    return () => controller.abort();
  }, [ended, id, proofs]);

  const refresh = useCallback(() => {
    setState((current) =>
      current.status === "ready" ? { ...current, refreshing: true } : { status: "loading" },
    );
    setReads((count) => count + 1);
  }, []);

  const proveAgain = useCallback(() => {
    setProof({ status: "checking" });
    setProofs((count) => count + 1);
  }, []);

  async function run(confirmation: Confirmation) {
    setBusy(true);
    setNotice(null);

    const result = await postWorkspace<{
      mainnetReview?: { digest: string; operation: string; summary: string };
      settlement?: ItemSettlement;
      view?: ContractView;
    }>(`/api/workspace/contracts/${encodeURIComponent(id)}`, confirmation.body);

    setBusy(false);

    if (ended(result.status, result.data?.code)) {
      return;
    }

    if (result.ok && result.data?.mainnetReview) {
      setConfirming({
        ...confirmation,
        body: {
          ...confirmation.body,
          mainnetReviewSha256: result.data.mainnetReview.digest,
        },
        confirmLabel: "Authorize Mainnet fee and record",
        description: `${result.data.mainnetReview.summary} Review digest: ${result.data.mainnetReview.digest}`,
        title: "Authorize this Mainnet operation?",
      });
      return;
    }

    if (result.data?.view) {
      const view = result.data.view;

      setState((current) =>
        current.status === "ready" ? { ...current, data: view } : current,
      );
    }

    if (!result.ok) {
      setNotice({
        text: result.data?.error ?? "That did not go through. Nothing was sent twice; try again.",
        tone: "danger",
      });
      return;
    }

    const settlement = result.data?.settlement;

    setNotice(settlementNotice(settlement, confirmation.done));

    if (settlement?.state === "confirmed" || settlement?.state === "pending") {
      confirmation.onDone?.();
    }

    if (settlement?.state === "confirmed") {
      proveAgain();
    }
  }

  function request(confirmation: Confirmation) {
    // Reading back is not a change: it needs no confirmation.
    if (confirmation.body.action === "check") {
      void run(confirmation);
      return;
    }

    setConfirming(confirmation);
  }

  if (state.status === "loading") {
    return (
      <section aria-busy="true" className="panel p-6 sm:p-8">
        <PanelSkeleton rows={5} />
      </section>
    );
  }

  if (state.status === "error") {
    return <LoadError message={state.message} onRetry={refresh} />;
  }

  const view = state.data;
  const { agreement } = view;
  const quoteVersion = view.quoteHistory?.versions.find((version) => version.id === agreement.envelopeId);
  const itemProofs = proof.status === "ready" ? proof.data.items : {};
  const proved = proof.status === "ready" && proof.data.agreement.outcome === "pass";
  const live = view.items.filter((item) => item.revision > 0 || item.pending).length;
  const addDisabled = !proved
    ? proof.status === "checking"
      ? "Items can be added once the agreement proves on Dual; it is being proved now."
      : "Items can be added only while the agreement proves on Dual. Prove it again first."
    : live >= view.limits.maxItems
      ? `This agreement has ${String(view.limits.maxItems)} items, the most it can have.`
      : null;

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <Link
            className="inline-flex items-center gap-1.5 text-[0.8125rem] font-semibold text-(--secondary) hover:underline"
            href="/workspace/contracts"
          >
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            Signed agreements
          </Link>
          <h1 className="break-words text-[clamp(1.5rem,3vw,1.875rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            {agreement.title}
          </h1>
          <p className="text-sm text-(--secondary)">
            {quoteVersion && quoteVersion.label !== agreement.title ? <strong>{quoteVersion.label} · </strong> : null}
            {agreement.businessRef} · Signed {formatDateTime(agreement.completedAt)}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <RefreshButton
            busy={state.refreshing}
            label="Refresh"
            onRefresh={refresh}
          />
          <Link className="btn-quiet" href={`/workspace/agreements/${agreement.envelopeId}`}>
            <FileSignature aria-hidden="true" className="size-4" />
            Agreement
          </Link>
          {quoteVersion && (
            <Link className="btn-quiet" href={`/workspace/jobs/${encodeURIComponent(agreement.envelopeId)}`}>
              Open job card
            </Link>
          )}
          <a
            className="btn-quiet"
            href={`/api/workspace/agreements/${agreement.envelopeId}/download?file=signed`}
          >
            <Download aria-hidden="true" className="size-4" />
            Signed PDF
          </a>
        </div>
      </section>

      <ItemProgress kind="agreement" id={agreement.envelopeId} network={mainnet ? "mainnet" : "sandbox"} source={view} initialView={initialProgress} />
      <ContractSuccessor view={view} verified={proved} />
      <ProofPanel onProve={proveAgain} proof={proof} view={view} />

      <section aria-labelledby="contract-items" className="panel space-y-4 p-6 sm:p-8">
        <div className="space-y-1">
          <h2
            className="text-lg font-extrabold tracking-[-0.02em] text-(--fg)"
            id="contract-items"
          >
            Obligations and renewals
          </h2>
          <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
            {dualLabel(owner
              ? `Each is its own object on your organization's ${mainnet ? "Dual Mainnet" : "Dual Sandbox"}, bound to this agreement and its sealed PDF. Titles and dates stay private here; Dual holds only their salted digest.`
              : "What this agreement commits to, and when. The workspace's owner records and changes them.")}
          </p>
        </div>

        {notice ? (
          <p
            className={cn(
              "rounded-2xl px-4 py-3 text-sm leading-6",
              notice.tone === "success" && "bg-(--success-soft) text-(--success)",
              notice.tone === "danger" && "bg-(--danger-soft) text-(--danger)",
              notice.tone === "warning" && "bg-(--warning-soft) text-(--warning)",
              (notice.tone === "neutral" || notice.tone === "accent") &&
                "bg-(--surface) text-(--secondary)",
            )}
            role="status"
          >
            {dualLabel(notice.text)}
          </p>
        ) : null}

        {view.items.length === 0 ? (
          <p className="text-sm leading-6 text-(--secondary)">
            No obligations or renewals yet.
          </p>
        ) : (
          <ul className="space-y-3">
            {view.items.map((item) => (
              <ItemCard
                busy={busy}
                canChange={owner}
                item={item}
                key={item.id}
                onConfirm={request}
                proof={itemProofs[item.id] ?? null}
                proving={proof.status === "checking"}
                today={state.today}
              />
            ))}
          </ul>
        )}

        {owner ? (
          <NewItem busy={busy} disabled={addDisabled} onConfirm={request} />
        ) : null}
      </section>

      <DetailsPanel view={view} />

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setConfirming(null);
          }
        }}
        open={confirming !== null}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirming?.title}</DialogTitle>
            <DialogDescription>{dualLabel(confirming?.description)}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button
              disabled={busy}
              onClick={() => {
                const chosen = confirming;

                setConfirming(null);

                if (chosen) {
                  void run(chosen);
                }
              }}
              type="button"
              variant={confirming?.destructive ? "destructive" : "default"}
            >
              {confirming?.confirmLabel}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
