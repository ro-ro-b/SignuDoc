# SignuDoc workspaces

New users choose **Create a workspace** or **Join a workspace**. To create
one, name the workspace, enter a work email and confirm the emailed code.
An owner can choose a Dual Console password at this step. SignuDoc uses
email codes for subsequent sign-ins.
SignuDoc opens Agreements after it verifies that the new Dual organisation
belongs to the user.

Workspace owners can invite people from Team. Invitees paste the link from
their email into Join a workspace. When Dual confirms the membership,
SignuDoc opens the existing workspace with access to view agreements,
templates and signed PDFs. Returning users sign in with an emailed code.

Workspaces are on by default and need no new secret. Nothing about them is a
local account: a workspace session is not a Better Auth session, never
touches `public."user"`, and is never matched to a local account by email.
Its only role is the workspace one (owner or member), proved with Dual. The
install's operator, its existing sign-in, signers and the reserved Dual
agreement (`docs/dual-hosted.md`) are unchanged.

## What a sender sees

| Page                       | What it does                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                        | **Create a workspace** and **Join a workspace**, side by side; **Sign in** for returning people. Someone signed in locally goes to `/dashboard`; someone in a workspace goes to `/workspace`. |
| `/workspace/start`         | Create: workspace name and email (with consent), then the emailed code and **Verify and create workspace**. `?mode=join`: paste the invitation link, press **Join workspace**. `?mode=sign-in`: email, code; a person with several owned or joined workspaces picks one by name. Resumes after a refresh or restart. |
| `/workspace/team`          | Owner only: the organization's members as Dual lists them, invitations sent from here, and **Invite** (email, member role, the person's agreement to be emailed).     |
| `/workspace`               | The workspace dashboard shows agreement counts, recent drafts and signed copies, and work that needs attention. Owners also see the organization’s creation date, test credit balance and recent activity from Dual. A new sender can prepare their first agreement or sign the sample quote. The dashboard also explains Dual verification and optional IPFS recovery.                                                            |
| `/workspace/overview`      | Under **More → Overview**, the owner can check organization settings, the test credit balance, faucet status and activity. |
| `/workspace/agreements`    | Send a PDF to one to ten guests in turn, recorded on this organization's own Dual object (`docs/dual-tenant-sending.md`). **Agreement templates** (`/workspace/agreements/templates`) start one again for new guests, one per role in role order; a template saved as **Parallel** invites them all at Send, to sign in any order. |
| `/workspace/funding`       | Mainnet owners can review a USD quote and add funds by card. Sandbox owners can claim test credits and check their claim history.                                                                            |
| `/workspace/activity`      | Action logs, newest 25.                                                                                                                                               |
| `/workspace/objects`       | Objects, newest 25.                                                                                                                                                   |
| `/workspace/templates`     | The organization's Dual templates, newest 25 (not agreement templates).                                                                                               |
| **Open Dual Console** (account menu) | Opens the owner's organization at `https://console.dual.network/{organization_id}` in a new tab. Use the workspace email and Dual password, or the Google account already linked to that Dual account. |
| `/workspace/console-access` | Owners who used email codes or forgot their password choose **Email me a setup link**, set their password on Dual’s page, then return to **Open Dual Console**. The same screen links to Dual’s public password recovery page. |

`/signup` (when this install takes no new local accounts) offers Create and
Join the same way, and `/login` links to workspace sign-in. The header names the active network. Balances use its currency, exactly (18
decimals, integer arithmetic, never rounded). A member sees Agreements only
(their list, details, documents, sealed PDFs, certificates and agreement
templates); the overview, funding, activity, objects, Dual templates, Team,
Dual Console and every button that changes something are the owner's.

## Add funds by card on Mainnet

Open **Funding** in your workspace, choose a US dollar amount between $10 and $1,000 and review the quote. Check the organisation, card amount, service fee, Dual credits and expiry. Continue to Stripe to enter your card details. After checkout, return to the SignuDoc tab to check the status of that top-up and refresh the organisation’s balance.

## The Dual contract it uses

