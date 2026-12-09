"use client";

import { BookUserIcon, CheckIcon, UserPlusIcon } from "lucide-react";
import { useState } from "react";

import type { AddressBookContact } from "@/lib/schemas/address-book";
import { AddressBookRequestError, saveContact } from "./address-book-client";
import { ContactPickerDialog } from "./contact-picker-dialog";

// The two address book buttons beside a recipient: fill this row from a
// saved contact, or save this row's person. Both only ever happen because
// the sender pressed them. Nobody is saved automatically.

const validEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function personKey(name: string, email: string): string {
  return `${name.trim()}\u0000${email.trim().toLowerCase()}`;
}

type SaveState =
  | { key: string; kind: "saved" }
  | { key: string; kind: "error"; message: string }
  | { key: string; kind: "saving" };

type RecipientAddressBookActionsProps = {
  disabled?: boolean;
  email: string;
  name: string;
  onPick: (contact: AddressBookContact) => void;
  /** Addresses already used by the other people on this envelope. */
  takenEmails: ReadonlySet<string>;
  /** "Signer 2", "Copy recipient 1", "Client": names the buttons. */
  target: string;
};

export function RecipientAddressBookActions({
  disabled = false,
  email,
  name,
  onPick,
  takenEmails,
  target,
}: RecipientAddressBookActionsProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [saveState, setSaveState] = useState<SaveState | null>(null);
  const trimmedName = name.trim();
  const trimmedEmail = email.trim();
  const key = personKey(trimmedName, trimmedEmail);
  const canSave =
    trimmedName.length > 0 &&
    trimmedName.length <= 120 &&
    validEmailPattern.test(trimmedEmail);
  // A result is about the person it was for; typing a new name drops it.
  const current = saveState && saveState.key === key ? saveState : null;

  async function handleSave() {
    if (!canSave || disabled || current?.kind === "saving") {
      return;
    }

    setSaveState({ key, kind: "saving" });

    try {
      await saveContact({ email: trimmedEmail, name: trimmedName });
      setSaveState({ key, kind: "saved" });
    } catch (error) {
      if (error instanceof AddressBookRequestError && error.status === 409) {
        setSaveState({ key, kind: "saved" });
        return;
      }

      setSaveState({
        key,
        kind: "error",
        message:
          error instanceof AddressBookRequestError
            ? error.message
            : "The contact could not be saved. Please try again.",
      });
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        aria-label={`Choose ${target} from your address book`}
        className="btn-quiet min-h-9 px-3"
        disabled={disabled}
        onClick={() => setPickerOpen(true)}
        type="button"
      >
        <BookUserIcon aria-hidden="true" className="size-4" />
        Address book
      </button>
      {canSave ? (
        current?.kind === "saved" ? (
          <span
            className="inline-flex min-h-9 items-center gap-1.5 px-1 text-[0.8125rem] font-semibold text-(--success)"
            role="status"
          >
            <CheckIcon aria-hidden="true" className="size-4" />
            In your address book
          </span>
        ) : (
          <button
            aria-label={`Save ${target} to your address book`}
            className="btn-quiet min-h-9 px-3"
            disabled={disabled || current?.kind === "saving"}
            onClick={() => void handleSave()}
            type="button"
          >
            <UserPlusIcon aria-hidden="true" className="size-4" />
            {current?.kind === "saving" ? "Saving…" : "Save to address book"}
          </button>
        )
      ) : null}
      {current?.kind === "error" ? (
        <span
          className="text-[0.8125rem] font-semibold text-(--danger)"
          role="alert"
        >
          {current.message}
        </span>
      ) : null}

      <ContactPickerDialog
        onClose={() => setPickerOpen(false)}
        onPick={(contact) => {
          setPickerOpen(false);
          // Chosen from the address book, so it is in it already.
          setSaveState({
            key: personKey(contact.name, contact.email),
            kind: "saved",
          });
          onPick(contact);
        }}
        open={pickerOpen}
        takenEmails={takenEmails}
        target={target}
      />
    </div>
  );
}
