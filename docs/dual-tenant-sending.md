# Sending from a Dual workspace

A sender signed in to their Dual workspace (`docs/dual-workspaces.md`), with
test Dual credits in their organization’s balance, sends one ordinary PDF to
one to ten guests who sign in turn. Each guest confirms their email address with a
one-time code and consents before signing. The install seals the finished
PDF with its active installation certificate. Every step is recorded on
**the sender organization's own** Dual object. Recipients can use the
verification bundle, or the sealed PDF and holder receipt, to check the seal
and confirm the Dual record. [Verification guide](verification.md#agreements)

Nothing here uses the reserved pilot (`docs/dual-hosted.md`,
`docs/dual-single-agreement.md`): not its issuer key, its organization, its
template or its mint account. A workspace is still never a local account,
is never matched to one by email, and its envelopes are invisible to local
accounts (and theirs to it).

## Verifying a new signed agreement

New workspace agreements use `private-fingerprint-v1`. Issuing an agreement, recording each guest signature and sealing the PDF each replace one public field called `fingerprint` on the same object on either environment. The object’s display name is **Receipt**. Dual also exposes its usual protocol data, including object and template IDs, the owner wallet, timestamps and action history.

When the agreement is complete, select **Download verification bundle** on its workspace page or in the signing guest’s completion email. Open **Verify sealed agreement** and choose the `.signudoc` bundle, which contains the sealed PDF and its holder receipt. If you have them separately, select **Add a holder receipt** before choosing the sealed PDF. Keep the matching files or bundle for each private original and amendment.

A successful check says **File unchanged since sealing** and lets you open the checked PDF. Look for the separate passes for the PDF seal and the agreement record on its Dual network. New receipts also show **Agreement type** after verification. Older RSA seals display **PDF seal (RSA)** when verified against their original certificate. On a self-hosted install, the active certificate and policy determine which seal a new PDF receives. The holder result also reports whether the issuing installation can establish a later signed version. A superseded quote total means the identified amendment replaced the old price. Read the linked amendment before booking or invoicing. A generic amendment can change only some terms. An unavailable lookup leaves those terms unresolved.

To prepare for an issuer outage, the sender can download **Receipt fingerprint** in the authenticated workspace and give its SHA-256 value to the holder through a separately trusted channel. On another trusted SignuDoc verifier, add the receipt, enter that fingerprint and choose the PDF. The verifier still needs the public Dual network to check the recorded stages. An issuer-independent check cannot report whether the issuer holds a later version. A fingerprint computed from an untrusted copy provides no independent assurance.

The browser checks the PDF seal and recreates each signing fingerprint using the holder receipt. It sends the public object ID and a digest of the receipt to the issuing installation, then reads the object, template, action history and attributes from the Dual network named in the receipt. Both input files stay on the device. The reference, PDF digest, agreement type, title and guest details are absent from the public object. Earlier public agreements continue to use their existing reference links and PDF-only verification.

SignuDoc enforces the selected signing deadline. The optional additional Dual closure policy starts unchecked for private agreements. Enabling it creates a separate policy object with one public fingerprint. The workspace retains its deadline, agreement linkage and closure details. For a real-time expiry rehearsal, choose the five-minute test option under **Signing period**.

## What the sender does

| Page                                | What happens                                                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/workspace/agreements`             | **New agreement** takes a title, one PDF, one to ten named guests in signing order, and the page for their Signature fields. The last page is the default. The source and placements stay in the draft until you record it. |
| `/workspace/agreements/{id}`        | **Start agreement on Dual** records the draft on Dual. After confirmation and any required approval, **Send** invites guests. The page shows the stages as they are recorded. **Check now** reads Dual back (it also runs every 30 seconds while something is settling). **Download verification bundle**, **Sealed PDF**, **Holder receipt** and **Verify sealed agreement** appear when the private agreement is released. |
| `/workspace/agreements/{id}/fields` | **Edit fields** opens it until recording starts on Dual. Place, move or resize fields for each guest on the draft PDF. **Agreement** saves the fields as they are and goes back. **Save and return** is available once each guest has a Signature field and every dropdown and radio group is complete. **Start agreement on Dual** checks the same requirements. If a save fails, the editor stays open and shows **Save failed**. |
| `/workspace/agreements/templates`   | **Agreement templates** (from the Agreements page), each labelled **Ordered** or **Parallel**. **Use** names a new guest for each of the template's roles, in role order, and a title, and opens the new draft; **Delete** asks first. See Agreement templates below. On a draft or a signed agreement's page, **Save as template** keeps it as one, ordered (the default) or parallel. |
| `/verify/tenant` (public, no login) | Drop the verification bundle, or add the holder receipt and then choose the sealed PDF. The browser checks the seal on the device and reads the public Dual record. The file stays on the device.                                                                         |

## Agreement templates

An agreement the sender sends again is kept as an **agreement template**
(`src/lib/dual-tenant/templates.ts`). These are not the organization's Dual
templates that **Templates** lists, nor a local account's Documents
templates: they live in a table of their own,
`dual_tenant_agreement_templates`, read and written only for the signed-in
session's own workspace, never one a request names.

**Save as template** works on the workspace's drafts and signed agreements
whose guests sign in order: a two-guest agreement (record version 1), or
one of 1 to 10 guests named one by one (record version 2, two included). It
keeps:

- **the PDF as uploaded**, never the sealed one: read from storage, checked
  against the SHA-256 and size the agreement has on record, and stored as
  the template's own private copy
  (`users/workspace-{id}/templates/{template}/original.pdf`), read back
  before the template is saved. Its SHA-256 is kept with it. Deleting the
  agreement later leaves the template whole;
- **one role per guest**, in signing order: "First signer", "Second
  signer" and so on to "Tenth signer", or the sender's own labels
  ("Supplier", "Buyer", "Witness"), each different. Each role has a random
  id of its own; no guest is kept;
- **where each field is and what it asks**: type, page, position, size,
  required, label, dropdown choices and radio group, each field the role's
  in place of its guest's. Labels are kept as the sender wrote them, except
  the one a new draft gives each guest's Signature field: "Fern First signs
  here" is kept as "Supplier signs here";
- **the agreement's record version** (`tenant_record_version`), read in the
  same hold on the agreement as its guests and fields: 1 for a two-guest
  agreement, 2 for one named one by one. Nothing is inferred from the
  number of roles;
- **how its guests are invited** (`routing`), chosen in the form:
  **Ordered** (the default, and every template saved before) or
  **Parallel** (every guest invited at Send, signing in any order; see
  Parallel signing below). A parallel template is always record version 2:
  one kept from a two-guest version 1 agreement is a new version 2 template
  of two roles, its layout checked as for any template, and the agreement
  itself is left as it is. A template saved before is never read as
  parallel.

The template's name and its role labels are the sender's own, kept as
entered. Nothing else is kept: no guest, nothing a guest entered, no
signature, no sealed PDF or certificate, no audit event, no public
reference, nothing recorded on Dual and no key. It is refused, with the
reason, when the agreement is out for signature or ended without signing;
when its record version is not one this version knows, or its guests are
not 1 to 10 (exactly two for version 1) in positions 1 to N; when the labels
are not one per guest, or two are the same; when a role would lack a
Signature field or a dropdown or radio group is incomplete (the checks
**Start agreement on Dual** applies); and when the stored PDF is gone or is not the
one on record. If the save's transaction fails, its answer possibly lost
after the commit, the template is looked for by its new id under the save's
own lock: found, it is the template saved; absent, its copy of the PDF is
removed; when that cannot be read, the copy is kept and the failure
reported. A routing other than `"ordered"` or `"parallel"` is refused before
anything is read or kept, and **Parallel** answers 503 until the routing
migration below is applied.

**Use** takes a title and exactly one new guest per role, in the roles'
order (different people, each with a name and email address): a version 1
template two, as before; a version 2 template as many as it has roles. Any
other number, or a guest without a name or a valid address, or one address
twice, is refused before the template's PDF is read or anything is made.
The draft is made with the template's routing (`envelopes.tenant_routing`),
and nothing in a later request changes it.
The PDF is then read and checked against its SHA-256 again, and the draft
is made in one transaction (`createTenantDraft` with the template's layout
and the current record version): the guests, then each role's fields for the guest in
its place, checked by the field editor's own code
(`replaceHeldDraftFields`). All of it is kept or none of it. Using either template version creates a version 2 draft that records one public fingerprint per stage.
The draft has its own copy of the PDF, its own audit trail, beginning with
"created", and nothing else from the template's past. It is an ordinary
draft from then on: **Edit fields**, **Start agreement on Dual** and **Send** work as
for any other, and nothing reaches Dual and no one is invited until those.
A template whose PDF, stored layout, roles or record version no longer
hold (a version this app does not know, roles that do not fit it, a role
twice, a field of no role) is refused and makes no draft.

**Delete** (after a confirmation naming the template) removes its own copy
of the PDF, then the template. Drafts made from it keep theirs.

| Route                                           | What                                                                                                          |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /api/workspace/agreement-templates`        | The workspace's templates: id, name, the role labels in role order (none for a template whose roles cannot be used), `routing` (`ordered` or `parallel`), page and field counts, when saved. No file, digest, guest or record. |
| `POST /api/workspace/agreements/{id}/template`  | `{"name", "roleNames"?: [one per guest, in role order], "routing"?: "ordered" \| "parallel"}`: Save as template (`ordered` when left out). |
| `POST /api/workspace/agreement-templates/{id}`  | `{"action": "use", "title", "guests": [{"name", "email"}, …]}` (one per role, in order), or `{"action": "delete"}`. |

Each answers as the agreement routes do: workspaces must be on, writes must
come from this site's own pages, the session must be the workspace's, and
requests are rate limited. Another workspace's template or agreement reads
as not found.

## Earlier public agreement records

Each legacy public agreement has a random public reference, `SDT-` and twelve characters,
which names nobody. Its object's custom data follows
`signudoc-tenant-agreement-v1`: nine strings, in this order.

```
schema           "signudoc-tenant-agreement-v1"
business_ref     SDT-…
stage            issued | first_signed | second_signed | completed
organization_id  the sender organization's Dual id
source_sha256    the PDF as uploaded
manifest_sha256  the frozen agreement (who signs what, in which order, under which consent terms)
first_sha256     the first guest's evidence
second_sha256    the second guest's evidence
final_sha256     the sealed PDF
```

A digest a stage does not carry yet is `""`; every later stage carries the
earlier ones forward unchanged. The manifest and both pieces of evidence are
private (they hold names and email addresses) and each carries a random salt,
so their digests say nothing about anyone. The evidence is built only from
the envelope's verified audit chain: the email code accepted, then consent to
the exact disclosure, then the signature, inside the guest's turn (the
pilot's builder, `src/lib/dual-human/agreement.ts`).

`params.data_hash` of each Dual action is `0x` + SHA-256 of the compact,
key-sorted `{"custom": snapshot}`, as the pilot's records were read back with.

## The Dual calls

Identity calls go to `https://api.dual.network`, everything else to
`https://api-sandbox.dual.network`; both are constants, and every call is a
named operation with a fixed method, path, query and kind of credential
(`src/lib/dual-tenant/client.ts`). Writes are sent once; a lost answer is
settled by reading, never by sending again.

| When                       | Credential                  | Calls                                                                                                                                                                                                                                       |
| -------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start agreement on Dual (sender)    | the sender's own token      | `GET /wallets/me`, `GET /organizations/{id}`, `GET /organizations/{id}/myrole` (proof), `GET /organizations/{id}/balance`, `POST /templates`, `GET /templates/{id}`, `GET /public/templates/{id}`, `POST /ebus/prepare`, `POST /ebus/execute` (mint) |
| Send (sender)              | the sender's own token      | the proof again, the mint read back, `POST /api-keys`, `GET /api-keys?name=`, then `POST /ebus/prepare` **with the new key** (changes nothing; proves the key acts as the sender's account)                                            |
| Each signature, completion | the agreement's key only    | `POST /ebus/prepare`, `POST /ebus/execute` (update)                                                                                                                                                                                         |
| Every read-back            | none                        | `GET /ebus/nonce?address=`, `GET /public/objects/{id}`, `GET /public/templates/{id}`, `GET /public/action-logs?id=…&limit=1` (and `?account=…&object_id=…` to settle a lost answer), each with a fresh `_cb` value                          |
| Revocation (sender)        | the sender's own token      | `DELETE /api-keys/{id}`                                                                                                                                                                                                                     |

