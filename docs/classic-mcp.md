# Connect an agent to a sender account

SignuDoc’s classic sender tools work with the envelopes, templates and contacts that belong to your local account. A verified sender can authorize a client in **Settings → Agent access**. Each connection is pinned to the account, installation and Dual network (test or Mainnet) where you created it; it cannot be replayed on the other network.

## Connect

1. Sign in to your sender account and complete any required two-step sign-in.
2. Open **Settings → Agent access**, name the connection, choose its permissions and set its duration. The available durations are 15 minutes, one hour and four hours.
3. Choose **Create account token** and copy the token into your client’s private credential setting. The server stores its digest. You can revoke the connection on the same page. Signing out of its issuing browser session also ends access.
4. Use the Streamable HTTP URL shown on the page, ending in `/api/classic-mcp`. Set the `Authorization` header to `Bearer <account token>`.

For Codex, set `SIGNUDOC_CLASSIC_TOKEN` in the client’s environment and run the following command using your own installation URL.

```sh
codex mcp add signudoc-classic --url https://your-install.example/api/classic-mcp --bearer-token-env-var SIGNUDOC_CLASSIC_TOKEN
```

For Claude Code, set the same environment variable and add this entry to your project’s `.mcp.json`.

```json
{
  "mcpServers": {
    "signudoc-classic": {
      "type": "http",
      "url": "https://your-install.example/api/classic-mcp",
      "headers": { "Authorization": "Bearer ${SIGNUDOC_CLASSIC_TOKEN}" }
    }
  }
}
```

## Permissions and workflow

| Permission | Tools |
| --- | --- |
| `classic:read` | `classic_list_contacts`, `classic_list_templates`, `classic_get_template`, `classic_list_envelopes`, `classic_get_envelope`, `classic_get_report`, `classic_get_envelope_audit`, `classic_review_envelope` |
| `classic:prepare` | `classic_save_contact`, `classic_save_template`, `classic_prepare_envelope` |
| `classic:send` | `classic_send_envelope` |

To prepare an envelope, list your templates, inspect the chosen template’s roles, and pass the title and one signer per role to `classic_prepare_envelope`. Open the returned review path in SignuDoc to inspect the document. To send, call `classic_review_envelope`, check its source PDF fingerprint, recipients, order and field summaries, then supply its exact `reviewSha256` and an affirmative `permittedUseConfirmed` to `classic_send_envelope`. Sending uses the site’s normal mail service and signing policies. It needs that installation’s configured email provider; without one, a sender can prepare and review drafts but cannot deliver an invitation. The guest completes their own signing and any identity checks.

Supply a unique UUID as `requestId` for each change. Reusing the same UUID with the same details returns the original completed result. Read the envelope or report for its current state. If the app reports that a request was already claimed with an unconfirmed outcome, inspect your account records before starting another request. Editing a draft invalidates its earlier send review.

The report accepts status, deadline, title, recipient and page filters. The audit tool returns up to 50 timeline events per page and verifies the stored audit chain. Use its `offset` to continue.

For self-hosting, run the database migrations and set the normal application URL and Better Auth secret. The HTTP endpoint requires HTTPS, with HTTP allowed on a local loopback installation. Set `SIGNUDOC_CLASSIC_MCP=off` to disable account agent access throughout an installation. The classic tools are available through both `/api/classic-mcp` and the combined `/api/mcp` endpoint when their independent account token is presented. They do not authorize a Dual fee, a guest signature, or any other holder action.
