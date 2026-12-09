# Workspace completion email

Apply `20261119220000_tenant_completion_mail.sql` before deploying the worker. It closes automatic dispatch for historical completed agreements. The owner can still open their published record and see how many provider message IDs the historical audit contains.

On a new completion, the agreement publishes its signed PDF and clears its signing authority before dispatching mail. The owner’s agreement page shows a separate entry for each completion recipient. **Accepted by mail provider** means the provider acknowledged the message. Inbox arrival, bounces and opens are separate outcomes.

Each address and subject is sealed in a private recipient row. The worker verifies the signed PDF digest and re-reads the current Dual completion before sending. A recipient’s dispatch claim is permanent. A restarted worker can dispatch the remaining unattempted recipients and reconstruct a missing audit entry from a durably acknowledged provider ID.

For AgentMail the dispatch carries one random per-recipient label. The worker makes up to three automatic readbacks, spaced at least a minute apart. **Check now** can also look up the original message in the same configured inbox. Recovery requires exactly one matching message, its exact ID, the outbound sender, sole addressee, subject and both the dispatch and sent labels. Empty, ambiguous or unavailable readback leaves that recipient held. A driver without an exact lookup requires manual investigation. [Send](https://docs.agentmail.to/api-reference/inboxes/messages/send) · [List](https://docs.agentmail.to/api-reference/inboxes/messages/list) · [Get](https://docs.agentmail.to/api-reference/inboxes/messages/get)

The workspace’s native retention policy continues to govern the private recipient journal and signed documents. A provider request or acknowledgement observed within the last five minutes can defer an otherwise due purge. The existing public record remains available after the private data expires.