For `owner-update-v1` agreements (below) every read-back also reads the
object's whole public history, `GET /public/objects/{id}/state-changes?limit=5`,
with no credential.

### Who may write

- **Proved, every time.** Before any write the sender's session must be the
  workspace's own account (same id and address), **custodial** (Dual signs
  for it), confirmed, not disabled, the **owner** of the workspace's
  organization, with a role that allows templates, API keys and actions.
  Anything else is refused and nothing is written.
- **The template** is created by the app in the sender's organization, one
  per agreement (`signudoc-agreement-sdt-…`): one object at most, only
  `mint` and `update`, publishing exactly the snapshot's fields. It is read
  back (own view and public view) and compared field by field; its digest is
  pinned. Its actions follow the agreement's **policy** (below): from this
  release on, a `private` mint and an `update` with no access setting of its
  own.
- **The mint** carries the issued snapshot and no `to`, so the object
  belongs to the sender's own account.
- **Explicit action numbers.** Every action is prepared first: Dual must echo
  exactly the action asked for, and the number it gives the credential's
  wallet must equal `GET /ebus/nonce` for the sender's address. That number
  is sent with the action. A repeat could never execute twice, and a lost
  answer is settled by finding the account's action at that number.
- **The send-once journal** (`dual_tenant_writes`): every write is recorded
  as `intent` before its single request, with the digest of the exact
  request and its number. At most one attempt per write is open. A new
  attempt is allowed only once reading has proved the earlier one did not
  happen.

