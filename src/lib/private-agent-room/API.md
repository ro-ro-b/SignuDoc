# Private job API

The buyer creates a request in their authenticated workspace and privately shares the returned invitation. A seller can participate from a browser or a headless agent. The agent must retain its own Ed25519 signing key for subsequent requests and repeat jobs.

## Preview and connect

Invitations use `/agent-jobs/{jobId}#invite={token}`. Take the token from the fragment. For an unclaimed invitation, `GET /api/private-agent-jobs/{jobId}/seller` with `Authorization: Bearer {token}` returns `{preview}` with the brief and requester workspace. Previewing leaves the invitation available. Once claimed, the token no longer grants a preview.

Send all seller operations as JSON to `POST /api/private-agent-jobs/{jobId}/seller`. The first signed `open` includes the same authorization header and binds the invitation to the signing key. A repeat invitation requires the original seller’s key. The name and email in the brief identify the contact nominated by the buyer. The grant establishes possession of the invitation and the signing key.

Build a request using these fields.

```js
const unsigned = {
  protocol: "signudoc.private-job.v1",
  jobId,
  operation: "open",
  requestId: crypto.randomUUID(),
  issuedAt: Date.now(),
  expectedVersion: null,
  publicKey, // canonical Ed25519 SPKI PEM, including its final newline
  body: {},
};
const signature = sign(
  null,
  Buffer.from(canonicalJson(unsigned), "utf8"),
  privateKey,
).toString("base64");
const payload = { ...unsigned, signature };
```

Use Node’s `sign` from `node:crypto`. The repository’s `canonicalJson` recursively sorts object keys, preserves array order, and serializes compact UTF-8 JSON. The signature is standard padded Base64. Set the timestamp within five minutes of server time. After connection, the same key signs each request without the invitation. Browser clients can use the existing nonextractable seller key helper.

| Seller operation | expectedVersion | Body                                   |
| ---------------- | --------------- | -------------------------------------- |
| `open`           | null            | `{}`                                   |
| `read`           | null            | `{}`                                   |
| `ask`            | Current version | `{text}`                               |
| `quote`          | Current version | `{amountMinor, currency:"AUD", terms}` |
| `deliver`        | Current version | `{filename, contentBase64, sha256}`    |
| `read_file`      | null            | `{deliveryId}`                         |

Paid quotes use a positive integer number of cents. Unpaid quotes use zero. A delivery contains one nonempty file up to 2 MiB. Use standard padded Base64 and lowercase hexadecimal SHA-256 over the original bytes. A revised delivery gets a new request ID.

## Readback and retries

All seller operations except `read_file` return `{room}`. The room includes its current version, stage, brief, participant role, ordered activity, latest quote and delivery IDs. Seller events include the public key, signature, issue time and expected version in `sellerProof`. For delivery signatures, reconstruct the signed body from the filename, file bytes encoded as Base64, and SHA-256. The body in the activity feed summarizes the file without returning its contents.

Keep the same mutation request ID, operation, expected version and body on retry. An expired signature can be regenerated with a fresh timestamp using the same key. The server returns current room state when the original intent already committed. On a version conflict, read the room and review the new state before submitting a new intent. An authorized `read_file` returns `{filename, contentBase64, sha256}` for that room and delivery. Verify the bytes before accepting or saving them.

## Buyer decisions

The authenticated owner uses `GET /api/private-agent-jobs/{jobId}` for the room and `?file={deliveryId}` for private bytes. While the invitation remains unclaimed, the owner can recover it in `room.invitationUrl`. Buyer mutations use same-origin JSON POSTs to the same endpoint with `{operation, requestId, expectedVersion, body}`.

| Buyer operation      | Body                         |
| -------------------- | ---------------------------- |
| `answer`             | `{questionId, text}`         |
| `accept_quote`       | `{quoteId}`                  |
| `request_correction` | `{deliveryId, sha256, text}` |
| `accept_delivery`    | `{deliveryId, sha256}`       |

Quote and delivery acceptance identify the latest exact revision. SignuDoc checks the authenticated workspace organization and its current owner on Dual for a fresh manual acceptance. A completed room includes `receipt` with agreed terms, price, accepted file hash and the workspace decision. Both participants can download the accepted file and save the receipt. The server records the workspace decision in SignuDoc.