Identity uses `https://api.dual.network`. The installation pins workspace actions to either
`https://api-sandbox.dual.network` or `https://api.dual.network`. The owner can select
**Mainnet** in the header from a test workspace to read the same organization’s
verified Mainnet balance and activity. **Review Mainnet fees** on a saved draft shows
its document fingerprint, signers and expected actions. Opening the review is free.
The PDF’s face value is separate from Dual’s network fees.

For live signing, open the Mainnet inbox, sign in with the same Dual identity, and
connect the organization you own. Create your draft there. Before recording, the
owner reviews the current draft and explicitly authorizes its network actions. A
standard agreement has one issuance, one update per signature and one completion.
Dual determines the fees. Sending invitations is a separate action.

### Install a Mainnet workspace

Deploy a separate SignuDoc instance with `DUAL_WORKSPACE_NETWORK=mainnet`, its own
`APP_URL`, a fresh database, empty private file store and dedicated
`DUAL_WORKSPACE_SECRET` of at least 32 characters. The migration binds the database
and store as a pair. Set `SIGNUDOC_MAINNET_APP_URL` on the test deployment and
`SIGNUDOC_SANDBOX_APP_URL` on Mainnet for the switcher. Set up the install’s email
provider and enable `SIGNUDOC_MAINNET_DELIVERY=on` when invitations are ready.
A private pilot can set `SIGNUDOC_MAINNET_PILOT_ORG_ID` to the invited organization’s
Dual ID. That deployment opens directly at Dual sign-in and uses the verified organization owner as sender. Standard agreements use ordered email-code signing and private receipts.
The public verifier checks the PDF against the gateway identified by its receipt.
The three public app deployments set `SIGNUDOC_MAINNET_PUBLIC_WORKSPACES=1` to
allow email-verified workspace creation. The pilot organization setting still
controls Mainnet agreement delivery and operator setup.
If Dual omits the owner ID from an existing Mainnet organization, SignuDoc uses
the exact wallet’s accepted owner membership to list it. Connecting requires
a fresh read of the same verified wallet, organization, domain and scoped
owner role before SignuDoc saves the workspace.

