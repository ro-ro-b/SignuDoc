# Scheduled workspace reminders

In a sent, recorded version 2 agreement, the workspace owner can select a guest with a delivered, active email-code invitation. The owner chooses a start and cutoff in local time. The cutoff must fall within the current signing invitation. One timer can be open on an agreement at a time. A guest who already had a timer handoff cannot receive another timed reminder on this agreement.

**Authorize one reminder on Dual** commits the agreement object, PDF and manifest hashes, last verified agreement action and state, guest turn action, private-recipient commitment, start, cutoff, and owner revocation policy. A separate single-supply object records the policy. The owner's authenticated Dual session creates the grant and can revoke it. An uncertain grant stays off the queue until its original action is verified. If the owner requests revocation during a proof outage, a saved revocation request stops new dispatch while native confirmation is pending.

The authenticated agreement worker checks up to four due deliveries or receipt lookups per call. It reads the policy, current agreement, source PDF and signing turn again before handing the original signing link to the mail provider. Its timer operation records the policy receipt, agreement and turn actions, recipient commitment, check time and zero native writes. A concurrent revocation or signing action is ordered against the mail handoff. The signing link and recipient details stay private.

The owner can refresh **Scheduled reminder** for the execution evidence and provider message ID. A handoff with an uncertain result is never submitted again. For a provider supporting exact readback, SignuDoc looks up the operation label in the original inbox and checks the original recipient and subject. It makes up to three automatic checks at least a minute apart. The owner can request further read-only checks. Providers without a receipt lookup can leave delivery unconfirmed. Provider acceptance does not establish that the guest opened the email.

## Mainnet fee consent

Mainnet uses a separate owner fee review for the exact scheduled policy. The review binds the agreement, current guest turn, recipient commitment, chosen delivery window and operation ID. Cancelling the review leaves only a local, inactive request. The owner can reopen its review using **Check authorization** or cancel it using **Revoke timer**.

Approving records durable, target-specific authority for one template creation and one policy mint. Native dispatch reservations are committed independently before network submission, so a process restart cannot repeat either stage. Saved nonces and native receipts are reconciled read-only after an uncertain response. A definite refusal also retains its reservation; the app does not silently spend again. The owner can cancel an unminted request and review a new request explicitly.

The timer worker checks the persisted fee consent alongside the exact native policy and invitation proof. It retains the existing zero-native-write handoff receipt and may deliver only once within the approved window. Removing or revoking that consent blocks handoff. Revocation stops local delivery immediately and has a separate fee review for one native revocation attempt within the following hour. If no attempt was reserved before that hour expires, the owner can review the same revocation again; prior native reservations are never reset.

Delegated member reminders follow the same consent model. The owner approves both the exact grant and the named member's single exercise, each allowing one template and one object. The member does not gain organization-wide fee authority. The existing member, guest turn, source PDF, expiry, native proof and delivery checks remain in force. Requesting revocation immediately disables the saved exercise authority, before any further fee approval or native revocation.

Apply both `20261125233000_mainnet_worker_operation_grants.sql` and `20261125234000_mainnet_reminder_dispatch_claims.sql` before enabling these Mainnet paths. This implementation does not enable Mainnet bulk dispatch or retention changes.

## Local verification (2026-11-25)

`src/lib/dual-tenant/delegation.dbtest.ts` covers 12 existing test network scenarios and five Mainnet stand-in scenarios. Mainnet fixtures use in-memory balances, native responses and email; they do not contact a hosted service or incur fees. The added cases cover declined and changed consent, exact native receipts after a lost response, fresh-context continuation, stage replay denial, immediate revocation, a due timer sending once, zero-native-write worker evidence, revoked consent denial and expired reservation denial. These checks establish local implementation behavior, not hosted acceptance.

## Hosted acceptance

Apply the timer migration and verify an active schedule for the existing authenticated `/api/internal/dual-tenant` worker. The app supports its opt-in five-minute cron through `DUAL_TENANT_CRON=1` on a compatible deployment, or a scheduler calling the same route with its configured worker bearer. A deployed route alone does not start a scheduler. Choose a window long enough for the configured cadence, backlog and readback latency. A window missed entirely expires without delivery.

On the approved hosted test workspace, use a funded owner account on the test network, an approved test inbox and a disposable agreement. Record the original turn, policy grant, worker receipt, provider message ID and fresh native history. Replaying the worker must leave the message count and native history unchanged. On a second timer, revoke before the window opens and check that the provider received zero messages.
