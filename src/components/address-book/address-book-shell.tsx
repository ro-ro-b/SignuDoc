"use client";

import {
  BookUserIcon,
  LoaderCircleIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { ShellButton } from "@/components/shared/form-shell";
import { PageHeader } from "@/components/shared/page-header";
import { StatusPanel } from "@/components/shared/status-panel";
import type {
  AddressBookContact,
  AddressBookPage,
} from "@/lib/schemas/address-book";
import {
  AddressBookRequestError,
  deleteContact,
  fetchAddressBook,
  saveContact,
  updateContact,
  type ContactDraft,
} from "./address-book-client";
import { initials } from "./contact-picker-dialog";

// The sender's address book: people they send to often, kept only when they
// choose. Search, add, change and remove. Nobody else can see it, and
// nothing here sends anything to anyone.

const validEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type AddressBookShellProps = {
  /** Null when the first page could not be read. */
  initialPage: AddressBookPage | null;
  maxContacts: number;
  pageSize: number;
};

type ListState = {
  contacts: AddressBookContact[];
  loading: boolean;
  search: string;
  total: number;
};

function messageOf(error: unknown, fallback: string): string {
  return error instanceof AddressBookRequestError ? error.message : fallback;
}

function draftProblem(draft: ContactDraft): string | null {
  if (draft.name.trim().length === 0) {
    return "Enter a name.";
  }

  if (!validEmailPattern.test(draft.email.trim())) {
    return "Enter a valid email address.";
  }

  return null;
}

export function AddressBookShell({
  initialPage,
  maxContacts,
  pageSize,
}: AddressBookShellProps) {
  const [list, setList] = useState<ListState>({
    contacts: initialPage?.contacts ?? [],
    loading: false,
    search: "",
    total: initialPage?.total ?? 0,
  });
  // Every contact the sender has, whatever the search says.
  const [grandTotal, setGrandTotal] = useState(initialPage?.total ?? 0);
  const [query, setQuery] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const searchRequestRef = useRef<AbortController | null>(null);
  const skipFirstSearchRef = useRef(true);
  const searchId = useId();

  useEffect(() => {
    // The page arrives with the first contacts already in it.
    if (skipFirstSearchRef.current) {
      skipFirstSearchRef.current = false;
      return;
    }

    const controller = new AbortController();

    searchRequestRef.current?.abort();
    searchRequestRef.current = controller;

    const timer = window.setTimeout(() => {
      setList((current) => ({ ...current, loading: true }));
      fetchAddressBook({ limit: pageSize, search: query }, controller.signal)
        .then((page) => {
          setListError(null);
          setList({
            contacts: page.contacts,
            loading: false,
            search: query,
            total: page.total,
          });
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            setListError(
              messageOf(error, "Your address book could not be read."),
            );
            setList((current) => ({ ...current, loading: false }));
          }
        });
    }, 200);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [pageSize, query]);

  if (!initialPage) {
    return (
      <div className="space-y-5">
        <PageHeader title="Address book" />
        <StatusPanel
          action={{ href: "/address-book", label: "Try again" }}
          description="Your address book could not be read just now. Nothing has changed; try again in a moment."
          title="We couldn't load your address book"
          tone="error"
        />
      </div>
    );
  }

  async function loadMore() {
    setList((current) => ({ ...current, loading: true }));

    try {
      const page = await fetchAddressBook({
        limit: pageSize,
        offset: list.contacts.length,
        search: list.search,
      });

      setList((current) => ({
        contacts: [
          ...current.contacts,
          ...page.contacts.filter(
            (contact) =>
              !current.contacts.some((existing) => existing.id === contact.id),
          ),
        ],
        loading: false,
        search: current.search,
        total: page.total,
      }));
    } catch (error) {
      setListError(messageOf(error, "More contacts could not be loaded."));
      setList((current) => ({ ...current, loading: false }));
    }
  }

  function handleAdded(contact: AddressBookContact) {
    setShowAdd(false);
    setGrandTotal((total) => total + 1);
    setList((current) => ({
      ...current,
      contacts: [contact, ...current.contacts],
      total: current.total + 1,
    }));
    setAnnouncement(`${contact.name} added to your address book.`);
  }

  function handleUpdated(contact: AddressBookContact) {
    setList((current) => ({
      ...current,
      contacts: current.contacts.map((entry) =>
        entry.id === contact.id ? contact : entry,
      ),
    }));
    setAnnouncement(`${contact.name} updated.`);
  }

  function handleRemoved(contact: AddressBookContact) {
    setGrandTotal((total) => Math.max(0, total - 1));
    setList((current) => ({
      ...current,
      contacts: current.contacts.filter((entry) => entry.id !== contact.id),
      total: Math.max(0, current.total - 1),
    }));
    setAnnouncement(`${contact.name} removed from your address book.`);
  }

  const atLimit = grandTotal >= maxContacts;
  const searching = list.search.length > 0;

  return (
    <div className="space-y-5">
      <PageHeader
        action={
          <ShellButton
            disabled={atLimit}
            onClick={() => setShowAdd((open) => !open)}
          >
            <PlusIcon aria-hidden="true" className="size-[1.125rem]" />
            Add contact
          </ShellButton>
        }
        description="People you send to often, saved only when you choose. Only you can see them, and saving someone sends them nothing."
        title="Address book"
      />

      {showAdd ? (
        <section
          aria-labelledby={`${searchId}-add`}
          className="panel p-5 sm:p-6"
          data-animate="enter"
        >
          <h2
            className="mb-4 text-lg font-extrabold text-(--fg)"
            id={`${searchId}-add`}
          >
            Add a contact
          </h2>
          <ContactForm
            initial={{ email: "", name: "", organization: "" }}
            onCancel={() => setShowAdd(false)}
            onSubmit={saveContact}
            onSaved={handleAdded}
            submitLabel="Save contact"
          />
        </section>
      ) : null}

      {atLimit ? (
        <p className="notice notice-warning">
          Your address book holds {maxContacts} contacts, which is the most an
          account can keep. Remove one to add another.
        </p>
      ) : null}

      <section aria-label="Contacts" className="panel p-3 sm:p-5">
        <div className="flex flex-col gap-3 px-2 pb-4 sm:flex-row sm:items-center sm:justify-between">
          <label
            className="flex min-h-[2.75rem] w-full items-center gap-2.5 rounded-xl bg-(--surface) px-3.5 text-(--tertiary) transition focus-within:ring-3 focus-within:ring-ring/50 sm:max-w-sm"
            htmlFor={searchId}
          >
            <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
            <span className="sr-only">Search contacts</span>
            <input
              autoComplete="off"
              className="min-w-0 flex-1 bg-transparent py-2 text-sm text-(--fg) outline-none placeholder:text-(--placeholder)"
              id={searchId}
              maxLength={160}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by name, email or organization"
              type="search"
              value={query}
            />
            {list.loading ? (
              <LoaderCircleIcon
                aria-hidden="true"
                className="size-4 animate-spin motion-reduce:animate-none"
              />
            ) : null}
          </label>
          <p
            aria-live="polite"
            className="text-[0.8125rem] font-semibold text-(--secondary)"
          >
            {searching
              ? `${String(list.total)} of ${String(grandTotal)} contacts match`
              : `${String(grandTotal)} ${grandTotal === 1 ? "contact" : "contacts"}`}
          </p>
        </div>

        {listError ? (
          <p className="notice notice-danger mx-2 mb-3" role="alert">
            {listError}
          </p>
        ) : null}

        {list.contacts.length === 0 ? (
          <div className="well mx-2 mb-2 px-6 py-12 text-center">
            <div className="mx-auto flex max-w-md flex-col items-center gap-3">
              <span className="inline-flex size-12 items-center justify-center rounded-2xl bg-(--accent-soft) text-(--accent)">
                <BookUserIcon aria-hidden="true" className="size-5" />
              </span>
              {searching ? (
                <>
                  <p className="text-lg font-extrabold text-(--fg)">
                    No contacts match “{list.search}”
                  </p>
                  <p className="text-sm leading-6 text-(--secondary)">
                    Search looks at names, email addresses and organizations.
                  </p>
                </>
              ) : (
                <>
                  <p className="text-lg font-extrabold text-(--fg)">
                    Your address book is empty
                  </p>
                  <p className="text-sm leading-6 text-(--secondary)">
                    Add people here, or press{" "}
                    <span className="font-bold text-(--fg)">
                      Save to address book
                    </span>{" "}
                    beside someone on an envelope. Nobody is added
                    automatically.
                  </p>
                </>
              )}
            </div>
          </div>
        ) : (
          <ul className="space-y-2">
            {list.contacts.map((contact) => (
              <ContactRow
                contact={contact}
                key={contact.id}
                onRemoved={handleRemoved}
                onUpdated={handleUpdated}
              />
            ))}
          </ul>
        )}

        {list.contacts.length < list.total ? (
          <div className="flex justify-center pt-4">
            <ShellButton
              loading={list.loading}
              onClick={() => void loadMore()}
              variant="secondary"
            >
              Show more ({list.total - list.contacts.length} left)
            </ShellButton>
          </div>
        ) : null}
      </section>

      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}

function ContactRow({
  contact,
  onRemoved,
  onUpdated,
}: {
  contact: AddressBookContact;
  onRemoved: (contact: AddressBookContact) => void;
  onUpdated: (contact: AddressBookContact) => void;
}) {
  const [mode, setMode] = useState<"confirm" | "edit" | "view">("view");
  const [isRemoving, setIsRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRemove() {
    setIsRemoving(true);
    setError(null);

    try {
      await deleteContact(contact.id);
      onRemoved(contact);
    } catch (removeError) {
      setError(messageOf(removeError, "The contact could not be removed."));
      setIsRemoving(false);
    }
  }

  if (mode === "edit") {
    return (
      <li className="well p-4 sm:p-5">
        <ContactForm
          initial={{
            email: contact.email,
            name: contact.name,
            organization: contact.organization ?? "",
          }}
          onCancel={() => setMode("view")}
          onSaved={(updated) => {
            setMode("view");
            onUpdated(updated);
          }}
          onSubmit={(draft) => updateContact(contact.id, draft)}
          submitLabel="Save changes"
        />
      </li>
    );
  }

  return (
    <li
      className="well flex flex-col gap-3 p-3.5 sm:flex-row sm:items-center sm:gap-4 sm:p-4"
      data-contact={contact.email}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span
          aria-hidden="true"
          className="inline-flex size-10 shrink-0 items-center justify-center rounded-full bg-white text-[0.8125rem] font-bold text-(--accent-ink) shadow-(--shadow-xs)"
        >
          {initials(contact.name)}
        </span>
        <div className="grid min-w-0">
          <p className="truncate text-[0.9375rem] font-bold text-(--fg)">
            {contact.name}
          </p>
          <p className="truncate text-[0.8125rem] text-(--secondary)">
            {contact.email}
          </p>
          {contact.organization ? (
            <p className="truncate text-xs text-(--tertiary)">
              {contact.organization}
            </p>
          ) : null}
        </div>
      </div>

      {mode === "confirm" ? (
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <p className="text-[0.8125rem] font-semibold text-(--fg)">
            Remove {contact.name}?
          </p>
          <button
            className="btn-quiet btn-quiet-danger min-h-10"
            disabled={isRemoving}
            onClick={() => void handleRemove()}
            type="button"
          >
            {isRemoving ? "Removing…" : "Remove"}
          </button>
          <button
            className="btn-quiet min-h-10"
            disabled={isRemoving}
            onClick={() => setMode("view")}
            type="button"
          >
            Keep
          </button>
        </div>
      ) : (
        <div className="flex gap-2 sm:shrink-0">
          <button
            aria-label={`Edit ${contact.name}`}
            className="btn-quiet min-h-10 flex-1 sm:flex-none"
            onClick={() => setMode("edit")}
            type="button"
          >
            <PencilIcon aria-hidden="true" className="size-4" />
            Edit
          </button>
          <button
            aria-label={`Remove ${contact.name}`}
            className="btn-quiet btn-quiet-danger min-h-10 flex-1 sm:flex-none"
            onClick={() => setMode("confirm")}
            type="button"
          >
            <Trash2Icon aria-hidden="true" className="size-4" />
            Remove
          </button>
        </div>
      )}

      {error ? (
        <p
          className="text-[0.8125rem] font-semibold text-(--danger)"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </li>
  );
}

function ContactForm({
  initial,
  onCancel,
  onSaved,
  onSubmit,
  submitLabel,
}: {
  initial: { email: string; name: string; organization: string };
  onCancel: () => void;
  onSaved: (contact: AddressBookContact) => void;
  onSubmit: (draft: ContactDraft) => Promise<AddressBookContact>;
  submitLabel: string;
}) {
  const [values, setValues] = useState(initial);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const formId = useId();
  const draft: ContactDraft = {
    email: values.email.trim(),
    name: values.name.trim(),
    organization: values.organization.trim() || null,
  };
  const problem = draftProblem(draft);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setShowErrors(true);

    if (problem || isSaving) {
      return;
    }

    setIsSaving(true);
    setError(null);

    try {
      onSaved(await onSubmit(draft));
    } catch (saveError) {
      setError(messageOf(saveError, "The contact could not be saved."));
      setIsSaving(false);
    }
  }

  return (
    <form className="space-y-4" noValidate onSubmit={handleSubmit}>
      <div className="grid gap-4 md:grid-cols-3">
        <label className="grid gap-1.5" htmlFor={`${formId}-name`}>
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Name
          </span>
          <input
            aria-invalid={showErrors && !draft.name ? true : undefined}
            autoComplete="off"
            autoFocus
            className="field-input"
            disabled={isSaving}
            id={`${formId}-name`}
            maxLength={120}
            onChange={(event) =>
              setValues((current) => ({ ...current, name: event.target.value }))
            }
            placeholder="Jane Smith"
            value={values.name}
          />
        </label>
        <label className="grid gap-1.5" htmlFor={`${formId}-email`}>
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Email
          </span>
          <input
            aria-invalid={
              showErrors && !validEmailPattern.test(draft.email)
                ? true
                : undefined
            }
            autoComplete="off"
            className="field-input"
            disabled={isSaving}
            id={`${formId}-email`}
            maxLength={320}
            onChange={(event) =>
              setValues((current) => ({
                ...current,
                email: event.target.value,
              }))
            }
            placeholder="jane@company.com"
            type="email"
            value={values.email}
          />
        </label>
        <label className="grid gap-1.5" htmlFor={`${formId}-organization`}>
          <span className="text-[0.8125rem] font-semibold text-(--secondary)">
            Organization{" "}
            <span className="font-normal text-(--tertiary)">(optional)</span>
          </span>
          <input
            autoComplete="off"
            className="field-input"
            disabled={isSaving}
            id={`${formId}-organization`}
            maxLength={120}
            onChange={(event) =>
              setValues((current) => ({
                ...current,
                organization: event.target.value,
              }))
            }
            placeholder="Company Ltd"
            value={values.organization}
          />
        </label>
      </div>

      {(showErrors && problem) || error ? (
        <p className="text-sm font-semibold text-(--danger)" role="alert">
          {error ?? problem}
        </p>
      ) : null}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <ShellButton disabled={isSaving} onClick={onCancel} variant="secondary">
          Cancel
        </ShellButton>
        <ShellButton loading={isSaving} type="submit">
          {submitLabel}
        </ShellButton>
      </div>
    </form>
  );
}