| Step                  | Calls                                                                                                                                                                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign up               | `POST /organizations/wallets` sends the email and an optional password chosen by the owner. Dual sends the confirmation code. An existing account receives a 409 and continues through code sign-in. [Dual account registration](https://www.dual.org/docs/api/reference/organizations/RegisterOrganizationWallet) |
| Console password setup | On the owner's request, SignuDoc reads `GET /wallets/me` and `GET /organizations/{id}` to check the current owner and verified address. It sends one `POST /auth/password {email}` in the network scope. Dual delivers the link and checks its one-time token when the owner chooses a password on its page. [Dual password requests](https://www.dual.org/docs/api/reference/wallets/ResetPassword) |
| Verify (on the click) | `POST /auth/verify {email, code}`, `POST /auth/refresh-token`, `GET /wallets/me` must say `email_verified`; for a new sign-up, Create and Activate follow in the same request. `POST /auth/verification-code` resends and never creates. |
| Create (on a click)   | `GET /wallets/me`, `GET /organizations?role_name=owner`, then `POST /organizations {fqdn, name}` once. Inside Verify and create for a new sign-up; otherwise the **Create organization** button.                                         |
| Activate              | `GET /organizations` (owner, domain), `POST /organizations/switch {id}`, then as the switched session `GET /wallets/me` and `GET /organizations/{id}`.                                                                                   |
| Sign in               | `POST /auth/otp {email}`, `POST /auth/login {email, otp}`; the workspace is found by Dual account id, then activated as above. A new sign-up's fallback goes on to Create on its click.                                                  |
| Console               | `GET /organizations/{id}`, `GET /organizations/{id}/myrole` (identity); `GET /organizations/{id}/balance`, `GET /organizations/{id}/faucet`, `GET /ebus/action-logs`, `GET /objects`, `GET /templates` (test network).                        |
| Fund                  | `POST /organizations/{id}/faucet` on the test network, no body, once, after the person confirms network, organization and amount.                                                                                                                 |
| Invite (owner)        | `GET /organizations/{id}/myrole` (must allow `organizations.members` create) and `GET /organizations/{id}` (members), then `POST /organizations/{id}/members {email, role_name: "member"}` once. Dual emails the link.                   |
| Join                  | `GET /organizations/{id}/invite?member_id&token` once, no credential, from the pasted link's parts; then with the returned token `GET /wallets/me`, `GET /organizations/{id}` and `GET /organizations/{id}/myrole`.                    |
| Sign in (member)      | Also checked for existing workspace owners: `GET /organizations?role_name=member` (25 a page), active workspaces here by exact organization id, then `POST /organizations/switch` and the same three reads as Join.                     |
| Each member request   | `GET /organizations/{id}` and `GET /organizations/{id}/myrole` with the member's own token (one refresh on a 401).                                                                                                                       |
| Sign out              | `POST /auth/logout` with the refresh token.                                                                                                                                                                                              |

### Rules it keeps

- **Nothing is created without the person's own click.** The sign-up form's
  consent is stored with the name, sealed in the session; the **Verify and
  create workspace** click uses it once and it is cleared whatever happens.
  If Dual's confirmation code does not arrive, **Confirm with a sign-in code
  instead** carries that consent to a one-time sign-in code for the same
  address, and its **Verify and create workspace** click does the same, for
  the account the sign-up registered only (checked by Dual account id).
  Sending a new code, refreshing or resuming never creates, and an ordinary
  sign-in never does. Anyone without that stored consent (a returning
  sign-in, an email that already had an account, a first try that Dual turned
  away) gets the Create step and its **Create organization** button, with the
  name editable. If Dual turns the creation away (429, a refusal,
  unavailable) the email stays verified and the Create step says why; an
  uncertain answer is checked by reading, never sent again.
- **An organization is used only when this app can prove it asked for it.**
  The domain (`fqdn`) is generated here (`<name>-<8 hex>.<suffix>`) and stored
  before `POST /organizations`. After a lost answer or a 409, the organization
  this account owns with that domain is the one; anything else the account
  owns was made elsewhere and is never taken over ("This account already has
  an organization", with Dual Console and "Use a different email").
- **Nothing is created twice.** One creation at a time per account (a
  database claim before the request); an uncertain answer is settled by
  reading the memberships, never by sending again. If Dual has no record of
  it, the person may press Create again, with the same domain.
- **No funding without a click, and never twice.** The claim is recorded as
  dispatched before its single POST; one open claim per workspace (a unique
  index), so two tabs cannot both send. Before sending: the faucet must offer
  exactly the amount confirmed, and a claim this workspace already had
  credited inside its seven days is refused here. Afterwards the faucet and
  the balance are read back. A lost answer is settled from the faucet's
  `next_claim_at` ("Check with Dual" only reads). Dual's own answer and the
  read-back balance are both shown when they differ.
- **Honest sections.** Dual answers 401 for "not allowed" as well as for an
  expired token, so after one refresh a second 401 shows as "Your role in this
  organization cannot see …". `GET /organizations/{id}/myrole` drives the
  "What your role allows" list and whether Claim is offered.

## Teammates

- **The same workspace, never a new one.** A member's session points at the
  owner's workspace row; the row, its owner account and address, its
  organization, its agreements' keys and the owner rule never change. The
  member's own Dual account is theirs (`dual_workspace_sessions.wallet_id`,
  `role = 'member'`); the owner's token is never used for them.
- **Membership is Dual's to say, on every request.** A member is let in only
  while `GET /organizations/{id}/myrole`, with their own token scoped to
  exactly that organization, answers `member`, and `GET /organizations/{id}`
  shows the same organization and owner and, when it lists members, this
  account as an accepted `member`. A refusal (removed, another role, a dead
  session) ends the session; Dual being unreachable shows nothing but keeps
  it. Nothing here grants access on its own, and no id from the browser is
  ever enough.
- **Only the owner changes anything.** Every write, upload, the fields
  editor, the console's Dual reads, funding and Team check for the owner
  (`requireActiveWorkspace`); agreement reads take the owner or a proved
  member (`requireWorkspaceViewer`).
- **The invitation link is used once, by the person's click.** It is pasted
  into `/workspace/start?mode=join`, never opened on its own, never put in
  an address, never kept or logged. SignuDoc reads the invitation details
  from `https://console.dual.network/invite` links sent by email or the
  equivalent API invitation URL and submits them to Dual's fixed
  acceptance endpoint. The workspace must already be active here. A digest
  of the organisation ID, member ID and token is recorded before the
  request (`dual_workspace_joins`). Used, refused and unconfirmed links
  cannot be submitted again. After an unclear or previously used link,
  the invitee can sign in to any workspace they already joined.
- **Invitations are sent once.** Owner and `organizations.members` create,
  the member role only, the person's agreement to be emailed. An address
  Dual already lists (invited or joined) is not invited again. Each
  invitation is recorded as dispatched before its POST
  (`dual_workspace_invites`, one open per address); an unclear answer is
  read back at once and on the next click, never re-sent. "Sent" means Dual
  accepted it, not that it was delivered.
- **Signing in.** A sole owned workspace opens directly. An owner who also
  joined another active workspace chooses which to open, as a member of several
  workspaces does. Choices are matched to Dual by exact organization id and
  sealed in the session; the browser submits only a list position. The pick is
  listed again before switching, then its exact account, organization and role
  are read back before the session becomes active. A member choice never gets
  owner authority. Creating and joining stay separate clicks.

## Sessions and secrets

- The browser holds one cookie: `__Host-signudoc-dual` (`signudoc-dual` on a
  localhost build), random, `HttpOnly`, `SameSite=Strict`, `Secure`, `Path=/`.
  Only its SHA-256 is stored.
- Dual's access and refresh tokens and the email are sealed in
  `dual_workspace_sessions.sealed` with AES-256-GCM, bound to the row. The key
  is HKDF-SHA256 from `DUAL_WORKSPACE_SECRET` when set, otherwise from the
  app's auth secret with a label of its own. No Dual token reaches the
  browser, a URL, a page or a log line.
- Access tokens are refreshed a minute before their `exp` (never trusted past
  20 minutes). One refresh at a time per session (a lease on the row), because
  Dual's refresh tokens work once; a refresh whose answer is lost ends the
  session rather than risk the token twice. A refused refresh ends the session
  and clears the cookie.
- Server-side expiry: 15 minutes after asking for a sign-in code, 24 hours to
  finish signing up, 7 days at most once signed in, 12 hours idle.
- State-changing routes are JSON only, must come from this site's own origin,
  and are rate limited per address and per session or email (stored hashed).
  Sign-up, sign-in codes, resends and Console password setup are on the BotID list.

## Settings

| Name                          | Default                                          | Notes                                                                                   |
| ----------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------- |
| `DUAL_WORKSPACES`             | on                                               | `off` hides every entry point and makes `/api/workspace/*` answer 404.                  |
| `DUAL_WORKSPACE_SECRET`       | derived from `BETTER_AUTH_SECRET`                | Optional dedicated key, 32+ characters. Changing it signs every workspace out.          |
| `DUAL_WORKSPACE_FQDN_SUFFIX`  | the app's own host (`APP_URL` or Vercel's)       | The domain new organizations hang off.                                                  |
| `DUAL_CONSOLE_ORG_URL`        | `https://console.dual.network/{organization_id}` | Must be https on dual.network and contain `{organization_id}`.                          |
| `DUAL_WORKSPACE_STAND_IN_URL` | unset                                            | Only for a build run on this machine (APP_URL on localhost): a local stand-in for Dual. |

