"use client";

import { dualLabel } from "@/components/layout/dual-wordmark";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { flushSync } from "react-dom";
import { ChevronDown, ChevronUp, Copy, FileSignature, Plus } from "lucide-react";

import { DEFAULT_BRAND_COLOR } from "@/lib/brand-color";
import { MAX_PACKET_DOCUMENTS, MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";
import { useBranding } from "@/components/layout/branding-provider";
import { getSignerPalette } from "@/components/envelopes/signer-palette";
import { PostQuantumSigningNote } from "@/components/products/post-quantum-signing-note";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  formatDateTime,
  LoadError,
  PanelSkeleton,
  RefreshButton,
  useIsWorkspaceOwner,
} from "@/components/workspace/workspace-ui";
import { statusOf, useWorkspaceAgreements } from "@/components/workspace/use-workspace-agreements";
import { DUAL_ADDRESS_PATTERN } from "@/lib/dual-workspace/protocol";
import {
  emailSchema,
  envelopeTitleSchema,
  nameSchema,
} from "@/lib/schemas/common";
import { cn } from "@/lib/cn";

// The workspace's agreements, and a new one: one ordinary PDF, its title,
// and one to ten guests who sign it in the order set here, each after a
// one-time email code and their consent.

/** How many guests one agreement may have; the server holds the same bounds. */
const GUEST_LIMITS = { max: 10, min: 1 } as const;
/** Add guests only when more than one person needs to sign. */
const STARTING_GUESTS = 1;

type GuestDraft = { email: string; key: number; name: string; wallet: string };
type GuestField = "email" | "name" | "wallet";
type GuestProblems = Partial<Record<GuestField, string>>;
type FormProblems = Partial<Record<"page" | "pdf" | "title", string>>;

const LABEL = "block text-[0.8125rem] font-semibold text-(--secondary)";

/** An aria-describedby list of the ids given. */
const describedBy = (...ids: Array<string | false | undefined>) =>
  ids.filter(Boolean).join(" ") || undefined;

/** The same rules the server applies to each guest, so nothing it refuses is sent. */
function guestProblems(guests: readonly GuestDraft[], requiresWallet: boolean): GuestProblems[] {
  const taken = new Set<string>();
  const wallets = new Set<string>();

  return guests.map((guest) => {
    const problems: GuestProblems = {};
    const email = emailSchema.safeParse(guest.email);

    if (!nameSchema.safeParse(guest.name).success) {
      problems.name = guest.name.trim()
        ? "Keep the name to 120 characters."
        : "Enter the guest's name.";
    }

    if (!email.success) {
      problems.email = guest.email.trim()
        ? "Enter a valid email address, such as name@example.com."
        : "Enter the guest's email address.";
    } else if (taken.has(email.data.toLowerCase())) {
      problems.email =
        "Another guest has this email address. Each guest signs once, with their own.";
    } else {
      taken.add(email.data.toLowerCase());
    }

    if (requiresWallet) {
      const wallet = guest.wallet.trim();
      if (!DUAL_ADDRESS_PATTERN.test(wallet) || /^0x0{40}$/.test(wallet)) {
        problems.wallet = "Enter the guest’s public wallet address as 0x followed by 40 hexadecimal characters. Use a nonzero address.";
      } else if (wallets.has(wallet.toLowerCase())) {
        problems.wallet = "Another guest has this address. Enter this guest’s own wallet.";
      } else {
        wallets.add(wallet.toLowerCase());
      }
    }
    return problems;
  });
}

function formProblems(
  title: string,
  file: File | null,
  page: string,
): FormProblems {
  const problems: FormProblems = {};

  if (!envelopeTitleSchema.safeParse(title).success) {
    problems.title = title.trim()
      ? "Keep the title to 160 characters."
      : "Give the agreement a title.";
  }

  if (!file || file.size === 0) {
    problems.pdf = file
      ? "That file is empty. Choose the PDF to send."
      : "Choose the PDF to send.";
  }

  if (page.trim() && !/^[1-9][0-9]*$/.test(page.trim())) {
    problems.page = "Give a page number, or leave it empty for the last page.";
  }

  return problems;
}

/** A field's problem. Rendered with none, it keeps its line, so a row of fields never jumps. */
function FieldProblem({ id, message }: { id: string; message?: string }) {
  return (
    <p
      className={cn(
        "min-h-4 text-xs font-semibold text-(--danger)",
        !message && "invisible",
      )}
      id={id}
    >
      {message ?? " "}
    </p>
  );
}

