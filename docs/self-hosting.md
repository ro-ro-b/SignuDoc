# Self-hosting

[Start all three apps](../README.md#run-all-three-apps). The default installation runs on your computer and connects to the public Dual Sandbox. Run `docker compose ps --all` to see the database, apps and inbox become healthy. The key and migration services exit successfully after setup.

## First setup

Use the setup token printed on first boot to create the local Agreements administrator. If you started in the background, recover it locally with `docker compose exec agreements cat /run/signudoc/keys/setup-token`. Sign in once with your own Dual Sandbox account to open the workspace across all three local apps. [Sandbox walkthrough](dual-release-quickstart.md)

## Data and email

Docker stores the database, documents, installation secrets and captured email in named volumes. Keep those volumes across restarts and back them up together. The local inbox contains links and codes intended for your test participants. Keep its port on loopback.

## Background settlement

Keep the Agreements container running to settle due work when the browser is closed. It checks saved, owner-authorised invitations and pending signing records against Dual using the same recovery process as the Agreements workspace. Captured invitations and completion messages appear in the local inbox. If a task needs the owner’s session, reopen the agreement from its workspace.

## Hosting for other people

The Compose configuration is for loopback use. For a shared service, configure a reachable HTTPS origin for each app, restricted durable storage, an outgoing email provider, and strong persistent secrets. Set the three sibling app URLs and each app’s canonical URL to the addresses your users will open. Protect database access, keys and captured mail. Check the public verifier and each guest link from another device before inviting people. [Configuration options](../.env.example)

## Keep your install up to date

Back up the installation, review the release and check out its tag. Run `docker compose up --build` from the updated checkout. Migrations run before the apps start. [Published releases](https://github.com/ro-ro-b/SignuDoc/releases)

## Signed PDFs and the seal

The installation generates a PDF sealing identity. Preserve its database, document storage and authentication secret together so restored documents and signing keys remain usable. The holder can check a completed PDF with the matching receipt. [Verification](verification.md)

## Sign-in security

Keep the local administrator and the Dual workspace owner accounts separate. Use HTTPS and an operator-controlled sender on a shared service. Treat captured signing links and email codes as private.
