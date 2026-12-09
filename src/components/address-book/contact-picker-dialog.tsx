"use client";

import { BookUserIcon, LoaderCircleIcon, SearchIcon } from "lucide-react";
import Link from "next/link";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/cn";
import type { AddressBookContact } from "@/lib/schemas/address-book";
import {
  AddressBookRequestError,
  fetchAddressBook,
} from "./address-book-client";

// Picks one person from the sender's address book for a recipient row.
// Nothing is filled in until the sender chooses someone, and nobody already
// on this envelope can be chosen twice.

type ContactPickerDialogProps = {
  /** Lower-cased addresses already used elsewhere on this envelope. */
  takenEmails: ReadonlySet<string>;
  onClose: () => void;
  onPick: (contact: AddressBookContact) => void;
  open: boolean;
  /** Who is being chosen: "Signer 2", "Copy recipient 1", "Client". */
  target: string;
};

type LoadState =
  | { kind: "error"; message: string }
  | { kind: "loading" }
  | { contacts: AddressBookContact[]; kind: "ready"; total: number };

const PAGE_SIZE = 30;

export function ContactPickerDialog({
  onClose,
  onPick,
  open,
  takenEmails,
  target,
}: ContactPickerDialogProps) {
  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onClose())} open={open}>
      <DialogContent className="max-h-[min(40rem,calc(100dvh-2rem))] grid-rows-[auto_auto_minmax(0,1fr)_auto] sm:max-w-lg">
        <DialogHeader className="pr-8">
          <DialogTitle className="flex items-center gap-2 text-lg font-extrabold">
            <BookUserIcon
              aria-hidden="true"
              className="size-5 text-(--accent)"
            />
            Choose from your address book
          </DialogTitle>
          <DialogDescription>
            For {target}. Only you can see your address book.
          </DialogDescription>
        </DialogHeader>
        {open ? <PickerBody onPick={onPick} takenEmails={takenEmails} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function PickerBody({
  onPick,
  takenEmails,
}: Pick<ContactPickerDialogProps, "onPick" | "takenEmails">) {
  const [search, setSearch] = useState("");
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [activeIndex, setActiveIndex] = useState(0);
  const listboxId = useId();
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    requestRef.current?.abort();
    requestRef.current = controller;

    const timer = window.setTimeout(
      () => {
        fetchAddressBook({ limit: PAGE_SIZE, search }, controller.signal)
          .then((page) => {
            setState({
              contacts: page.contacts,
              kind: "ready",
              total: page.total,
            });
            setActiveIndex(0);
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) {
              return;
            }

            setState({
              kind: "error",
              message:
                error instanceof AddressBookRequestError
                  ? error.message
                  : "Your address book could not be read. Please try again.",
            });
          });
      },
      search ? 180 : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [search]);

  const contacts = state.kind === "ready" ? state.contacts : [];
  const isTaken = (contact: AddressBookContact) =>
    takenEmails.has(contact.email.trim().toLowerCase());

  function choose(contact: AddressBookContact | undefined) {
    if (contact && !isTaken(contact)) {
      onPick(contact);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (contacts.length === 0) {
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(contacts.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(contacts.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(contacts[activeIndex]);
    }
  }

  const activeId =
    contacts[activeIndex] !== undefined
      ? `${listboxId}-${contacts[activeIndex]!.id}`
      : undefined;

  return (
    <>
      <label className="flex min-h-12 items-center gap-2.5 rounded-xl border-[1.5px] border-(--border-strong) bg-white px-3.5 text-(--tertiary) transition focus-within:border-(--accent) focus-within:shadow-[0_0_0_3px_rgb(var(--accent-rgb)/0.16)]">
        <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="sr-only">Search your address book</span>
        <input
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-expanded="true"
          autoComplete="off"
          autoFocus
          className="min-w-0 flex-1 bg-transparent py-2 text-sm text-(--fg) outline-none placeholder:text-(--placeholder)"
          maxLength={160}
          onChange={(event) => setSearch(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Search by name, email or organization"
          role="combobox"
          type="search"
          value={search}
        />
        {state.kind === "loading" ? (
          <LoaderCircleIcon
            aria-hidden="true"
            className="size-4 animate-spin motion-reduce:animate-none"
          />
        ) : null}
      </label>

      <div className="-mx-1 min-h-0 overflow-y-auto px-1">
        {state.kind === "error" ? (
          <p className="notice notice-danger" role="alert">
            {state.message}
          </p>
        ) : state.kind === "ready" && contacts.length === 0 ? (
          <div className="well px-5 py-8 text-center text-sm leading-6 text-(--secondary)">
            {search ? (
              <>No contacts match “{search}”.</>
            ) : (
              <>
                Your address book is empty. Use{" "}
                <span className="font-bold text-(--fg)">
                  Save to address book
                </span>{" "}
                beside a recipient, or add people on the address book page.
              </>
            )}
          </div>
        ) : (
          <ul
            aria-label="Contacts"
            className="space-y-1.5"
            id={listboxId}
            role="listbox"
          >
            {contacts.map((contact, index) => {
              const taken = isTaken(contact);

              return (
                <li
                  aria-disabled={taken || undefined}
                  aria-selected={index === activeIndex}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-2xl px-3.5 py-2.5 transition",
                    index === activeIndex
                      ? "bg-(--accent-softer) ring-2 ring-[rgb(var(--accent-rgb)/0.35)]"
                      : "bg-(--surface) hover:bg-(--accent-softer)",
                    taken ? "cursor-not-allowed opacity-55" : "",
                  )}
                  id={`${listboxId}-${contact.id}`}
                  key={contact.id}
                  onClick={() => choose(contact)}
                  onMouseMove={() => setActiveIndex(index)}
                  role="option"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-white text-xs font-bold text-(--accent-ink) shadow-(--shadow-xs)"
                  >
                    {initials(contact.name)}
                  </span>
                  <span className="grid min-w-0 flex-1">
                    <span className="truncate text-sm font-bold text-(--fg)">
                      {contact.name}
                    </span>
                    <span className="truncate text-[0.8125rem] text-(--secondary)">
                      {contact.email}
                      {contact.organization ? ` · ${contact.organization}` : ""}
                    </span>
                  </span>
                  {taken ? (
                    <span className="pill pill-neutral shrink-0">
                      Already added
                    </span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[0.8125rem] text-(--tertiary)">
        <span>
          {state.kind === "ready" && state.total > contacts.length
            ? `Showing ${String(contacts.length)} of ${String(state.total)}. Search to narrow it down.`
            : "↑ ↓ to move, Enter to choose."}
        </span>
        <Link
          className="font-bold text-(--accent-ink) underline decoration-[rgb(var(--accent-rgb)/0.35)] underline-offset-4"
          href="/address-book"
          rel="noopener"
          target="_blank"
        >
          Manage address book
        </Link>
      </div>
    </>
  );
}

export function initials(name: string): string {
  const parts = name
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 2);

  return parts.length === 0
    ? "?"
    : parts.map((part) => part[0]?.toUpperCase() ?? "").join("");
}
