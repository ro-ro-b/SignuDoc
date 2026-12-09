# Backup and restore

## Local Docker Compose

Keep every named Compose volume from the same stopped installation. The database, files and keys are a matched set. Captured invitations and codes are in the outbox volume. The backup also includes any worker key volume declared by this checkout. Keep the backup directory private and outside the checkout. Save a separate protected copy of `.env.compose.local` if you use it. The volume backup covers the local installation. Any optional external archive needs its own backup and recovery materials.

### Back up the installation

From the checkout you use to start SignuDoc, choose a private backup path and run the commands below. Use the same Compose project name you used at startup if you set one. This stops the project so PostgreSQL and filesystem writes finish before copying. The final line prints the backup directory when all archives pass the check. [Docker volume backup reference](https://docs.docker.com/engine/storage/volumes/#back-up-restore-or-migrate-data-volumes)

```sh
(
  set -eu
  umask 077
  backup_dir="$HOME/signudoc-backup-$(date +%Y%m%d-%H%M%S)"
  mkdir "$backup_dir"
  project=$(docker compose config | sed -n 's/^name: //p')
  test -n "$project"
  docker compose config --volumes > "$backup_dir/volumes.txt"
  test -s "$backup_dir/volumes.txt"
  git rev-parse HEAD > "$backup_dir/source-commit.txt"

  docker compose stop
  while IFS= read -r volume; do
    name="${project}_${volume}"
    docker volume inspect "$name" >/dev/null
    docker run --rm --network none \
      --mount "type=volume,src=$name,dst=/data,readonly,volume-nocopy" \
      --entrypoint tar node:24-bookworm-slim \
      -C /data -czf - . > "$backup_dir/$volume.tar.gz"
    tar -tzf "$backup_dir/$volume.tar.gz" >/dev/null
  done < "$backup_dir/volumes.txt"
  printf '%s\n' "$backup_dir"
)
```

Keep the complete directory together. If your installation runs local source changes, save that source alongside the recorded commit. Restart the original installation with `docker compose up --build` when you have finished copying it.

### Restore to a new Compose project

Use a checkout of the commit in `source-commit.txt` and a new Compose project with unused volume names. Keep the original project available for rollback. Stop it before starting the restored project on the same computer because both use the same loopback ports. The commands below verify every archive first, create the new project without starting its services, restore the ownership and permissions from the archives, then start it. [Docker Compose create reference](https://docs.docker.com/reference/cli/docker/compose/create/)

```sh
(
  set -eu
  backup_dir="/absolute/path/to/signudoc-backup"
  project="signudoc-recovery"
  test "$(git rev-parse HEAD)" = "$(cat "$backup_dir/source-commit.txt")"
  test -s "$backup_dir/volumes.txt"
  test "$(docker compose -p "$project" config --volumes | sort)" = \
    "$(sort "$backup_dir/volumes.txt")"

  existing_volumes=$(docker volume ls --format '{{.Name}}')
  while IFS= read -r volume; do
    name="${project}_${volume}"
    if printf '%s\n' "$existing_volumes" | grep -Fxq "$name"; then
      printf 'Choose another project. Volume %s already exists.\n' "$name" >&2
      exit 1
    fi
    tar -tzf "$backup_dir/$volume.tar.gz" >/dev/null
  done < "$backup_dir/volumes.txt"

  docker compose -p "$project" create --build
  while IFS= read -r volume; do
    name="${project}_${volume}"
    docker volume inspect "$name" >/dev/null
    docker run --rm -i --network none \
      --mount "type=volume,src=$name,dst=/data,volume-nocopy" \
      --entrypoint tar node:24-bookworm-slim \
      -C /data --numeric-owner -xzpf - < "$backup_dir/$volume.tar.gz"
  done < "$backup_dir/volumes.txt"
  docker compose -p "$project" up --build
)
```

Sign in to the restored app and reopen an existing record. Retrieve the same file, check its existing receipt, and check any captured mail you need. If you move the installation to a different public origin, old links still refer to the original origin. An issuer-held file and its recovery key stay with the holder unless the holder backs them up separately. An encrypted IPFS backup also requires a retained copy of the ciphertext. [Issuer-held recovery](issuer-enrolment.md#encrypted-backup-and-recovery-for-issuer-held-pdfs)

## Hosted Neon and Vercel Blob

A hosted installation can keep its records in Postgres and the PDFs, sealed copies and certificates in Vercel Blob. The following instructions cover backups to a separate private Blob store.

## What you have without doing anything

- **Neon** keeps the database's history for a restore window and can restore it to a point in time, or branch from it, from the Neon console. The window is short on the free plan and longer on paid plans; see Neon's plan page for the current numbers. It protects against a bad change, not against losing the Neon project or account.
- **Vercel Blob** has no versions or recycle bin. A deleted file is gone.

So the daily backup is worth turning on for any install whose documents matter. It is optional, and you set it up by hand.

## Turn on the daily backup

The backup copies the install, once a day, to a second Blob store that you keep apart from the first.

1. **Make the backup store.** In Vercel, go to Storage, Create, Blob, and make a **private** store. Make it in a different Vercel team from the install if you can, so that losing the install's team, or an admin there, does not take the backup with it. Do not connect it to the install's project.
2. **Copy its read-write token.** In the new store, open its settings (or `.env.local` snippet) and copy `BLOB_READ_WRITE_TOKEN`. It starts with `vercel_blob_rw_`.
3. **Give it to the install.** In the install's Vercel project, under Settings, Environment Variables, add `BACKUP_BLOB_READ_WRITE_TOKEN` with that token, for Production. Mark it Sensitive.
4. **Set `CRON_SECRET`** too, if you have not already (any long random string), so only Vercel's own cron call can start a backup.
5. Deploy again.

Vercel calls `/api/internal/backup` every day at 08:00 UTC (see `vercel.ts`). Each run takes a repeatable-read database export and checks the corresponding file versions in the app's store. The backup checks database references such as signed PDFs and certificates, including their recorded hashes where available. Missing files, files that change during the backup, and expired runs prevent publication. Only one backup can write to the backup store at a time for an installation.

A ready snapshot has a database export and an inventory under `snapshots/<id>/`. The inventory records the original paths, byte counts and SHA-256 hashes for the database and its files. File versions live under `snapshot-files/`. Later snapshots reuse verified copies of unchanged versions. A run has four minutes of copy time. It saves verified progress for another attempt if it stops early.

`BACKUP_KEEP_DAYS` defaults to 30. The backup retains ready snapshots for that period and always keeps at least the newest three. An overwritten or deleted file stays available while a retained snapshot references it. A completed backup cleans up expired snapshots and unreferenced versions older than the retention period. Legacy objects under `database/` and `files/` remain available for manual recovery and need their own retention review.

To run one by hand while the cron job is paused, set `APP_URL` to the installation's HTTPS origin and call the backup endpoint with the secret.

```sh
curl -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/internal/backup"
```

With an authorized call, HTTP 200 means the snapshot is ready, 409 means another run is active, and 500 means the run failed or is incomplete. Alert on `backup_incomplete`, `backup_failure`, or a missing daily `backup_finished` in your log drain. Check the store has a ready snapshot with `npm run restore-backup -- --list` and periodically rehearse recovery into a throwaway database and Blob store.

Unchanged versions share storage. Retained overwrites, database exports, and reads for verifying copies add to storage and transfer use. A second store in the same Vercel account uses that account's allowance.

## Restore

A restore goes into a **new, empty** database and Blob store, never over a live install. Never use a live database as the restore destination, including a workspace-only install with no local accounts. You can then point the install at them, or deploy a new install on them.

You need a computer with Node.js 24 and a copy of this repository at the same version as the install (or newer).

1. Make a new Neon database (a new Neon project, or a new branch with no data) and copy its connection string.
2. Make a new private Blob store for the restored files and copy its read-write token. Or, if the install's store still exists and only the database was lost, use `--skip-files` and skip this.
3. In the repository folder:

   ```sh
   npm ci
   export DATABASE_URL='postgres://…'               # the new, empty database
   export BLOB_READ_WRITE_TOKEN='vercel_blob_rw_…'   # the new Blob store
   export BACKUP_BLOB_READ_WRITE_TOKEN='vercel_blob_rw_…'
   npm run restore-backup -- --list                  # list ready, incomplete and legacy entries
   npm run restore-backup                           # restore the newest ready snapshot that passes verification
   ```

   The script verifies the database and every file in the ready snapshot's inventory before writing. The default skips damaged snapshots to find the newest one that passes. To select an older snapshot or retry, copy the exact displayed `snapshots/<id>/database.ndjson.gz` path to `--backup <path>`. A specifically requested snapshot must pass verification.

   The script applies the migrations and stages database rows in a transaction. It copies and verifies the files before committing the rows. If a file copy fails, the transaction rolls back and the partial file copies can be reused. Retry with the same `--backup <path>` to finish both parts. A file is skipped on retry only when its bytes and media type match the inventory. Use `--files-only --backup <path>` for a file-only recovery against that specific snapshot.

   The script refuses a database containing local accounts, workspaces or documents, and a backup whose database migrations are newer than this checkout. Keep the destinations disconnected from the application while recovery is in progress.

4. Connect the new database and Blob store to the install's Vercel project (or a new one) in place of the old ones, keep `BETTER_AUTH_SECRET` the same as before, and deploy. Two-step sign-in keys are encrypted with that secret, and session cookies are signed with it; if it changes, everyone is signed out, and nobody who used two-step sign-in can finish signing in until their setup is cleared (see the note on two-step sign-in in [self-hosting](self-hosting.md#sign-in-security)).
   Keep `DUAL_WORKSPACE_SECRET` unchanged too, if configured: it protects workspace sessions, saved agreement authority and contact data, and derived invitation links. If it was not configured, keep the original auth secret used to derive that key; adding a dedicated workspace secret during recovery also changes the key. When `BETTER_AUTH_SECRET` was derived from the database password, preserve the original resolved auth secret securely before moving to a database with a different password. Keep these secrets in protected recovery storage, separately from the database and file backup.

   The install's generated seal private key is backed up in `seal_keys`, encrypted with the auth secret. If the install instead uses an external certificate bundle, restore its protected ML-DSA certificate-chain and private-key configuration, or its legacy RSA PKCS#12 bundle and password, separately. These environment settings are not included in the backup. Preserving the key configuration maintains the same sealing identity; previously sealed PDFs still carry their original certificate.

5. Sign in to the restored workspace, open a finished document, check its audit trail and downloads, and compare its source PDF, sealed PDF, certificates and published proof record with their saved hashes. Reconcile any pending Dual action by readback before allowing a new dispatch.

The database, file versions and audit trails come from the selected snapshot. Check the snapshot time against the documents you expect to recover.

### Recover a legacy backup

Use `npm run restore-backup -- --legacy --backup database/<name>.ndjson.gz` only for a backup that predates snapshot inventories. This restores that database export and makes a best-effort copy from the older, shared `files/` archive. That archive can contain versions newer than the database or omit older files. Compare recovered documents against their recorded hashes before returning the installation to service. Add `--skip-files` for the database alone.

## In a security review

- **Backup frequency:** daily, at 08:00 UTC.
- **Retention** keeps ready snapshots and their file versions for `BACKUP_KEEP_DAYS` (30 by default) and always retains the newest three ready snapshots.
- **Location and access:** a private Vercel Blob store chosen by the deployer, ideally in another Vercel team. Only its read-write token can read it.
- **Encryption:** Vercel Blob encrypts stored data at rest (see Vercel's security documentation). The database copy holds the same data as the database, including password hashes and the encrypted two-step sign-in keys, so treat the backup store's token like the database password.
- **Restore testing:** the procedure above, run by the deployer on a schedule they choose.