### The agreement's policy

Each agreement row stores the rule it was recorded under (`policy`), fixed
at **Start agreement on Dual** and never changed after
(`20261118150000_dual_tenant_policy.sql`). Any other value is refused: nothing
is written, released or published for it.

- `legacy`: `mint` and `update`, both `private`. The column's default:
  every row the release before made, and any an older build makes after a
  rollback.
- `owner-update-v1`: exactly
  `[{"name":"mint","access":{"type":"private"}},{"name":"update"}]`. Named
  explicitly on every row recorded from this release on.

The live test network refused an explicit private `update` by the very custodial
owner that minted (HTTP 400, "action not allowed") and settled the same
update with `update.access` left out. With no access of its own, `update`
follows Dual's default owner rule: the object's current owner, or a valid
permit that owner granted (smarttoken `services/eventbus/internal/actions/common.go`).
A permit or its revocation is stored with a change to the object, so it
shows in the object's public history. Under `owner-update-v1`, therefore:

- **The template** must be exactly those two actions, compared raw in both
  views (no alias, editor, validators, other access or other action), with
  the metadata the app sent, for one object and none made yet. Its pinned
  digest names the policy and covers the actions exactly as Dual stated
  them, and the metadata. A legacy row's template, checks and digest are
  exactly as before.
- **Every read-back** (the mint, each signature, the completion, and the
  issued record again before **Send**) also needs the template still exactly
  so with its one object made, the object's nonce at one per write, and the
  object's whole public history (`GET /public/objects/{id}/state-changes?limit=5`)
  exactly the writes journalled: in nonce order, each the named action
  (mint, then updates) and state change, from nonce n-1 to n, held by the
  sender's account, chained by state hash. More rows, a cursor, a permit, a
  grant or a transfer is a mismatch and holds the agreement; fewer rows,
  each right, is Dual not having listed the latest yet (pending).
- **Before each update is journalled and sent**, once Dual has prepared it
  at the account's current number, the stage before is read back again,
  exactly, with that history (a permit the account issues after this takes
  that same number, so the update can no longer run). Before the mint, the
  public template must still be fresh and exactly so.
- **Before anything is released** (the second guest's turn; the files,
  completion emails and public record), the stage it rests on is read back
  again the same way, its receipt compared with the one journalled. This
  also holds when a later run picks up a stage confirmed earlier. A
  difference holds the release and is shown as `… not released: …`.

Whatever the policy, a stage is never sent again once confirmed: a new
attempt is not opened for it, and an attempt opened in the instant another
was confirmed is never claimed (`dual_tenant_writes` stays the journal; the
confirmed attempt is the one that stands).

### One to ten guests (`owner-update-v2`)

A draft the composer makes by repeating `guestName` and `guestEmail` (in
signing order, 1 to 10 guests, even two) is marked
`envelopes.tenant_record_version = 2`
(`20261118190000_dual_tenant_variable_signers.sql`), and so is a draft from
any saved agreement template. New uses of the two-guest form
(`firstName` … `secondEmail`) also produce version 2 drafts. Previously frozen records retain their recording convention. The two sets of form
fields are never mixed. Each guest's Signature field goes in a fixed grid
on the chosen page (two columns, in signing order; one or two guests get
exactly the version 1 places).

