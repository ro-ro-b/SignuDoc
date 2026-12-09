# Deploy the SignuDoc apps

For a local Sandbox installation, follow the [one-command setup](../README.md#run-all-three-apps). For public HTTPS hosting, use one product deployment per row. Each can be built, released and rolled back separately from the same repository.

| App | SIGNUDOC_APP | Work |
| --- | --- | --- |
| SignuDoc Issuance | issuance | Issue and verify original documents and images on Sandbox or in an enrolled Mainnet workspace. Sandbox also supports replacing, withdrawing and backing up issued files. |
| SignuDoc Agreements | agreements | Prepare and send an agreement, collect signatures and retrieve its signed record. |
| SignuDoc Agents | agents | Manage agent jobs, connections, buyer and seller handoffs, and service-provider work. |

Set the selected value at build and runtime. Set `APP_URL` to the installation's final HTTPS origin. Configure `SIGNUDOC_ISSUANCE_URL`, `SIGNUDOC_AGREEMENTS_URL` and `SIGNUDOC_AGENTS_URL` on all three apps and the original installation. The directory at `/apps` uses those origins. Record links open the exact existing item in its owning app. Enable a sibling link only when that URL is serving the same network and record system.

Run each app against the existing installation's database, workspace identities, encryption settings and document storage for that network. Preserve the original organisation naming suffix (`DUAL_WORKSPACE_FQDN_SUFFIX`) when assigning the new origins. Keep any self-hosted files in shared persistent storage. The local Sandbox installer shares one workspace sign-in across all three app ports in the same browser. Hosted origins have separate browser sessions. Sign in with the same account when opening another hosted origin. An existing connector stays valid at its original URL. To use a new product connector, connect and approve its scopes on the product URL. Register any enterprise sign-in redirect with the corresponding identity provider before enabling it for that origin.

The following commands show a single deployment with its other environment settings already configured. Use the same product value for both commands.

```sh
SIGNUDOC_APP=issuance npm run build
SIGNUDOC_APP=issuance npm start
```

## Migrations and pending agreements

The local installer runs migrations once and starts all three apps with the same database. For hosted installations, apply migrations before upgrading the app servers. Configure a single scheduler for pending agreements and use shared persistent storage. See [self-hosting](self-hosting.md) for operator settings.

## Verify the installation

Open each app from the directory at `/apps`. Check that switching apps, opening a receipt and connecting a client take you to your own addresses. On Sandbox, try [issuing a file, signing an agreement and accepting an agent delivery](dual-release-quickstart.md).