`npm run db:migrate` (with the build on Vercel) adds `dual_workspaces`,
`dual_workspace_sessions` and `dual_workspace_faucet_claims`, and for
teammates `dual_workspace_sessions.role`, `dual_workspace_invites` and
`dual_workspace_joins`.

## Testing without Dual

`src/lib/dual-workspace/stand-in.ts` answers as Dual does for every call
above, with failure injection before or after processing. The unit tests
(`npm test`) and `src/lib/dual-workspace/dual-workspace.dbtest.ts`
(`npm run test:db`) use it; nothing in them reaches the network.

For a browser run on this machine:

```sh
node e2e/support/dual-stand-in.ts            # Dual on http://127.0.0.1:3199
APP_URL=http://localhost:3100 DUAL_WORKSPACE_STAND_IN_URL=http://127.0.0.1:3199 npx next dev --port 3100
# the codes and invitation links "Dual" sent: GET http://127.0.0.1:3199/outbox?email=<address>
```

The stand-in emails the same `https://console.dual.network/invite` link
format as Dual. The app sends the invitation details to the stand-in.
`src/lib/dual-workspace/members.dbtest.ts` covers inviting, joining,
replayed, wrong and unclear links, members signing back in, picking between
workspaces, removed members, and owner-only writes.

## Sending from a workspace