**Start agreement on Dual** freezes a version 2 draft under `owner-update-v2` with its
number of guests (`signer_count`, never changed). The template is the same
owner rule over its own stage fingerprint. The holder receipt opens that fingerprint to the snapshot, `signudoc-tenant-agreement-v2`: exactly
`schema`, `business_ref`, `stage`, `organization_id`, `source_sha256`,
`manifest_sha256`, `signer_count`, `signed_count`, `evidence_sha256`,
`previous_evidence_sha256`, `final_sha256`, all strings. The object goes
through `issued`, `signed_1` … `signed_N`, `completed`:

- `issued`: `signed_count` "0", no evidence and no final digest. The private
  manifest lists the guests in order, each with their position and fields.
- `signed_i`: `signed_count` i; `evidence_sha256` the i-th guest's private,
  salted evidence (frozen once in `dual_tenant_signer_evidence`, built again
  byte for byte before every use); `previous_evidence_sha256` the (i-1)-th's,
  empty for the first.
- `completed`: the last guest's evidence and its link again, and
  `final_sha256`.

Each guest's turn rests on the stage before it, read back exactly on Dual:
the first guest's on the mint (at **Send**), every other on the guest
before's `signed_i`. The turn is given once, in one transaction holding the
envelope (out, inside its deadline, every guest before signed and every one
after still waiting, the stage before the very action just read back), with
its invitation recorded in `dual_tenant_invitations`. No link is stored: its
token is derived again from the workspace secret and the row's nonce, and
only its SHA-256 is kept. The invitation is sent once by whichever run takes
it first; one that never reached the mail provider (`failed`) is tried
again, and one the provider did not confirm (`unknown`: AgentMail takes no
idempotency key) is shown on the agreement's page and never sent again,
rotated, or allowed to give anyone else a turn. Each signature is checked
again under the envelope's lock: the envelope's and the link's deadlines,
this guest's turn, and the order.

Earlier public version 2 records keep every field above, with `record_schema`
`signudoc-tenant-record-v2`, `snapshot_schema`
`signudoc-tenant-agreement-v2`, `policy` `owner-update-v2` and
`signer_count` (a number), one stage per action. Published only once the
completion is confirmed, and only as the exact chain.

Every step that writes, sends, releases, renews, clears or revokes anything
for an agreement first checks that its policy, its number of guests and its
draft's record version agree, and stops before doing anything when they do
not, or when the policy is one this version does not know. A release that
knows only `legacy` and `owner-update-v1` refuses an `owner-update-v2`
agreement in the same way when it writes or releases a stage; such a
release may still renew, clear or revoke its key from **Check now**, and an
unrecorded two-guest version 2 draft recorded by it becomes a version 1
record that this release then refuses.

### Parallel signing (templates saved as parallel)

A draft made from a template saved as **Parallel** is a record version 2
draft marked `envelopes.tenant_routing = 'parallel'`
(`20261118210000_dual_tenant_parallel_routing.sql`). It is recorded under
`owner-update-v2` exactly as any version 2 draft: the same template,
snapshot, stages (`issued`, `signed_1` … `signed_N`, `completed`), public
record and verifier. The roles' labels and places decide only whose fields
are whose (and the order Dual records the signatures in), never when anyone
signs. What differs:

- **Start agreement on Dual** freezes the routing in the private manifest
  (`"routing": "parallel"`), so the issued record's manifest digest commits
  to it. An ordered manifest names no routing: every manifest made before
  builds again byte for byte. Every step that writes, sends, releases,
  renews or retires anything also checks the draft's routing against the
  manifest's, and stops, as for an unknown policy, when they disagree.
- **Send**, after the same checks (the issued record read back exactly, the
  key made and proved), gives every guest their turn in the one transaction
  that sends the envelope, against the manifest compared again under its
  lock: each in their place, each resting on that same confirmed mint
  (`dual_tenant_invitations.routing = 'parallel'`, `predecessor_step` the
  mint, which the table checks). Then each invitation is sent once from the
  outbox, on its own, and Send reports each guest's outcome, never one
  delivery for all. One that never reached the mail provider (`failed`) is
  sent again by the worker or **Check now**, also after Dual has moved past
  the issued record; one the provider did not confirm (`unknown`) is never
  sent again by itself; neither holds back another guest's. The agreement's
  page shows each guest's invitation.
- What lets an invitation go out later is that durable receipt (the issued
  write confirmed, the confirmed stages a run from the first, one invitation
  per guest in their place resting on exactly that issued action), not Dual
  still showing the issued stage. Each send still checks, at that moment,
  that the envelope is out and inside its deadline and that the guest still
  holds exactly that link. No signature gives anyone a turn.
- **Signing**: any guest may sign first. Under the envelope's lock their
  turn is checked again: the envelope out and inside both deadlines, the
  routing the one recorded, every guest given their turn, and their
  invitation theirs, with the link they hold, resting on the confirmed
  issued action; their email code and consent as for any guest. Each fills
  in only their own fields, and is not shown what another guest entered.
  Whether a signature is the last one remaining is decided only under that
  lock: one that is not is stored and nothing is sealed; the last one,
  however close another's, seals the PDF once, from every guest's fields,
  the signers and the audit chain read under that same lock (the chain
  held until it commits). The same link submitted twice is taken once. A
  decline made while another guest's signature lands is refused, to be made
  again from a fresh page.
- **Dual** records the signatures in role order, through the same nonce,
  owner and read-back checks: `signed_i` is written once guest i and every
  guest before them in role order have signed, whenever each did. Each
  guest's private evidence (built as for an ordered guest, and committed to
  the manifest that names the routing) rests their turn on the issued
  action and begins it at Send (the ordered rule, that a turn begins with
  the signature before, is unchanged for every other agreement), keeps
  their true signing time, and links to the evidence of the guest before
  them in role order.

