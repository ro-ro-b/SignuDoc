# Workspace integration and embedded signing

A workspace owner can grant a server access to one version 2 template with one guest and an ordered or parallel route. The owner can choose a template with owner approval. Templates with named approvers need an owner session to resolve the roster and are excluded from this API.

## Grant access

Open **Application integrations** at `/workspace/integrations`. Choose the template, the exact HTTPS origin that will display signing, and a duration of 5 to 1,440 minutes. Copy the credential into the application’s server secret store. Use separate origins for SignuDoc and the embedding application. The grant, its workspace, purpose, origin digest, credential digest, exact template digest and expiry are recorded on Dual. The workspace owner can revoke the same object from this page.

## Prepare a draft

From the application server, POST JSON to `/api/integrations/v1/drafts` with `Authorization: Bearer <credential>` and `Content-Type: application/json`.

```json
{
  "requestKey": "7dc442c1-e637-4411-b388-5875dde24771",
  "title": "Supplier agreement",
  "name": "Example Guest",
  "email": "guest@example.test"
}
```

Store the returned `envelopeId` against the authenticated applicant in your application. Retry the same UUID and payload after a lost response. Reusing that UUID for different details returns a conflict. Each grant can create up to 100 drafts. The owner reviews the agreement, records it, completes any approval and sends its normal email invitation in the workspace. The issued private manifest includes the grant object and action IDs and the template digest. A changed document, guest or layout needs a new draft.

## Open the signer

Once the named guest has been invited, the application server posts `{"envelopeId":"<stored id>"}` to `/api/integrations/v1/launches` with the same credential. Authorize the current applicant against the stored envelope before returning the launch to their browser. Use the returned relative `launchPath` with your configured SignuDoc origin. A ticket lasts up to two minutes and can be used once. Request a new ticket if the browser loses the redirect.

The launch response also includes an `agreement` object with `organizationId`, `objectId`, `templateId` and `manifestSha256`. Save these four values alongside your applicant and envelope ID on your server when opening the signer. SignuDoc reads the issued agreement and the integration policy back from Dual before returning this reference.

To check an existing invitation or retrieve the same reference before opening the signer, send an authenticated `GET /api/integrations/v1/launches?envelopeId=<stored id>` with the same credential. A successful response contains only `{"agreement":{...}}`. This check issues zero tickets, sends zero emails and performs zero Dual writes. It requires a current grant, an invited guest who can still sign, the original template and a verified agreement. An unavailable invitation returns HTTP 404. Keep the mapping once you have it because the invitation closes after signing.

On the approved HTTPS application origin, render a form that posts into a named iframe. Populate the action with the launch URL from the backend, HTML-escaped through your usual template engine. The application’s own CSP must allow the SignuDoc origin in `frame-src` and `form-action`.

```html
<iframe title="Sign the supplier agreement" name="agreement-signer"
        style="width:100%;height:80vh;border:0"></iframe>
<form method="post" target="agreement-signer"
      action="https://signudoc.example.test/embed/start/TICKET">
  <button type="submit">Open agreement for signing</button>
</form>
```

The launch validates the browser’s POST origin and iframe navigation metadata. The resulting SignuDoc page permits only the configured frame ancestor. The browser session lasts up to 15 minutes and ends when the grant expires. The guest requests the normal email code and gives electronic records consent inside the SignuDoc frame. The app checks the native invitation and policy on each signing operation. The existing signer flow seals the agreement and emails the guest when the Dual record is ready. The guest can open the public verifier in a new tab.

## Match the completion to your applicant

Activate a workspace completion subscription before publication and pin its public key at your receiver. After verifying the signed event, match its `data.organization_id`, `data.object_id`, `data.template_id` and `data.manifest_sha256` against the four values saved for this applicant. A workspace subscription can receive other agreements. Apply the applicant’s completion once per verified idempotency key and acknowledge duplicate deliveries. See [Verified completion webhooks](verified-completion-webhooks.md).

Serve SignuDoc at its canonical HTTPS `APP_URL` on an installation with workspace sending, the integration database migration, storage, guest mail and signing configured. Use a browser that accepts Secure, HttpOnly, SameSite=None, partitioned cookies in an embedded context. A browser that blocks these cookies can use the ordinary invitation delivered to the guest. A template change, an expired credential, a revoked grant or missing Dual proof closes integration access. Revoking the integration leaves the owner’s independently sent agreement under its normal withdrawal and signing controls.