**Agreements** in the console sends one PDF to one to ten guests in signing
order and records every step on the workspace's own Dual object.
See `docs/dual-tenant-sending.md`. An envelope belongs to exactly one local
account or one workspace (`envelopes.workspace_id`), never both, so neither
can see the other's. The operator's reserved agreement (`DUAL_HOSTED`) is
unchanged.

## Not done here (handoff)

- **Assumptions to confirm against live Dual** (the contract does not pin
  them): that the confirmation email from `POST /organizations/wallets`
  carries a code for `/auth/verify` (if not, "Confirm with a sign-in code
  instead" finishes the step in the same one click, since OTP sign-in
  confirms the address); which
  `fqdn` values `POST /organizations` accepts; that templates, objects and
  action logs are read per platform on the test gateway.
- **Teammate assumptions to confirm against live Dual:** that the access
  token `ConfirmInvite` returns is scoped to the invitation's organization
  (if not, Join fails closed and the person signs in, which switches in);
  that its tokens refresh like a sign-in's; that `GET /organizations` with
  `role_name=member` lists only accepted memberships; that a removed member's
  token is refused for the organization; which characters invitation tokens
  use (accepted here: `A–Z a–z 0–9 . _ ~ + / = -`, 16 to 1,024). A token
  naming an organization (`organization_id`, `org_id`) must name this one.
- An owner who is also an accepted member of another active workspace chooses
  which workspace to open after sign-in. The choices are sealed in the session;
  the pick rechecks Dual's list and then the exact account, organization and
  role before access is granted. A sole owned workspace still opens directly.
  Removing a member happens in Dual Console; the member loses access on their
  next request.
- Browser acceptance against the test deployment, with the approved inbox.

## SK Smart-ID Demo certificate signing

The demo is off by default. Set `SIGNUDOC_SMART_ID_DEMO_WORKSPACE_ID` on the test deployment to the exact internal ID of one approved test workspace. The setting takes a single `ws_` ID followed by 24 lowercase hexadecimal digits. The guest page and polling endpoint are available only when this setting is valid. In that workspace, create an ordered agreement with one guest named **OK TEST** and an inbox the test operator controls. Select **SK Smart-ID Demo**, record the agreement, send it and complete the guest's usual email verification and consent.

The service uses SK’s public demo relying party and the notification responder for `PNOEE-40504040001-DEM2-Q`. The guest sees SK’s four-digit verification code during signing. The Demo API must accept the documented `sha256WithRSAEncryption` algorithm, which SK marks deprecated. The installed trust pins require SK’s 2024E demo issuing CA and 2021E demo root. [SK demo environment](https://sk-eid.github.io/smart-id-documentation/environments.html) · [Test accounts](https://sk-eid.github.io/smart-id-documentation/test_accounts.html) · [API specification](https://sk-eid.github.io/smart-id-documentation/_/static/RP-API_V3.yml)

The server needs access to `https://sid.demo.sk.ee/smart-id-rp/v3/` and the two OCSP responders, `http://aia.demo.sk.ee/eidq2024e` for the signer and `http://demo.sk.ee/ocsp` for its issuer. Both must return a fresh signed good status for the exact certificate. An unavailable status holds completion for review. A completed test keeps the two provider session IDs in the private audit. Verify the final PDF and its signed and completed Dual actions to establish live acceptance. [Response verification](https://sk-eid.github.io/smart-id-documentation/rp-api/response_verification.html) · [Demo OCSP availability](https://sk-eid.github.io/smart-id-documentation/demo.html)

SK’s automated responder signs for a fictional identity. Limit the hosted exercise to a test PDF and the approved operator-controlled inbox. The browser checks for up to 45 seconds per visit. **Check saved session** checks the existing attempt within its original two-minute deadline. If SK may have accepted a request and the app has no returned session ID, leave the agreement pending for review. A successful demo establishes the test signing flow for that fictional guest.