/** One guest of the new agreement: where they sign in the order, their name and email. */
function GuestCard({
  busy,
  count,
  guest,
  idOf,
  index,
  onBlur,
  onChange,
  onMove,
  onRemove,
  problems,
  requiresWallet,
}: {
  busy: boolean;
  count: number;
  guest: GuestDraft;
  /** The element id of one of this guest's controls. */
  idOf: (part: string) => string;
  index: number;
  onBlur: (field: GuestField) => void;
  onChange: (field: GuestField, value: string) => void;
  onMove: (offset: -1 | 1) => void;
  onRemove: () => void;
  /** Only the problems to show now. */
  problems: GuestProblems;
  requiresWallet: boolean;
}) {
  const order = index + 1;
  const palette = getSignerPalette(index);
  const problemOf = (field: GuestField) =>
    describedBy(problems[field] && idOf(`${field}-problem`));

  return (
    <li className="well p-4 sm:p-5">
      <div aria-labelledby={idOf("label")} className="space-y-4" role="group">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <span
              className="pill"
              id={idOf("label")}
              style={{ backgroundColor: palette.tint, color: palette.color }}
            >
              <span
                aria-hidden="true"
                className="size-2 rounded-full"
                style={{ backgroundColor: palette.color }}
              />
              Guest {order}
            </span>
            <p className="text-[0.8125rem] leading-5 text-(--secondary)">
              {order === 1
                ? "Invited when you send."
                : `Invited after guest ${String(order - 1)}’s signature is confirmed.`}
            </p>
          </div>

          {count > GUEST_LIMITS.min && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                aria-label={`Move guest ${String(order)} earlier`}
                className="btn-quiet"
                disabled={busy || index === 0}
                id={idOf("earlier")}
                onClick={() => onMove(-1)}
                type="button"
              >
                <ChevronUp aria-hidden="true" className="-ml-1 size-4" />
                Earlier
              </button>
              <button
                aria-label={`Move guest ${String(order)} later`}
                className="btn-quiet"
                disabled={busy || index === count - 1}
                id={idOf("later")}
                onClick={() => onMove(1)}
                type="button"
              >
                <ChevronDown aria-hidden="true" className="-ml-1 size-4" />
                Later
              </button>
              <button
                aria-label={`Remove guest ${String(order)}`}
                className="btn-quiet btn-quiet-danger"
                disabled={busy}
                id={idOf("remove")}
                onClick={onRemove}
                type="button"
              >
                Remove
              </button>
            </div>
          )}
        </div>

        <div className="grid gap-x-4 gap-y-1 md:grid-cols-2">
          <div className="grid auto-rows-min gap-1.5">
            <label className={LABEL} htmlFor={idOf("name")}>
              Name
            </label>
            <input
              aria-describedby={problemOf("name")}
              aria-invalid={problems.name ? true : undefined}
              autoComplete="off"
              className="field-input"
              disabled={busy}
              id={idOf("name")}
              maxLength={120}
              onBlur={() => onBlur("name")}
              onChange={(event) => onChange("name", event.target.value)}
              required
              type="text"
              value={guest.name}
            />
            <FieldProblem id={idOf("name-problem")} message={problems.name} />
          </div>
          <div className="grid auto-rows-min gap-1.5">
            <label className={LABEL} htmlFor={idOf("email")}>
              Email
            </label>
            <input
              aria-describedby={problemOf("email")}
              aria-invalid={problems.email ? true : undefined}
              autoCapitalize="none"
              autoComplete="off"
              className="field-input"
              disabled={busy}
              id={idOf("email")}
              inputMode="email"
              maxLength={320}
              onBlur={() => onBlur("email")}
              onChange={(event) => onChange("email", event.target.value)}
              required
              spellCheck={false}
              type="email"
              value={guest.email}
            />
            <FieldProblem id={idOf("email-problem")} message={problems.email} />
          </div>
          {requiresWallet && (
            <div className="grid auto-rows-min gap-1.5 md:col-span-2">
              <label className={LABEL} htmlFor={idOf("wallet")}>Public signing wallet address</label>
              <input
                aria-describedby={problemOf("wallet")}
                aria-invalid={problems.wallet ? true : undefined}
                autoCapitalize="none"
                autoComplete="off"
                className="field-input"
                disabled={busy}
                id={idOf("wallet")}
                onBlur={() => onBlur("wallet")}
                onChange={(event) => onChange("wallet", event.target.value)}
                placeholder="0x…"
                required
                spellCheck={false}
                type="text"
                value={guest.wallet}
              />
              <FieldProblem id={idOf("wallet-problem")} message={problems.wallet} />
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

type SignerAssurance = "simple" | "wallet" | "eideasy" | "smart-id-demo";

function NewAgreement({
  onCancel,
  certificateSigning,
  smartIdDemo,
  postQuantumCopy,
}: {
  certificateSigning: boolean;
  onCancel: () => void;
  postQuantumCopy?: string;
  smartIdDemo: boolean;
}) {
  const [assurance, setAssurance] = useState<SignerAssurance>("simple");
  const signingOptions = useRef<HTMLDetailsElement>(null);
  const requiresCertificate = assurance === "eideasy";
  const requiresWallet = assurance === "wallet";
  const useDemo = assurance === "smart-id-demo";
  const router = useRouter();
  const formId = useId();
  const idOf = (part: string) => `${formId}-${part}`;
  const nextKey = useRef(STARTING_GUESTS);
  const [title, setTitle] = useState("");
  const [documents, setDocuments] = useState<Array<{ key: number; file: File }>>([]);
  const nextDocument = useRef(0);
  const branding = useBranding();
  const [coverColor, setCoverColor] = useState(
    branding.brandColor ?? DEFAULT_BRAND_COLOR,
  );
  const [coverLogo, setCoverLogo] = useState<File | null>(null);
  const [coverTitle, setCoverTitle] = useState("Agreement documents");
  const file = documents[0]?.file ?? null;
  const [page, setPage] = useState("");
  const [guests, setGuests] = useState<GuestDraft[]>(() =>
    Array.from({ length: STARTING_GUESTS }, (_, key) => ({
      email: "",
      key,
      name: "",
      wallet: "",
    })),
  );
  // A field's problem shows once it has been left, or once Create was pressed.
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const problems = formProblems(title, file, page);
  const perGuest = guestProblems(guests, requiresWallet);
  const shown = (field: string, message?: string) =>
    submitted || visited.has(field) ? message : undefined;
  const visit = (field: string) =>
    setVisited((current) =>
      current.has(field) ? current : new Set(current).add(field),
    );
  const focus = (part: string) => document.getElementById(idOf(part))?.focus();
  const nameOf = (guest: GuestDraft | undefined, order: number) =>
    guest?.name.trim()
      ? `${guest.name.trim()}, guest ${String(order)}`
      : `Guest ${String(order)}`;

  function change(key: number, field: GuestField, value: string) {
    setGuests((current) =>
      current.map((guest) =>
        guest.key === key ? { ...guest, [field]: value } : guest,
      ),
    );
  }

  function add() {
    if (busy || guests.length >= GUEST_LIMITS.max) {
      return;
    }

    const key = nextKey.current;

    nextKey.current += 1;
    flushSync(() => setGuests([...guests, { email: "", key, name: "", wallet: "" }]));
    setAnnouncement(
      `Guest ${String(guests.length + 1)} added, last in the signing order.`,
    );
    focus(`guest-${String(key)}-name`);
  }

  function remove(key: number) {
    const index = guests.findIndex((guest) => guest.key === key);

    if (busy || index < 0 || guests.length <= GUEST_LIMITS.min) {
      return;
    }

    const rest = guests.filter((guest) => guest.key !== key);
    const takesItsPlace = rest[index] ?? rest[index - 1];

    flushSync(() => setGuests(rest));
    setAnnouncement(
      `${nameOf(guests[index], index + 1)} removed. ${String(rest.length)} guest${rest.length === 1 ? "" : "s"} left, numbered in signing order.`,
    );

    if (takesItsPlace) {
      focus(`guest-${String(takesItsPlace.key)}-name`);
    }
  }

  function move(key: number, offset: -1 | 1) {
    const index = guests.findIndex((guest) => guest.key === key);
    const target = index + offset;

    if (busy || index < 0 || target < 0 || target >= guests.length) {
      return;
    }

    const reordered = [...guests];
    const [moved] = reordered.splice(index, 1);

    reordered.splice(target, 0, moved!);
    flushSync(() => setGuests(reordered));
    setAnnouncement(
      `${nameOf(moved, index + 1)} moved to position ${String(target + 1)} of ${String(reordered.length)}.`,
    );

    // Stay on the button pressed, or on its partner once that end is reached.
    const again = offset < 0 ? target > 0 : target < reordered.length - 1;
    const direction = offset < 0 ? "earlier" : "later";

    focus(
      `guest-${String(key)}-${again ? direction : direction === "earlier" ? "later" : "earlier"}`,
    );
  }

  function moveDocument(index: number, offset: -1 | 1) {
    const target = index + offset;
    const ordered = [...documents];
    const item = ordered[index];
    if (!item || target < 0 || target >= ordered.length || busy) return;
    ordered.splice(index, 1);
    ordered.splice(target, 0, item);
    flushSync(() => setDocuments(ordered));
    setAnnouncement(
      item.file.name + " is document " + (target + 1) + " of " + ordered.length + ".",
    );
    const next = target === 0 ? 1 : target === ordered.length - 1 ? -1 : offset;
    focus("document-" + item.key + "-" + next);
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (busy) {
      return;
    }

    setSubmitted(true);
    setError(null);

    const firstProblem =
      (["title", "pdf"] as const).find((field) => problems[field]) ??
      guests
        .flatMap((guest, index) =>
          (["name", "email", "wallet"] as const)
            .filter((field) => perGuest[index]?.[field])
            .map((field) => `guest-${String(guest.key)}-${field}`),
        )
        .at(0) ??
      (problems.page ? "page" : undefined);

    if (firstProblem || !file) {
      setError(
        "Some details are missing or need a change. Each is marked below; the first is selected.",
      );
      if (firstProblem === "page" && signingOptions.current) {
        signingOptions.current.open = true;
      }
      focus(firstProblem ?? "pdf");
      return;
    }

    // Each guest's name and email, paired in signing order.
    const body = new FormData();

    body.set("title", title);
    for (const item of documents) body.append("pdf", item.file);
    if (documents.length > 1) {
      if (!coverTitle.trim()) {
        setError("Give the package cover a title.");
        focus("cover-title");
        return;
      }
      body.set("coverTitle", coverTitle);
      body.set("coverColor", coverColor);
      if (coverLogo) body.set("coverLogo", coverLogo);
    }
    if (useDemo) body.set("signerAssurance","sk-smart-id-demo-v1");
    else if (requiresCertificate) body.set("signerAssurance", "eideasy-certificate-v1");
    body.set("signaturePage", page.trim());

    for (const guest of guests) {
      body.append("guestName", guest.name);
      body.append("guestEmail", guest.email);
      if (requiresWallet) body.append("guestWallet", guest.wallet.trim());
    }

    setBusy(true);

    try {
      const response = await fetch("/api/workspace/agreements", {
        body,
        cache: "no-store",
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        redirectPath?: string;
      } | null;

      if (response.status === 401) {
        router.replace("/workspace/start?mode=sign-in&ended=1");
        return;
      }

      if (!response.ok || !payload?.redirectPath) {
        setError(payload?.error ?? "The agreement could not be created. Try again.");
        return;
      }

      router.push(payload.redirectPath);
    } catch {
      setError("The connection dropped before an answer came back. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const titleProblem = shown("title", problems.title);
  const pdfProblem = shown("pdf", problems.pdf);
  const pageProblem = shown("page", problems.page);
  const atMost = guests.length >= GUEST_LIMITS.max;

  return (
    <form
      aria-labelledby={idOf("heading")}
      className="panel space-y-6 p-6 sm:p-8"
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <div className="space-y-2">
        <h1
          className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)"
          id={idOf("heading")}
        >
          New agreement
        </h1>
        <p className="max-w-2xl text-sm leading-6 text-(--secondary)">
          Add your PDF and the people who need to sign. You’ll review the draft before sending.
        </p>
        <PostQuantumSigningNote copy={postQuantumCopy} />
        <details className="text-sm">
          <summary className="cursor-pointer font-semibold text-(--accent-ink)">
            Other ways to start
          </summary>
          <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 font-semibold text-(--accent-ink)">
            <Link href="/workspace/agreements/library" className="underline underline-offset-4">Choose a pre-built agreement</Link>
            <Link href="/workspace/agreements/quote" className="underline underline-offset-4">Create a quote</Link>
            <Link href="/workspace/agreements/import" className="underline underline-offset-4">Import from DocuSign</Link>
          </div>
        </details>
      </div>

      <div className="space-y-1.5">
        <label className={LABEL} htmlFor={idOf("title")}>
          Title
        </label>
        <input
          aria-describedby={describedBy(titleProblem && idOf("title-problem"))}
          aria-invalid={titleProblem ? true : undefined}
          className="field-input"
          disabled={busy}
          id={idOf("title")}
          maxLength={160}
          onBlur={() => visit("title")}
          onChange={(event) => setTitle(event.target.value)}
          required
          type="text"
          value={title}
        />
        {titleProblem ? (
          <FieldProblem id={idOf("title-problem")} message={titleProblem} />
        ) : null}
      </div>

      <div className="space-y-1.5">
        <label className={LABEL} htmlFor={idOf("pdf")}>
          Agreement PDFs
        </label>
        <input
          accept="application/pdf,.pdf"
          aria-describedby={describedBy(
            pdfProblem && idOf("pdf-problem"),
            idOf("pdf-hint"),
          )}
          aria-invalid={pdfProblem ? true : undefined}
          className="field-input"
          disabled={busy}
          id={idOf("pdf")}
          onChange={(event) => {
            const added = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (!added.length) return;
            if (
              added.some((f) => !f.size) ||
              added.length + documents.length > MAX_PACKET_DOCUMENTS ||
              [...documents.map((d) => d.file), ...added].reduce(
                (size, f) => size + f.size,
                0,
              ) > MAX_UPLOAD_SIZE_BYTES
            ) {
              setError(
                "Choose up to " +
                  MAX_PACKET_DOCUMENTS +
                  " nonempty PDFs within 20 MB total.",
              );
              return;
            }
            setError(null);
            setDocuments([
              ...documents,
              ...added.map((file) => ({ key: nextDocument.current++, file })),
            ]);
            setAnnouncement(
              added.length + " document" + (added.length === 1 ? "" : "s") + " added.",
            );
            visit("pdf");
          }}
          multiple
          type="file"
        />
        {pdfProblem ? (
          <FieldProblem id={idOf("pdf-problem")} message={pdfProblem} />
        ) : null}
        <p className="text-xs text-(--tertiary)" id={idOf("pdf-hint")}>
          Add files in signing order. A package of two or more PDFs starts with a branded
          contents page.
        </p>
        {documents.length > 0 && (
          <ol aria-label="Document order" className="divide-y divide-(--border)">
            {documents.map((d, i) => (
              <li
                key={d.key}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="min-w-0 break-all text-sm">
                  <strong>{i + 1}.</strong> {d.file.name}
                </span>
                <span className="flex flex-wrap gap-1">
                  {([-1, 1] as const).map((offset) => (
                    <button
                      key={offset}
                      type="button"
                      className="btn-quiet min-h-10"
                      disabled={busy || i + offset < 0 || i + offset >= documents.length}
                      id={idOf("document-" + d.key + "-" + offset)}
                      aria-label={(offset < 0 ? "Move up " : "Move down ") + d.file.name}
                      onClick={() => moveDocument(i, offset)}
                    >
                      {offset < 0 ? "Up" : "Down"}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="btn-quiet min-h-10"
                    disabled={busy}
                    aria-label={"Remove " + d.file.name}
                    onClick={() => {
                      const remaining = documents.filter((item) => item.key !== d.key);
                      flushSync(() => {
                        setDocuments(remaining);
                        if (remaining.length < 2) setCoverLogo(null);
                      });
                      focus("pdf");
                      setAnnouncement(d.file.name + " removed.");
                    }}
                  >
                    Remove
                  </button>
                </span>
              </li>
            ))}
          </ol>
        )}
        {documents.length > 1 && (
          <fieldset className="grid gap-3 rounded-xl border border-(--border) p-4 sm:grid-cols-[1fr_auto]">
            <legend className={LABEL}>Package cover</legend>
            <label className="grid gap-1 text-sm">
              Cover title
              <input
                className="field-input"
                id={idOf("cover-title")}
                maxLength={160}
                disabled={busy}
                value={coverTitle}
                onChange={(e) => setCoverTitle(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              Accent color
              <input
                type="color"
                className="h-10 w-16 cursor-pointer"
                disabled={busy}
                value={coverColor}
                onChange={(e) => setCoverColor(e.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm sm:col-span-2">
              Logo (optional)
              <input
                type="file"
                accept="image/png,image/jpeg"
                className="field-input"
                disabled={busy}
                onChange={(e) => setCoverLogo(e.currentTarget.files?.[0] ?? null)}
              />
            </label>
            <p className="text-xs text-(--tertiary) sm:col-span-2">
              The cover includes your workspace name and the ordered contents. Templates
              keep this cover for future agreements.
            </p>
          </fieldset>
        )}
      </div>
      <section aria-labelledby={idOf("guests")} className="space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
          <div className="max-w-2xl space-y-1">
            <h3
              className="text-[0.9375rem] font-bold text-(--fg)"
              id={idOf("guests")}
            >
              Guests, in signing order
            </h3>
            <p className="text-sm leading-6 text-(--secondary)">
              The first guest is invited when you send. Each next guest is
              invited once the previous signature is confirmed. Every guest
              confirms their email with a one-time code and consents before signing.
            </p>
          </div>
          <p className="text-[0.8125rem] font-semibold tabular-nums text-(--tertiary)">
            {guests.length} of {GUEST_LIMITS.max} guests
          </p>
        </div>

        {requiresWallet && (
          <p className="text-sm text-(--secondary)">
            Each guest will confirm their email and sign a consent message with the wallet you specify.
          </p>
        )}

        <ol className="space-y-3">
          {guests.map((guest, index) => {
            const guestId = (part: string) =>
              idOf(`guest-${String(guest.key)}-${part}`);
            const own = perGuest[index] ?? {};

            return (
              <GuestCard
                busy={busy}
                count={guests.length}
                guest={guest}
                idOf={guestId}
                index={index}
                key={guest.key}
                onBlur={(field) => visit(guestId(field))}
                onChange={(field, value) => change(guest.key, field, value)}
                onMove={(offset) => move(guest.key, offset)}
                onRemove={() => remove(guest.key)}
                requiresWallet={requiresWallet}
                problems={{
                  email: shown(guestId("email"), own.email),
                  name: shown(guestId("name"), own.name),
                  wallet: shown(guestId("wallet"), own.wallet),
                }}
              />
            );
          })}
        </ol>

        <div className="flex flex-wrap items-center gap-3">
          <button
            className="inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[0.875rem] bg-(--accent-soft) px-4.5 text-sm font-bold text-(--accent-ink) transition hover:bg-(--accent-soft-hover) disabled:cursor-not-allowed disabled:opacity-50"
            disabled={busy || atMost}
            onClick={add}
            type="button"
          >
            <Plus aria-hidden="true" className="size-4" />
            Add a guest
          </button>
          {atMost ? (
            <p className="text-[0.8125rem] font-semibold text-(--tertiary)">
              Ten guests is the most one agreement can have.
            </p>
          ) : null}
        </div>
      </section>

      <details ref={signingOptions} className="space-y-4 rounded-xl border border-(--border) p-4">
        <summary className="cursor-pointer text-sm font-bold">
          Signing options
        </summary>
        <div className="space-y-1.5">
          <label className={LABEL} htmlFor={idOf("assurance")}>
            How guests sign
          </label>
          <select
            aria-describedby={idOf("assurance-help")}
            className="field-input"
            disabled={busy}
            id={idOf("assurance")}
            onChange={(event) => setAssurance(event.currentTarget.value as SignerAssurance)}
            value={assurance}
          >
            <option value="simple">Email code</option>
            <option value="wallet">Email code and participant wallet consent</option>
            {certificateSigning && <option value="eideasy">Email code and eID Easy certificate</option>}
            {smartIdDemo && <option value="smart-id-demo">SK Smart-ID Demo</option>}
          </select>
          <p className="text-xs text-(--tertiary)" id={idOf("assurance-help")}>
            {requiresWallet
              ? "Enter each guest’s public wallet address above."
              : requiresCertificate
                ? "Each guest signs with a certificate in their own name after confirming their email."
                : useDemo
                  ? "Use one fictional guest named OK TEST. The test responder approves automatically."
                  : "Each guest confirms their email with a one-time code."}
          </p>
        </div>
        <div className="space-y-1.5">
          <label className={LABEL} htmlFor={idOf("page")}>
            Page for the signatures
          </label>
          <input
            aria-describedby={describedBy(
              pageProblem && idOf("page-problem"),
              idOf("page-hint"),
            )}
            aria-invalid={pageProblem ? true : undefined}
            className="field-input"
            disabled={busy}
            id={idOf("page")}
            inputMode="numeric"
            min={1}
            onBlur={() => visit("page")}
            onChange={(event) => setPage(event.target.value)}
            step={1}
            type="number"
            value={page}
          />
          {pageProblem ? (
            <FieldProblem id={idOf("page-problem")} message={pageProblem} />
          ) : null}
          <p className="text-xs text-(--tertiary)" id={idOf("page-hint")}>
            Leave empty for the last page. In a package, page 1 is the contents page.
          </p>
        </div>
      </details>

      <p aria-live="polite" className="sr-only" role="status">
        {announcement}
      </p>

      {error ? (
        <p
          className="rounded-2xl bg-(--danger-soft) px-4 py-3 text-sm font-semibold text-(--danger)"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={busy} type="submit">
          {busy ? "Creating…" : "Create the draft"}
        </Button>
        <button
          className="btn-quiet"
          disabled={busy}
          onClick={onCancel}
          type="button"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

export function WorkspaceAgreements({
  newRequested,
  postQuantumCopy,
}: {
  newRequested: boolean;
  postQuantumCopy?: string;
}) {
  const router = useRouter();
  const owner = useIsWorkspaceOwner();
  const { state, refresh } = useWorkspaceAgreements();
  const creating = owner && newRequested;

  if (creating && state.status === "ready") {
    return (
      <NewAgreement
        certificateSigning={state.certificateSigning}
        onCancel={() => router.replace("/workspace/agreements", { scroll: false })}
        postQuantumCopy={postQuantumCopy}
        smartIdDemo={state.smartIdDemo}
      />
    );
  }

  return (
    <div className="space-y-5">
      <section className="panel flex flex-col gap-5 px-6 py-6 sm:flex-row sm:items-start sm:justify-between sm:px-8 sm:py-7">
        <div className="min-w-0 space-y-1.5">
          <h1 className="text-[clamp(1.625rem,3vw,2rem)] font-extrabold leading-[1.15] tracking-[-0.03em] text-(--fg)">
            {creating ? "New agreement" : "Prepare & send"}
          </h1>
          <p className="max-w-2xl text-[0.9375rem] leading-6 text-(--secondary)">
            {owner
              ? "Create a draft, invite guests to sign, and track who still needs to sign."
              : "Track signing progress and see who still needs to sign. Your workspace owner prepares drafts and sends invitations."}
          </p>
          <PostQuantumSigningNote copy={postQuantumCopy} />
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <RefreshButton
            busy={
              state.status === "loading" ||
              (state.status === "ready" && state.refreshing)
            }
            onRefresh={refresh}
          />
          <Link className="btn-quiet" href="/workspace/agreements/library">
            <Copy aria-hidden="true" className="size-4" />
            Agreement library
          </Link>
          {owner && !creating ? (
            <Button asChild>
              <Link href="/workspace/agreements?new=1"><Plus aria-hidden="true" />New agreement</Link>
            </Button>
          ) : null}
        </div>
      </section>

      {state.status === "loading" ? (
        <section aria-busy="true" className="panel p-6 sm:p-8">
          <PanelSkeleton rows={4} />
        </section>
      ) : state.status === "error" ? (
        <LoadError message={state.message} onRetry={refresh} />
      ) : state.items.length === 0 ? (
        <EmptyState
          body={
            owner
              ? "Choose New agreement to prepare your PDF and invite guests. The dashboard walks you through signing, proof and recovery."
              : "Agreements the workspace's owner prepares show up here."
          }
          title="No agreements yet"
        />
      ) : (
        <section className="panel p-6 sm:p-8">
          <ul className="divide-y divide-(--border)">
            {state.items.map((item) => {
              const status = statusOf(item, owner);

              return (
                <li
                  className="flex flex-col gap-2 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  key={item.id}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <FileSignature
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-(--secondary)"
                    />
                    <div className="min-w-0">
                      <Link
                        className="block truncate text-[0.9375rem] font-bold text-(--fg) hover:underline"
                        href={`/workspace/agreements/${item.id}`}
                      >
                        {item.title}
                      </Link>
                      <p className="text-xs text-(--tertiary)">
                        {item.businessRef ? `${item.businessRef} · ` : ""}
                        Created {formatDateTime(item.createdAt)}
                      </p>
                    </div>
                  </div>
                  <span className={cn("pill shrink-0", `pill-${status.tone}`)}>
                    {dualLabel(status.label)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