Nothing public says how an agreement's guests were invited.

### The agreement's key (durable authority, least privilege)

The writes after the sender has left (each signature, the completion) need
authority without the sender's session. At **Send**, with the sender
present, the app creates one Dual API key for the agreement:

- **one permission**: `ebus.actions` create. It cannot read or create
  templates, make keys, read the organization or delete anything; the
  template it acts under allows only `mint` and `update`. Reading back uses
  the public routes and needs no permission;
- **lifetime**: to the envelope's deadline plus 48 hours (at most Dual's
  year); Dual's gateway issues it for the test network;
- **sealed the moment Dual returns it** (AES-256-GCM, a subkey of the
  workspace key with a label of its own, bound to the envelope row, the
  organization and the key's id), never logged, shown or put in a URL;
- **read back** (`GET /api-keys?name=`): exactly this key, on the test network, with exactly
  that permission, ending when asked; otherwise it is revoked and nothing is
  sent;
- **proven** to act as the sender's account before the envelope goes out
  (prepare only);
- **cleared** here when the agreement completes, is declined or voided, or
  expires; **revoked** at Dual (`DELETE /api-keys/{id}`, which only its
  creator's session may do) the next time the sender is signed in, and it
  expires on its own anyway.

If the key cannot be used (it expired, or `DUAL_WORKSPACE_SECRET` changed so
it no longer opens), nothing is written and the next guest stays held; the
sender's **Check now** retires it and makes a new one.

If Dual definitely refuses the key's update for a stage (a 4xx other than
408, 429, or 409 with code 10), the stage is held: the worker, the cron and the page's polling
never send it again, and the page shows **Your action needed** with Dual's
status, code, request id and a reason label from an allowlist (Dual's own
message is never kept). The owner's **Check now** then submits exactly that
stage once with their own session: proved afresh as the custodial account and
organization the agreement was minted by, only while the object shows exactly
the stage before (custom and state hash), at the account's current action
number. If Dual refuses that too, the stage stays held for diagnosis.

## Release, through the gates the app already has

When the agreement is sent it is enrolled in `dual_human_enrollments`, in
the same transaction, so the existing gates hold it:

1. The first guest signs. The second guest's turn and invitation wait.
2. The app records `first_signed` with the agreement's key, reads it back
   exactly, and only then gives the second guest their turn.
3. The second guest signs; the install seals the PDF at once. The completion
   emails and both downloads wait.
4. `second_signed`, then `completed` (the sealed PDF's SHA-256), each read
   back. Then the downloads open, the completion emails go out once (the
   sender's copy goes to the address they had when sending, sealed with the
   agreement), the public record is published, and the key is cleared.

Before each update the object must show exactly the stage before, owned by
the sender's account; a changed object, a missing or failed action, a
different account, number, digest, template, or a broken chain of states
holds everything and is shown on the page. A stage counts only when its
action is settled (`completed`), not while it is `pending`. Under
`owner-update-v1` the object's whole public history is part of each of
these checks, and the stage is read back again before each release (see
The agreement's policy).

The agreement moves on right after each signature, whenever its page is
open, and from the worker (below).

## The public record and the verifier

New private agreements supply a holder receipt. The public lookup by reference returns HTTP 404 for them and the public registry omits them. A holder checks the receipt through `POST /api/dual-tenant/verify/holder`, which answers only whether its digest matches for that public object.

For earlier publicly registered agreements the app serves the record stored at release.

| Route                                       | What                                                                                                                                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/dual-tenant/verify/registry`      | `signudoc-tenant-registry-v1`: each completed agreement's reference, final SHA-256, organization id and day                                                                                            |
| `GET /api/dual-tenant/verify/{ref}`         | `signudoc-tenant-record-v1`: organization, owner account, template and its digest, object, each action with its number, digest and snapshot, final SHA-256, the install certificate's SHA-256; 404 until released |

No name, email address, title or document content is public. A record of an
`owner-update-v1` agreement also says `"policy": "owner-update-v1"`, and
each stage names its state change and the state hashes it went from and to.
A legacy agreement's record is exactly as before (no policy); one already
published is served as stored.

`/verify/tenant` (`public/verify/tenant`) checks a file on the device. The
seal check is the existing browser check (`public/verify/dual/lib/seal-check.js`):
one signature covering every byte, verified by the browser's own
cryptography, made by the certificate the record pins. The Dual check
(`record-check.js`) reads Dual's public routes itself and passes
only when the object is the one named, owned by the account named, holding
exactly the completed record of this file; the template allows one object,
mint and update only; and each of the four actions is the one named,
settled, taken by that account at the number named, committing to its
stage, and continuing from the one before. A record that is not settled yet
is "not verified yet", never a pass.

For the test recovery check, `record-check.js` pins the reference,
organization, owner, template, object and original mint. That exact template
must allow one object, already minted, with a private `mint` and an `update`
under Dual's default owner rule. The verifier reads the object's complete
public history and matches its four actions, nonces 1 to 4, state hashes and
owner. A permit, grant or transfer adds a change and fails the check. The
published template SHA-256 retains the template digest recorded at issuance.
That check is unchanged.

A record that says `"policy": "owner-update-v1"` is checked the same way
with no pin: the template exactly a private `mint` and an `update` with no
access of its own (in any order), one object and that made; the object's
nonce at 4; and its history exactly the four actions, each also the state
change the record names, moving the object on from the nonce before. A
history that lists fewer, each of them right, is "not verified yet". A
record naming any other policy fails. The page reads only Dual's
public object, template, action-log and object-history routes.

What the public check cannot show on its own: Dual's public routes prove
which **account** owns the object and took each action, not which
organization that account belongs to. The organization id is what that
account wrote into every snapshot, and the app proved the account's
ownership of that organization (`GET /organizations/{id}`, `myrole`) before
each write it made.

## Settings

| Name                        | Default | Notes                                                                                                         |
| --------------------------- | ------- | ------------------------------------------------------------------------------------------------------------- |
| `DUAL_WORKSPACES`           | on      | Tenant sending is part of workspaces; off hides it and every route answers 404.                              |
| `DUAL_WORKSPACE_SECRET`     | derived | Also keys the sealed agreement keys. Changing it makes them unusable until each sender renews (Check now).   |
| `DUAL_TENANT_WORKER_SECRET` | unset   | Bearer for `/api/internal/dual-tenant` from a scheduler of your own; `CRON_SECRET` works too. Closed without. |
| `DUAL_TENANT_CRON`          | unset   | `1` adds a Vercel cron job every five minutes for the worker (needs a plan that allows it).                   |

`npm run db:migrate` (with the build on Vercel) applies
`20261118130000_dual_tenant_sending.sql`: `envelopes.user_id` becomes
nullable with a new `workspace_id` (exactly one of the two is set), and the
tables `dual_tenant_agreements` and `dual_tenant_writes`. Apply it before
running this version: the signing and download queries read the new column.

`20261118150000_dual_tenant_policy.sql` adds `dual_tenant_agreements.policy`
(default `legacy`). It is additive: no row, template or object is changed.
Apply it before running this version, which reads the column; the release
before ignores it, so rolling back needs nothing.

`20261118170000_dual_tenant_agreement_templates.sql` adds the table
`dual_tenant_agreement_templates` (deleted with its workspace). It is
additive: no existing table changes, and local accounts' `templates` are
untouched. Until it is applied, the template pages and routes say so (503)
and everything else works as before; the release before ignores it.

`20261118200000_dual_tenant_template_record_version.sql` adds
`dual_tenant_agreement_templates.tenant_record_version`, default 1, so every
template saved before stays a two-role version 1 template (one an older
build saved from a two-guest version 2 agreement included), checked to be
1 or 2; and replaces the check that `roles` holds exactly two with one by
version: two for 1, 1 to 10 for 2. It is additive: no template's roles,
fields or PDF change. Until it is applied, the template pages and routes say
so (503). The release before ignores the column: it lists every template,
makes two-guest version 1 drafts from two-role ones, and refuses the rest.

`20261118210000_dual_tenant_parallel_routing.sql` adds
`dual_tenant_agreement_templates.routing`, `envelopes.tenant_routing` and
`dual_tenant_invitations.routing`, each `ordered` by default, so every
template, draft, agreement and invitation made before stays ordered. The
tables check that `parallel` is only a version 2 template, a workspace's
version 2 envelope, and an invitation whose turn rests on the mint; ordered
invitations keep the check they had (the mint for the first guest,
`signed_(i-1)` for every other). It is additive: no row, manifest, object or
published record changes. Until it is applied everything reads as ordered
and works as before, and saving or using a parallel template says so (503).

Rolling back to a release before this one: it ignores these columns. It
lists a parallel template as an ordered one and makes ordered drafts from
it, and records an unrecorded parallel draft as ordered (a manifest with no
routing), which this release then refuses as drifted. For a parallel
agreement already recorded, its manifest check (which knows no routing)
refuses Send and every stage, and it takes no signature on one of two or
more guests (its order check fails for every guest); it may still send an
invitation that was due. Nothing is recorded wrongly, but parallel
agreements in flight wait for this release to come back, so let them finish
before rolling back.

Tenant envelopes are not sent in Part 11 mode and get no automatic
reminders. The install's own retention period (Settings) applies only to
local accounts' envelopes.

### Workspace document retention

Workspace owners can choose a period or keep agreements indefinitely on
**Retention**. The app records each confirmed policy revision on one separate
Dual object owned by the workspace. Existing workspaces keep
agreements indefinitely until the owner sets a policy. A new period allows
expiry once the time since sealing has passed and at least 30 days have
elapsed since the policy change.

Before expiring a completed agreement, the job streams the sealed file
and rechecks its digest and original public proof against Dual. It then
reads back the current policy action, template, object and history.
Unconfirmed policies, unfetched or inconsistent proofs, unsettled sends
and outstanding agreement authority keep the agreement in the workspace.

The job archives the exact published record and the policy action that
authorized expiry in the same transaction that deletes private agreement
rows. It queues private file deletion and retries failed file removals.
A previously downloaded sealed PDF still verifies at its original public
link. Backed-up copies follow the separate backup retention window. After
the first expiry, keep a release that can serve archived records available
for rollback.

## Testing without Dual

`src/lib/dual-workspace/stand-in.ts` now also answers templates, API keys
(with permissions, a key acting as its creator), prepare and execute with
action numbers and fees, the public reads, and a configurable delay before
actions settle. It keeps each object's history (`state-changes`, with a
configurable lag), refuses an update under an explicit `private` access as
the live test network did (`refuseExplicitPrivateUpdate`), follows the owner rule
otherwise, and can grant a permit or transfer an object as its owner
account would. `src/lib/dual-tenant/dual-tenant.test.ts` and
`ledger-reconciliation.test.ts` (`npm test`) and
`src/lib/dual-tenant/dual-tenant.dbtest.ts` (`npm run test:db`) run the
whole flow, two agreements back to back from one workspace, lost answers,
permits and transfers racing each step, stale workers, legacy rows,
isolation and the key's life with it; nothing reaches the network.
`src/lib/dual-tenant/templates.dbtest.ts` (`npm run test:db`) keeps an
agreement as a template and starts it again for two new guests (the same
PDF bytes and SHA-256, roles, places, choices, required flags and radio
group, with no Dual call and no email until **Start agreement on Dual** and **Send**), from
a draft and a stand-in signed agreement; refuses another workspace, an
unusable layout and a missing or altered PDF; keeps the sender's own name
and labels as entered; proves a failed use leaves nothing; settles a save
whose transaction fails (commit answer lost, refused, read-back failing);
and calls the routes themselves from another site and without a session.
It also shows that a template saved before record versions (one kept by
the release before from a two-guest version 2 agreement included) stays
version 1 and makes a two-guest version 1 draft of the same PDF and layout;
keeps version 2 agreements of one, two, three and ten guests as templates
of as many roles that make version 2 drafts in order; carries three roles'
own fields, choices, radio group and required flags to three new guests,
records the draft under `owner-update-v2`, and has the three sign in turn,
sealed against its own record, with another workspace seeing none of it;
and refuses a wrong number of guests before the template's PDF is read, an
unknown version, roles that do not fit it (with the table's checks and,
inside a rolled-back transaction, without them), a role twice, a role
without a label and a field of no role, and a layout `createTenantDraft`
cannot match to its guests one to one, with no draft, PDF, Dual call or
email.

For parallel signing, the same file keeps a three-role agreement as a
parallel template (refusing a routing it does not know before anything is
kept) beside an ordered one saved as before; uses it for three new guests
with the same PDF and fields; records it with the routing in its manifest;
sends it, every guest invited once, each turn resting on the one issued
action, before anyone signs; has the last guest in role order sign first
(the same link pressed twice taken once) with nothing sealed or recorded
on Dual; has the other two sign at the same moment, so that exactly one
seals, with every guest's fields in the one sealed PDF and the three
signatures in its certificate; and then shows the five stages recorded
once each in role order at rising numbers, each guest's evidence on the
issued action and linked in role order (the third keeping their earlier
signature), the public record of any version 2 agreement, and nothing sent
twice on later runs. The ordered template's draft still invites only its
first guest, and the next once Dual has the signature before.
`variable-signers.dbtest.ts` sends a parallel agreement whose first
invitation goes out, second never reaches the mail provider and third's
answer is lost: the second is sent again once mail works, after Dual has
moved past the issued record; the third is never sent again and its link
signs; a turn no longer resting on the issued record is refused under the
signing lock; and no stage or invitation is made twice.

## What to confirm on the live test network

- That a custodial owner's mint with no `to` gives the object to the
  sender's own address and logs that address as the action's `account`
  (the pilot's Console mint logged the minter's address there).
- That `POST /ebus/prepare` echoes a `mint` and an `update` byte for byte
  (it did for the pilot's updates), and that a key with only
  `ebus.actions` create may prepare and execute an `update` on its creator's
  object under a template whose `update` is `private`. The live test network (release
  b0f3a03): the key prepared the update at the owner's number, and execute
  answered HTTP 400; the reason was not kept then. The held stage's label and
  request id now record it.
- That `GET /api-keys?name=` lists a key's `platform` as `sandbox`, and that
  `DELETE /api-keys/{id}` works with the creator's session through the
  test gateway.
- That `GET /public/action-logs` filters by `account` and `object_id` as the
  SDK documents, for settling a lost answer.
- For `owner-update-v1`: that `GET /templates/{id}` (the sender's own view)
  states the actions exactly as created, as the public view did for the QA
  template; that `GET /public/objects/{id}` states the object's `nonce`; and
  that each `state-changes` row's `id` is the `state_change_id` its action's
  log names (the pilot's verifier accepted rows without an id; this check
  requires it).

## Guest signing certificates

When eID Easy is configured, the workspace composer offers **Require each guest to sign with a certificate in their own name**. This option supports ordered agreements with one to ten guests. Each guest confirms their email, consents, fills their fields and approves the signature at eID Easy. SignuDoc retrieves the detached CMS directly from the provider and checks its signature, PDF revision digest, certificate validity and invited name. Each guest signs the previous revision. The installation appends its own seal over the finished PDF.

Record freezes the policy `eideasy-certificate-v1` into the private manifest and into the public issuance. Each later stage carries it forward. Only salted evidence digests and the policy label appear publicly. The PDF holder can use the tenant verifier to check each guest's revision and the final installation seal on their device. The original single-seal verifier remains available for agreements signed by email code alone.

A provider outage during download leaves the same document and session available for readback until the signing session expires. The app advances the guest's stage only after a successful provider response and local cryptographic checks. The browser verifies RSA PKCS#1 v1.5 CAdES signatures with SHA-256, SHA-384 or SHA-512. It also verifies ML-DSA-65 installation seals with SHA-512. The guest certificate provider determines the signature scheme each guest uses. Unsupported signatures hold the agreement. Certificate trust-list qualification, revocation and a legally qualified signature level require separate issuer validation. The provider's requested timestamp baseline is a preference.

For a provider-backed test run, configure the installation with a staging client ID and secret, the registered signing return URL under `APP_URL`, and `EIDEASY_API_URL=https://test.eideasy.com`. The official Smart-ID guide publishes an automatically approving Estonian test identity called Ok Testnumber. Use the certificate holder's name when inviting the test guest. The local integration suite instead uses a local test CA, eID Easy HTTP stand-in, email capture and a Dual stand-in. [Detached PDF signing flow](https://docs.eideasy.com/electronic-signatures/api-flow-with-file-hashes-pdf) · [Signing page and return URL](https://docs.eideasy.com/electronic-signatures/eideasy-signing-page-flow) · [Smart-ID test identity](https://docs.eideasy.com/guide/test-user/smartid.html)

## Recover an archived agreement

The workspace owner can start **Sealed PDF archive** on a completed agreement. SignuDoc confirms the original completion, encrypts the sealed PDF with a distinct key, and checks both the private Dual Storage copy and the encrypted IPFS copy before recording a one-year term on the workspace’s selected Dual network. Dual's 10 MiB limit on the encoded asset allows a sealed PDF of up to about 7.5 MiB.

Download the recovery kit and keep it private. Its key opens only that PDF. From the SignuDoc checkout with its dependencies installed, run this command with an independently available IPFS gateway. The recovered PDF is written only after the archive, agreement and PDF seal pass verification.

```sh
node scripts/recover-dual-archive.ts \
  --kit recovery.json --out recovered.pdf --gateway https://ipfs.io
```

Use `--rpc http://127.0.0.1:5001` for a local Kubo node, or `--asset ciphertext.json` for a previously retrieved IPFS asset. The owner can save the verified IPFS bytes with **Download encrypted copy** to keep a local copy or replicate them. The procedure uses public reads on the archive’s recorded Dual network with the locally held key and ciphertext. Renewing extends the term on the same Dual archive record. The test network charges test credits. Mainnet charges real funds. Provider retention terms are governed by the storage provider.

On Mainnet, select **Review Mainnet fees** before **Authorize Mainnet fees and continue**. This separate owner consent binds the organization, selected sealed PDF and completion, manifest, key custody, encrypted owner-held asset when applicable, archive revision, preceding action, storage providers and retention term. It covers at most two Dual storage copies, one native template and one archive action; browser-held encryption also names one private staging upload. Prices are not quoted by this interface. Renewal requires signed confirmations from every configured operator and a fresh owner review for that exact term. Agreement signing approval alone cannot authorize archive or renewal charges.

For owner-held keys, save the key locally and select it before reviewing fees. The staging provider receives only the exact reviewed encrypted asset path after authorization. **Continue archive** resumes the saved consent and journal: an uncertain upload is located by its exact name; it is never blindly uploaded again. It cannot authorize another revision.

New Mainnet archive receipts and storage renewal targets explicitly include `network: "mainnet"`. Historical receipts with no network field remain on the test network, preserving their original hashes and recovery evidence. Recovery rejects disagreement between the archive network, agreement origin and saved evidence origin before fetching public records. No workspace credential is included in evidence or recovery requests.

### Recover using a saved Dual record

While Dual is accessible, download **Verification evidence** from the archive, along with the recovery kit and encrypted copy for the same archive revision. Save the displayed SHA-256 in a trusted place separately from the files. The evidence contains public Dual responses. The key stays in the recovery kit.

The recovery command can also capture evidence after checking the actual PDF seal against live Dual, using `--export-evidence evidence.json` in place of `--out`. It prints the exact fingerprint for you to retain.

```sh
node scripts/recover-dual-archive.ts \
  --kit recovery.json --asset ciphertext.json --out recovered.pdf \
  --evidence evidence.json --evidence-sha256 "$TRUSTED_EVIDENCE_SHA256"
```

With a local encrypted copy, the recovery uses no network. It checks the saved record, ciphertext and PDF seal and reports the time the record was captured. Treat the fingerprint as a trust input from the original capture. For the latest status, run the verifier with live Dual reads. A saved capture establishes the record observed at download time. Independently anchored settlement requires the corresponding chain proof.

### Replicate the encrypted archive

Download the target from **Prepare renewal**. An operator can import the original ciphertext-only CAR into a separately controlled Kubo repository. This action checks the content and recursive pin, and leaves the recorded archive term and workspace balance unchanged.

```sh
node scripts/replicate-archive-storage.ts --target renewal.json \
  --car archive.car --rpc http://127.0.0.1:5001
```

Use `--source-rpc` with an authorized Kubo API as the source when the original root is already available on another node. The replica check requires a verified original root, its exact encrypted file and an exact digest readback. Use a private connection to operator RPCs. The operator's retention commitment is a separate signed confirmation.

### Confirm a storage renewal

Set `DUAL_ARCHIVE_STORAGE_OPERATORS` on the server to the IDs and Ed25519 public keys of two to eight storage operators. Each entry has `id` and `publicKey`, where the key is the unpadded base64url encoding of the 32-byte public key. Keep the private keys with their respective operators.

The workspace owner downloads the exact request from **Prepare renewal**. Each operator first agrees to retain the encrypted archive through the requested date. With the exact CID recursively pinned in their Kubo repository, the operator can produce a signed confirmation:

```sh
node scripts/confirm-archive-storage.ts --target renewal.json \
  --operator operator-id --rpc http://127.0.0.1:5001 \
  --key operator-ed25519.pem > confirmation.json
```

The owner selects one confirmation file from each operator. SignuDoc verifies every signature and the exact archive revision, ciphertext digest, CID and date before preparing the Dual action. The action commits to those confirmations and the two original storage references. The agreement shows the confirmed operators, date and test network fee after readback. Older kits use the same ciphertext and their own historical Dual receipt.

### Require wallet consent for a new agreement

In the workspace agreement composer, choose wallet consent and enter the wallet address for each guest. Each guest verifies their email, reviews the PDF and answers, and approves a typed message in their browser wallet. A guest uses the same wallet for the life of the invitation.

Dual issuance commits to the PDF, fields and ordered wallet assignments in the private manifest. The wallet message binds that manifest, the exact issuance action and object, the answers, signer position, invitation and expiry. SignuDoc verifies the signature under the signing lock and saves its receipt with the signer’s evidence. Its hash travels in the existing Dual signature stage. The next invitation and final download wait for Dual confirmation.

Use the direct composer for wallets on an ordered agreement. To change an assigned wallet after issue, withdraw the agreement and create a new draft with the intended wallet assignments. Reusable layouts and certificate signing have their own setup paths.
