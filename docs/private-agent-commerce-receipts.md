# Private agent-commerce receipts

New catalogue, museum-attribution and negotiated-brief acceptances publish one
salted `fingerprint` on Dual. The public object still exposes the
standard issuer, object, template, action, state-change and timestamp metadata,
but does not expose buyer/seller keys, offer terms, delivery bytes or acceptance
hashes. This is the default for records first issued after migration
`20261125100000_private_agent_pilot_receipt.sql`.

The authenticated owner response retains `native` and additionally contains
`privateProof` for a new fingerprint receipt. Keep that JSON with the private
business evidence. It includes a durable 32-byte salt and the committed digest
claim; it must not be put in an agent room, public verifier or support ticket.
Existing and in-flight legacy journal rows retain their original public receipt
and do not gain `privateProof`.

## Holder verification

Save only the `privateProof` object as a local JSON file, then run:

```sh
node --experimental-strip-types scripts/verify-private-agent-pilot-receipt.ts \
  --proof /secure/path/private-proof.json \
  --issuer 0xYOUR_TRUSTED_WORKSPACE_OWNER
```

The command rejects unknown proof fields, a changed salt or claim, a different
issuer, widened public template, wrong mint, and mismatched live object/action/
history. On success it prints the verified native receipt identifiers.

This verifies the private digest claim committed by the owner against the live
public Dual record. It does **not** itself retrieve or validate the underlying
catalogue/brief artifact, delivery contents, agent signature or payment; retain
and verify those artefacts with their respective workflow or payment evidence.

`/agent-pilot/verify` is intentionally a fixed, public catalogue demonstration
for its pinned historic fixture. It does not claim to verify new private
commerce receipts; use the holder command above for those records.
