# Sender tools: combined PDFs, the status report and the address book

Sign in to combine PDFs into one envelope, see the status of documents you’ve sent, and reuse contacts from your address book.

## Several PDFs as one envelope

On **New envelope** a sender can pick or drop several PDFs at once, or pick again to add more, then:

- put them in order (Up and Down buttons, or drag a row on a wide screen);
- name each one (the name becomes its bookmark in the finished PDF);
- choose which pages of each to include, in the order written, like `3, 1-2`;
- see each file's pages and size, and the total.

Each file is checked when it is added, against the same rules the server applies to an upload (`src/lib/pdf-import-rules.ts`): PDF only, the upload size limit (`MAX_UPLOAD_SIZE_BYTES`), no encryption, no XFA, readable, and drawable by the editor. A PDF that is already digitally signed cannot be combined, because copying its pages would break the signature. Sent on its own it still goes up unchanged.

One PDF sent with every page goes up exactly as it was chosen, byte for byte, as it always has. Anything else is combined **once**, in the browser, with pdf-lib (`src/lib/pdf-packet.ts`), and the result is uploaded like any other PDF and checked again by the server. A retry after a failed upload sends the same combined file.

The result is **one PDF, signed and sealed once**. Every signer sees every page. It is not a set of documents with different viewers: to keep a document from some signers, send it in its own envelope. The page says so whenever it is about to combine.

With the upload, the browser sends a description of the packet: which files, which pages, in which order. Before anything is stored, the server checks that the description adds up to the PDF it received (`src/lib/pdf-packet-manifest.ts`). It then records the description in the metadata of the envelope's `created` audit event, inside the hash chain. The envelope's timeline and both certificates list the documents and where each starts. File names and SHA-256 values are recorded as the browser reported them, and the certificate says so.

The most PDFs one envelope combines is `MAX_PACKET_DOCUMENTS` (25), this app's own limit for the size of that description. The combined PDF must fit the upload limit like any other.

**`/tools/prepare-pdf`** is the same composer as a public page: combine and download, with no account. Nothing is uploaded; the page makes no request to the app while it works.

Limits worth knowing:

- interactive form fields and internal links inside a source PDF keep their appearance but may lose their interactivity or targets in a combined PDF;
- the file fingerprints use `crypto.subtle`, which browsers only offer over HTTPS or on localhost. Elsewhere they are left out and combining still works.

## Envelope status report

**`/reports`**, linked from Documents as **Status report**, lists every envelope the sender owns with its state:

- Draft, Out for signature, Expired, Completed, Declined or Voided;
- signing progress;
- who it is waiting on (the signer whose turn it is now);
- its deadline.

Filters: status (with real counts from the database, taken within the other filters), deadline (due within 3, 7 or 30 days, passed, none set), "waiting on" (the current signer's name or email), and title. Pages show a real total. A page past the end shows the last page.

**Download CSV** (`GET /api/reports/envelopes`, same query string) holds every envelope the filters match, not just the page shown. It needs a signed-in, verified sender, is rate limited, and is sent `no-store`. Each cell a spreadsheet would read as a formula is prefixed with an apostrophe. Times are UTC, and the file starts with a UTF-8 byte order mark for Excel.

The dashboard now says when it shows only the most recent envelopes and links to the report.

## Address book

**`/address-book`** keeps the people a sender sends to often: name, email and an optional organization. It is private to the sender, holds at most `MAX_ADDRESS_BOOK_CONTACTS` (1000) per account, and an address appears once per account whatever its capitals. Contacts go when the account does.

Nobody is saved automatically. Beside every signer and copy recipient on the signer step, and every role when using a template, there are two buttons:

- **Address book**: choose a saved contact to fill that row. The search works from the keyboard, and people already on the envelope cannot be chosen twice.
- **Save to address book**: save that row's person, only when pressed.

The API (`/api/address-book`, `/api/address-book/[id]`) accepts changes only from this site's own pages: `Sec-Fetch-Site: same-origin`, or a trusted `Origin` for older browsers. Changes must have a JSON body, and are rate limited. A contact of another account is answered exactly like one that does not exist.

The table is `sender_contacts`, created by `db/migrations/20261117224700_sender_address_book.sql`. Backups pick it up like every other table.
