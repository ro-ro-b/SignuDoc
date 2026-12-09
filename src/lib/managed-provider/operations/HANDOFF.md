# Provider Console operations and billing: handoff (lane B)

Base `3ffb85d8b9bbbc9c397206507595bcf2b32e74bc`; branch
`feature/provider-operations-billing-1130`. No lane A source is imported.

## Wire the route (lane A owns it)

`/workspace/provider-console/operations` renders the async server component
after lane A re-resolves authority for this request:

```tsx
import { ProviderOperations } from "@/components/workspace/provider-operations";

export default async function ProviderOperationsPage() {
  // Lane A: fresh authenticated identity + explicit current grants only.
  const access = await resolveProviderConsoleAccess(); // lane A's module
  if (!access) notFound();
  return (
    <ProviderOperations
      access={{
        providerWorkspaceId: access.providerWorkspaceId,
        network: access.network, // the installation's network for the grant
        clients: access.clients.map(
          ({ workspaceId, organizationId, name }) => ({
            workspaceId,
            organizationId,
            name,
          }),
        ),
      }}
    />
  );
}
```

- Never build `access` from params, cookies or a form; never pass it to a
  client component. The component re-checks shape (`checkProviderAccess`) and
  re-verifies each client (active workspace + exact organization + database
  network) in SQL before any row is read.
- It calls `connection()`, reads with `getDb()`, and uses
  `tenantContextOrNull()?.transport` only for public, credential-free Dual fee
  readback (at most 16 actions / 4 s per view; confirmed fees are kept in
  `provider_dual_fee_readbacks` and never read again).
- Apply migration `db/migrations/20261130023000_provider_operations_billing.sql`
  (no dependency on lane A tables; objects are prefixed `provider_`).

## Rate settings (needs lane A authority)

No write path is exposed yet. Add a server action next to the route that
re-resolves Provider Console _owner_ authority, then:

```ts
"use server";
import { getDb, withTransaction } from "@/lib/db/connection";
import { checkProviderAccess } from "@/lib/managed-provider/operations/access";
import { resolveClientScope } from "@/lib/managed-provider/operations/scope";
import {
  parseRateInput,
  recordProviderRate,
  RateRecordError,
} from "@/lib/managed-provider/operations/rates";

export async function recordRate(_: unknown, form: FormData) {
  const authority = await resolveProviderConsoleOwner(); // lane A, owner only
  if (!authority) return { ok: false, problem: "Not authorised." };
  const checked = checkProviderAccess(authority.access);
  if (!checked.ok) return checked;
  const now = Date.now();
  const parsed = parseRateInput(
    {
      usageKind: form.get("usageKind"),
      currency: form.get("currency"),
      unitPrice: form.get("unitPrice"),
      unitCost: form.get("unitCost") ?? "",
      clientWorkspaceId: form.get("clientWorkspaceId") || null,
      // Optional future start as epoch ms (number); omitted = now.
    },
    now,
  );
  if (!parsed.ok) return parsed;
  try {
    await withTransaction(async (db) => {
      const scope = await resolveClientScope(db, checked.access);
      await recordProviderRate(
        db,
        {
          providerWorkspaceId: checked.access.providerWorkspaceId,
          network: checked.access.network,
          verifiedClientWorkspaceIds: new Set(
            scope.clients.map((c) => c.workspaceId),
          ),
          recordedBy: authority.actorId, // stable owner id, not an email
        },
        parsed.rate,
        now,
      );
    }, getDb());
  } catch (error) {
    if (error instanceof RateRecordError)
      return { ok: false, problem: error.message };
    throw error;
  }
  revalidatePath("/workspace/provider-console/operations");
  return { ok: true };
}
```

Rates are append-only (update trigger), effective-dated and never backdated,
so a statement for confirmed usage keeps its rate. Amounts are decimal text
parsed to integer minor units; currencies AUD, USD, NZD, CAD, GBP, EUR.

If any `/api/*` route is added (for example a CSV export beyond the in-page
256 KB data link), add it to `MAINNET_API_PATHS` in `src/proxy.ts`, or it
404s on a Mainnet installation, and re-resolve authority inside it.

## Known gaps

- Fee trace covers agreement stage writes (issue, signatures, completion) and
  document mints. Archive, document status-change, approval, closure and
  withdrawal actions are not yet attributed to usage.
- Mainnet margins stay withheld: fees are known in DUAL only and no settlement
  value is recorded. Mainnet funding balance needs the client's own session.
- "Backup" is each client's off-host recovery archive; installation backups
  are the platform operator's and are not shown.
- Each kind examines at most 25 candidates per client and reports "at least N
  more". Statements are fixed UTC months (the prop contract has no period).
- Observed outside this lane (not changed here): every row of
  `signudoc_document_status_changes` must keep a nonce, because
  `signudoc_document_status_changes_check2` is
  `(action_id ~ ...) AND (action_nonce IS NOT NULL)`, which is false when both
  are null. `saveAttempt(..., { nonce: null })` at
  `src/lib/demo-statement/document-status.ts:390` and `:479` is rejected by it
  (reproduced in a rolled-back transaction). The client's status request then
  errors instead of recording a definite not-applied outcome; this queue keeps
  showing such a row as "uncertain", which is the safe reading.
