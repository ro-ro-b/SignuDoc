import { AddressBookShell } from "@/components/address-book/address-book-shell";
import { listAddressBookContacts } from "@/lib/address-book";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import type { AddressBookPage } from "@/lib/schemas/address-book";
import { MAX_ADDRESS_BOOK_CONTACTS } from "@/lib/types/domain";

const ADDRESS_BOOK_PAGE_SIZE = 50;

// The signed-in sender's own contacts. The layout has already sent anyone
// without a session to the login page.
export default async function AddressBookPage() {
  let initialPage: AddressBookPage | null = null;

  try {
    const session = await getAuthSession();

    initialPage = session
      ? await listAddressBookContacts(
          session.user.id,
          { limit: ADDRESS_BOOK_PAGE_SIZE },
          getDb(),
        )
      : { contacts: [], total: 0 };
  } catch {
    initialPage = null;
  }

  return (
    <AddressBookShell
      initialPage={initialPage}
      maxContacts={MAX_ADDRESS_BOOK_CONTACTS}
      pageSize={ADDRESS_BOOK_PAGE_SIZE}
    />
  );
}
