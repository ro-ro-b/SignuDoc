# SignuDoc

Issue a file, sign an agreement or accept an agent’s work. Each app uses your own Dual Sandbox workspace. Verification connects the file and receipt to the corresponding Sandbox record.

## Run all three apps

Install Git and Docker with Compose v2.24 or later. Start Docker, then clone the repository.

```sh
git clone https://github.com/ro-ro-b/SignuDoc.git
cd SignuDoc
```

Run this one command from the checkout.

```sh
docker compose up --build
```

The first build downloads dependencies and creates your database, installation keys and file storage. Once startup finishes, open an app.

| App | Local URL | First task |
| --- | --- | --- |
| Issuance | [Open Issuance](http://localhost:3000) | Issue a PDF or image and verify it. |
| Agreements | [Open Agreements](http://localhost:3001) | Send a PDF to a guest, sign and download the sealed bundle. |
| Agents | [Open Agents](http://localhost:3002) | Create an unpaid job, deliver a file and accept it. |
| Local inbox | [Open captured mail](http://localhost:3003) | Open signing invitations and codes sent by your installation. |

Open **Workspace** and sign in to your Dual Sandbox account. Dual sends its sign-in code to **your actual email inbox**. Choose an organization you own or create one. Use **Funding** to check your Sandbox test balance before issuing a record. The three local apps share your workspace sign-in in the same browser. For classic Agreements administration, use the local setup URL and token printed on first startup.

These local URLs work on the computer running Docker. Use separate browser profiles for a fictional sender, guest or agent. To invite people on other devices, configure public HTTPS addresses, durable storage and outgoing email. [Sandbox walkthrough](docs/dual-release-quickstart.md) · [Hosting](docs/self-hosting.md)

Press **Ctrl+C** to stop. Run the same command again to reopen your installation. The named Docker volumes retain documents, captured mail, the database and installation keys. Back up the volumes before moving the installation. [Backup and restore](docs/backup-and-restore.md)

## License

Kevin Rose created the original SignuDoc, published by Nyllon Software under MIT. This edition includes the three Dual-connected apps. See the [MIT license](LICENSE), [third-party notices](THIRD_PARTY_NOTICES.md) and [upstream project](https://github.com/NYLLON-SOFTWARE/SignuDoc).
