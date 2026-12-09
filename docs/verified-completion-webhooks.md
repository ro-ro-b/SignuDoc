# Verified completion webhooks

An administrator registers exact HTTPS receivers in `SIGNUDOC_WEBHOOK_DESTINATIONS`. Use a JSON array of objects with four string fields, `id`, `label`, `url`, and `ipv4`. The URL must use a named host and default HTTPS port, with no user information, query string or fragment. Supply a globally routable IPv4 address operated by the intended receiver. The sender connects directly to this address and checks the certificate for the registered hostname. It never follows redirects. Replacing the URL or its address requires a new authorization.

In **Completion webhooks**, the workspace owner selects a registered destination. Dual records the exact destination commitment, workspace, event scope and public signing key fingerprint. The owner can copy the subscription ID and Ed25519 public key from the verified policy. Keep them together at the receiver. Revocation stops new attempts immediately when committed. The grant and revocation share one Dual object.

Activation records which agreements have already been published in this workspace. Deliveries begin with the next publication, including when events share a timestamp. The scheduled tenant worker checks newly published completions after agreement processing. It reads the sealed file and complete public agreement history again before every delivery. The application also checks the current policy and destination. A receiver gets UTF-8 JSON containing protocol version, event ID, organization, agreement object and template, completion action, state change and hash, manifest digest and sealed PDF digest. The event has no guest names, addresses, signing links or document contents.

## Verify and acknowledge

Verify the Ed25519 signature with the public key already pinned to the subscription. The signed message is the following five fields joined with a single LF byte (including before the raw JSON body, without a trailing LF).

1. The literal `signudoc.webhook.v1`
2. The `SignuDoc-Subscription-Id` header
3. The `SignuDoc-Event-Id` header
4. The `SignuDoc-Timestamp` header (Unix seconds)
5. The exact UTF-8 request body

`SignuDoc-Signature` carries `v1=` followed by the base64url signature, without padding. Check the timestamp against your clock, compare the signed event ID with the JSON ID, and require `type` to equal `signudoc.agreement.completed.v1`. At the receiver, atomically record the `Idempotency-Key` and the applied business change. The key is the lowercase SHA-256 of the compact JSON array `[subscriptionId,eventId]` encoded as UTF-8. Check its value against the two signed headers.

Return HTTP 2xx once the receiver has accepted the event. On duplicate receipt, return 2xx for the previously recorded result. A replay has the same body, logical event ID and idempotency key. Its timestamp and signature can change. A timeout or unsuccessful HTTP response leaves an unconfirmed delivery for explicit replay. Pre-dispatch proof failures are retried at most three times automatically. Owners can inspect individual attempt outcomes and replay from delivery history.
