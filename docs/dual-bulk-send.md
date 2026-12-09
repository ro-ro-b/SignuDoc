# Native bulk-send backend

Owners prepare and send 2–10 agreements from one reusable workspace template at **Agreements → Templates → Bulk send**.

Each row becomes a separate agreement through the existing template, recording and sending paths. Existing single-send behavior, template versions and agreement proofs are unchanged. A batch reaching `dispatched` means the initial invitation dispatches were acknowledged; it does not mean its agreements were signed or completed.

## Owner flow

1. `POST /api/workspace/bulk-send` with `confirm: true`, a stable `idempotencyKey` (16–80 URL-safe characters), `templateId`, `expiresInDays` (1–60), and `rows: [{title, guests: [{name, email}]}]`. Every row must fill the template's roles. Duplicate rows and invalid inputs are rejected before creating the plan.
2. The response is an immutable **pending plan**, not native authorization. Reusing the same key returns the same batch; changing the plan under that key is rejected.
3. `POST /api/workspace/bulk-send/{batchId}` with `action: "authorize"` creates or reconciles the native batch record without allocating an agreement or sending email. With `action: "send"`, it freshly reads that authorization and advances at most one row. The owner must remain signed in. Cron never retains the owner's credential.
4. `GET /api/workspace/bulk-send/{batchId}` is owner-only and freshly checks the native receipt. `nativeReadback` explicitly distinguishes verified, blocked and unchecked cached values. Prior row status remains visible even when current canonical readback is blocked.

The same-origin, authentication, rate-limit and no-store rules of the existing tenant HTTP helpers apply. No browser can select a workspace, organization, owner credential or provider host.

## CSV import

Choose a template, download its blank CSV, and fill one row per agreement. The header uses `title`, `role_1_name`, `role_1_email` and successive role columns. The page shows the actual signer label for each column. The import accepts 2–10 rows of UTF-8 CSV up to 64 KB, including spreadsheet line endings and quoted values. Review and edit the filled fields before confirming the native batch. Changing templates clears imported rows. The browser reads the file locally.

## Native record

Each batch has one separate workspace-owned template on the test network, with supply one, a private mint and an update under Dual's owner rule. Its public typed snapshot contains:

- schema and batch reference;
- organization ID and hashed workspace binding;
- immutable salted plan digest and row count;
- revision and stage (`authorized`, `running`, `held`, `dispatched`, `cancelled`);
- prepared/dispatched counts and the digest of per-row issuance/dispatch receipts.

Names, emails and titles are sealed per pending row with the existing tenant AES-GCM key, bound to batch, organization, workspace and position. The ciphertext is cleared atomically when that row's envelope is durably linked. The immutable local plan keeps only salted row digests and operational settings; the random salt stays private. A wrong key, swapped ciphertext or changed row fails closed. Before a row is invited, its own issued object/action is read back and the batch's next native update commits the row's issuance receipt. A further update records the dispatch outcome. Public readback checks the exact object, template, owner, typed snapshot, action ID/account/nonce/data hash, state hash and latest state change. Local row counters alone never permit dispatch.

Every native mutation has a committed journal intent and explicit prepared nonce. Ambiguous results reconcile through fresh public reads; they are never blindly retried. A pending or mismatched batch stops subsequent rows. The existing per-agreement worker can continue an agreement's signature lifecycle after that row was sent; it does not create or advance batch rows.

## Recovery and boundaries

Batch and request advisory locks prevent simultaneous duplicate advancement. Draft and send intents are durable before their calls. Repeating a completed batch does not create another draft, mint or email.

The existing draft API does not offer an atomic reservation-and-link seam. If a process stops after draft allocation began and before its envelope ID was linked to the batch, that row is **held**; an orphan draft may exist, and the backend never creates a replacement. The held reason, batch ID, position and any known envelope ID are preserved. A similarly interrupted send stays held and is never resent by the batch. An existing agreement's own invitation journal remains the source for reconciling mail delivery.

There is deliberately no automatic unhold operation. Exact manual reconciliation or a future tested reservation/recovery workflow is required. A definite rejected native write is also held pending rather than silently replayed. Public provider changes cannot be made atomic with a later email send; the batch and agreement readbacks run immediately before dispatch, and all nonmatching outcomes fail closed.

The original owner can cancel a confirmed batch while all rows are untouched. Submit `POST /api/workspace/bulk-send/{batchId}` with `action: "cancel"` and `confirm: true`. Once the cancellation intent is durable, dispatch stays blocked. SignuDoc records a single update on the same object and clears the pending recipient ciphertext after exact readback. The batch keeps its authorization, cancellation receipt and plan digest. When a native outcome is uncertain, continuing cancellation reconciles the saved intent.

An interrupted or partially sent batch needs reconciliation. Linked rows retain no extra batch recipient payload. The workspace seal key must remain available while pending rows need to be resumed. Public batch verifier presentation, hosted mail acceptance, automatic held-row recovery and cancellation after dispatch remain outstanding.

## Evidence

`src/lib/dual-tenant/bulk-send.dbtest.ts` uses a real disposable Postgres database, fictional PDFs/accounts and injected Dual/email stand-ins. It covers two distinct issued agreements, immutable replay, absent batch dispatch, interrupted allocation, native tampering, concurrent continuation, uncertain mail and workspace/input boundaries. It does not claim live provider or browser verification.

An expired agreement can lose its private envelope link after dispatch. The batch keeps the public business reference and its authorization and dispatch receipts.
