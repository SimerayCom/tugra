# Disaster recovery & moving the hub

Tugra backs up your **apps and databases** (scheduled backups, offsite S3, volume backups). This page is
about the **control plane itself** — the Tugra hub's own state: how to move it to a new host, and how to
keep a recovery copy if the host running the hub dies.

To keep the panel up when that host fails, see [several hub copies](high-availability.md).

## What's at risk

The hub stores everything in one Docker volume plus the repo-root `.env`:

| What | Contents | Loss impact |
|---|---|---|
| Postgres volume (`tugra_pg`) | Users, teams, projects, servers, apps, deploy history, backup metadata, GitHub App connections, **encrypted** secrets/env/tokens | **Critical** — losing it loses your whole fleet's configuration |
| Redis volume (`tugra_redis`) | Job queues, live-metric cache, rate-limit counters | Rebuildable — schedules re-register on boot; safe to lose |
| `.env` (repo root) | `SECRETS_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, `HUB_SIGNING_KEY`, JWT secrets | **Critical** — the Postgres data is unusable without it (see below) |
| Backup destination keys | The data key of every encrypted backup destination (stored in Postgres, encrypted under `SECRETS_ENCRYPTION_KEY`) | **Critical for offsite backups** — without the key an encrypted S3 or SFTP backup cannot be read; see [Recovering destination keys](#recovering-destination-keys) |

> ⚠️ **The `.env` is part of your backup.** Secrets in Postgres are encrypted with data keys, and those data keys
> are stored in the same database **wrapped under `SECRETS_ENCRYPTION_KEY`**: a restored dump carries its
> wrapped data keys, so only the `.env` root is needed to open them (a dump on its own decrypts nothing). If
> you have rotated the `.env` passphrase, keep the previous one too — `SECRETS_ENCRYPTION_KEY_PREVIOUS` — until
> every backup taken under the old passphrase is obsolete: when restoring a pre-rotation backup under a
> post-rotation `.env`, put the old passphrase back in `SECRETS_ENCRYPTION_KEY_PREVIOUS` or restore the `.env`
> that was current at backup time; see [Rotating the secrets key](security.md#rotating-the-secrets-key). The
> pre-rotation-backup caveat now applies to the root passphrase only; rotating a data key in the panel never
> needs an old backup's key. A copied Postgres data dir still expects the original `POSTGRES_PASSWORD` — **the
> database is unusable without the same `.env`.** (`HUB_SIGNING_KEY` keeps the agent command-signing identity
> stable; agents pin the hub key per connection, so a changed one is re-pinned, not fatal, but keep it to avoid
> churn.) Store `.env` offsite and encrypted alongside every backup.

> The Docker **project name is `tugra`**, so the real volume names are `tugra_tugra_pg` / `tugra_tugra_redis`
> (the names above are the compose keys). The tooling below resolves them for you.

## Move to a new host — one command, no pg_dump

`scripts/hub-migrate.sh` packs the hub's whole state (Postgres volume + `.env` + `/etc/tugra`) into one
bundle and restores it on a fresh host. Everything — servers, apps, env, **GitHub App connections**, deploy
history — comes across and the hub continues exactly where it left off.

**On the OLD host** (from the install dir):

```sh
scripts/hub-migrate.sh pack --encrypt
# → writes tugra-hub-<date>.tar.enc (0600). Briefly stops the stack for a consistent copy, then restarts.
# While hub-api is still running it also exports destination-keys.json (plaintext backup keys, mode 600) into
# the bundle; if hub-api is down it warns and carries on (the keys are still in the Postgres volume). If some key
# cannot be decrypted the pack aborts before stopping anything, unless you pass --allow-incomplete-keys.
# (use --no-restart for a real move, to leave the old hub down and avoid two hubs commanding the same agents.)
```

Copy the bundle to the new host over a secure channel.

**On the NEW host** (install Tugra from the same release first so the compose file + images are present):

```sh
scripts/install.sh --restore-from tugra-hub-<date>.tar.enc
#   …or, on an already-installed checkout:
scripts/hub-migrate.sh unpack tugra-hub-<date>.tar.enc
```

It validates the bundle (architecture, Postgres major, per-part checksums) **before touching anything**, backs
up the old `.env`, restores the `.env` + Postgres volume, then boots Postgres and **verifies the credentials
over a password-authenticated connection** (and that the data is non-empty) before starting the rest. It ends
with a cutover checklist. The hub runs `prisma migrate deploy` on boot, so a bundle from an older schema
migrates forward automatically.

**After restore — cutover:**

1. Point your hub's DNS / `HUB_PUBLIC_URL` at the new host. If the hostname is unchanged, agents on your
   other servers reconnect on their own within ~30s (they dial out to the hub; nothing to do per server).
2. If the hostname/IP **changed**, re-run `scripts/install.sh --domain <new-host>` on the new host
   (idempotent — it keeps your secrets and rewrites the URLs), then re-run the agent install one-liner on
   each server and update your GitHub App's webhook/callback URL in GitHub.
3. If the old host served the panel over HTTPS (`PANEL_TLS=1`), re-run `scripts/install.sh` (no args) on the
   new host to re-provision the bundled TLS proxy — it is a standalone container, not part of the move.

> **What the move does and does not carry.** It carries the whole **control plane** — every server, app,
> env value, GitHub App connection and deploy-history row. It does **not** carry app **containers or their
> volume data**: apps on your remote servers keep running and reconnect untouched, but any app on the hub's
> own "This machine" server must be moved with Tugra's per-app/volume backups or redeployed on the new host
> (`pack` warns you if any exist). The TLS proxy, host firewall and DNS are also not carried.

> **Constraints of the no-pg_dump path:** a raw Postgres data dir is only portable to the **same CPU
> architecture** and the **same Postgres major version** (both ends share the pinned `postgres:16-alpine`).
> `unpack` checks both and refuses a mismatch — use the dump path below instead if you are changing arch.
> Redis is excluded by default (rebuildable); add `--include-redis` to carry it.

## Keep a recovery copy (scheduled)

**In-app (recommended):** Settings → Instance → **Control-plane backup** schedules a dump of Tugra's own
database to a destination (this server's disk, an S3 bucket, or a directory on an SFTP server) and prunes to a retention count. It runs on
the local agent and is **always gpg-encrypted** with a key derived from `SECRETS_ENCRYPTION_KEY` — so the
dump is safe to ship to S3, but it **can only be decrypted with your `.env`** (keep it offsite). Restoring an
in-app backup: decrypt first (see below). The `.env` is deliberately never bundled. The schedule can be an
interval or a cron (at most hourly), and old dumps are pruned by count, age (`retentionDays`) and total size
(`maxSizeGb`, newest always kept). The dump contains your destination rows, whose data keys are protected by the same
`.env` key, so that key unlocks `.env -> hub dump -> destination keys -> S3 or SFTP objects`.

Or do it yourself with a plain `pg_dump` (version/arch independent, smaller), from the install directory
without stopping Tugra:

```sh
docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres \
  pg_dump -U tugra -Fc tugra > "tugra-hub-$(date +%F).dump"
```

Automate with cron (daily, keep 14 days) and **copy each dump + your `.env` offsite** (S3/rsync/another host)
— a backup on the same dying disk is not a backup:

```cron
0 3 * * *  cd /opt/tugra && docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres pg_dump -U tugra -Fc tugra > /var/backups/tugra/hub-$(date +\%F).dump && find /var/backups/tugra -name 'hub-*.dump' -mtime +14 -delete
# then ship /var/backups/tugra + /opt/tugra/.env offsite (rclone/aws s3 sync/borg …)
```

## Restore from a dump (fresh host, or arch/version change)

1. Install Tugra normally (`scripts/install.sh`), then **replace the generated `.env` with your backed-up
   `.env`** (so `SECRETS_ENCRYPTION_KEY`, `HUB_SIGNING_KEY`, `POSTGRES_PASSWORD` match the dump).
2. Stop what uses the database, then restore the dump. It replaces the whole hub database:

   ```sh
   docker compose --env-file .env -f deploy/docker-compose.yml up -d postgres
   docker compose --env-file .env -f deploy/docker-compose.yml stop hub-api web agent
   docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres \
     pg_restore -U tugra -d postgres --clean --if-exists --create < tugra-hub-YYYY-MM-DD.dump
   ```
3. Start the rest (`… up -d`). `prisma migrate deploy` runs on boot, so an older-schema dump is migrated
   forward automatically.
4. Cut over DNS / agents as in the move checklist above.

### Restoring a pre-update snapshot

Every update (the in-app **Update now** and `git pull && ./scripts/install.sh` on a running stack) first writes
`backups/pre-update-<from>-to-<to>-<UTC>.dump` and a matching `.env` copy (see [Upgrade](upgrade.md)). An update that also replaced
the compose file or scripts keeps the previous copies in `backups/host-files-<from>-to-<to>-<UTC>/` (restored automatically when
the update fails).

Everything done in the panel after the update is lost with this, so read [Before you go back](#before-you-go-back-to-an-older-version)
first. The report of the update in *Settings → Updates* shows the same steps with the names filled in. From the install directory:

1. Choose the snapshot and keep the `.env` you have now:

   ```sh
   SNAPSHOT=$(ls -t backups/pre-update-<from>-to-<to>-*.dump | head -n 1); echo "$SNAPSHOT"
   cp -p .env .env.before-going-back
   ```
2. Stop the app containers, then put the `.env` from before the update back (it names the old version):

   ```sh
   docker compose --env-file .env -f deploy/docker-compose.yml stop hub-api web agent
   cp -p "${SNAPSHOT%.dump}.env" .env
   ```
3. Only when the update replaced the compose file or scripts, put the previous copies back:

   ```sh
   cp -a backups/host-files-<from>-to-<to>-<UTC>/files/. ./
   ```
4. Restore the database, turn automatic updates off (otherwise the panel installs the newer release again) and start the old version:

   ```sh
   docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres \
     pg_restore -U tugra -d postgres --clean --if-exists --create < "$SNAPSHOT"
   docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres \
     psql -U tugra -d tugra -c 'UPDATE "InstanceSettings" SET "autoUpdate" = false'
   docker compose --env-file .env -f deploy/docker-compose.yml up -d
   ```

`-d postgres … --create` is needed: it replaces the database as a whole. A restore into the existing `tugra` database leaves the tables
that the newer version added, and the next update then stops on them.

### Before you go back to an older version

An older version does not know what a newer one added. While the newer version still runs:

- **Members whose role is limited to projects:** remove them from the team, or give them the *Viewer* role with the projects you choose.
- **Volume backups that start the app again before the upload:** set them to stop the app for the whole backup.
- **Deployments that wait for an approval, a passed test or the end of a freeze:** cancel them. The older version does not know these
  checks: it starts what waits, and every new deployment too.
- **Write-only variables:** the older version shows their values again to everyone who may read variables. Take out the ones that these
  people must not see.
- **Monitors for scheduled jobs:** pause them.
- **Status pages:** delete all but one of each team that has several. The older version shows one of them, and its *Delete page* deletes all.
- **A DNS switch with DigitalOcean** that is still open: finish it or undo it.
- **Servers that refuse signed scripts for cleanup:** take `cleanup` out of `/etc/tugra/agent-catalog-only`.
- Turn automatic updates off, and wait until no backup, restore or deployment runs.

The first four matter most when you put the older version back and keep the database. These settings came after 0.1.0-beta.105, so they
concern a return to that version or an earlier one.

### Restoring an in-app (gpg-encrypted) backup

The in-app backups are `tugra-hub-<ts>.dump.gz.gpg`. Decrypt
and decompress them into `pg_restore`, deriving the passphrase from the same `.env`. This replaces the whole hub database, so stop what
uses it first and start it again afterwards (`… up -d`):

```sh
docker compose --env-file .env -f deploy/docker-compose.yml stop hub-api web agent
PASS=$(printf %s tugra-hub-backup-v1 | openssl dgst -sha256 -hmac "$SECRETS_ENCRYPTION_KEY" | awk '{print $NF}')
gpg --batch --passphrase "$PASS" -d tugra-hub-<ts>.dump.gz.gpg | gunzip \
  | docker compose --env-file .env -f deploy/docker-compose.yml exec -T postgres \
      pg_restore -U tugra -d postgres --clean --if-exists --create
```

## Recovering destination keys

Encrypted backup destinations are the default for new destinations. Each has its own random data key, shown once
when the destination is created ("save this key" dialog, or the `recoveryKey` field of the create response). You
have three ways to get a key back later:

1. **Sealed export (instance owner).** Settings → Instance → Control-plane backup → **Export encryption keys**
   asks for a passphrase (12+ characters) and downloads `tugra-destination-keys-<date>.enc`. It holds every
   encrypted destination's key and the hub-backup passphrase, but no S3 credentials. Open it with:

   ```sh
   openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -in tugra-destination-keys-<date>.enc | jq
   ```

2. **The migration bundle.** `scripts/hub-migrate.sh pack` includes `destination-keys.json` (mode 600) when hub-api
   is running; `unpack` puts it next to the restored `.env` (delete it after verifying a restore).
3. **From the database.** The keys are in Postgres, encrypted under `SECRETS_ENCRYPTION_KEY`; on a running hub run
   `docker compose --env-file .env -f deploy/docker-compose.yml exec -T hub-api node dist/scripts/export-destination-keys.js`.

Treat all of these like the `.env`. To decrypt a backup by hand with a key (`$KEY`):

```sh
# S3 object (MinIO client)
mc cat <alias>/<bucket>/<prefix>/<id>/<file>.gpg | gpg --batch --passphrase "$KEY" -d | gunzip > restored.dump
# local file
gpg --batch --passphrase "$KEY" -d /etc/tugra/backups/<id>/<file>.gpg | gunzip > restored.dump
```

Deleting an encrypted destination destroys its key, so Tugra refuses (409) while it still has successful backups
unless you pass `?discardBackups=true`. The "server disk" default (no destination) is not encrypted.

## Notes

- `tugra_redis` needs no restore — the schedulers re-register their repeatable jobs on boot.
- This protects the **control plane**. Your apps' own data is covered by Tugra's per-database and volume
  backups (see the app/database backup settings in the UI). Volume backups are **file-level copies of the
  running volume** (not point-in-time snapshots); for a database prefer its per-database backup, which is
  transaction-consistent. Where a consistent copy matters more than the app staying up during it, tick **Stop the app
  while a volume is copied**: the containers that use the volume are stopped for its copy and started again right
  after, even when the copy fails (API `quiesce: "stop"`; database dumps are not affected). With **Start it again before the
  upload** as well (API `quiesce: "snapshot"`) the volume is copied on the server's own disk first and the backup is uploaded from
  that copy, so the app is down for a local copy only. It needs free space for one more copy of the volume and 1 GB beside it (for two when the backup is kept on this server); without
  it the backup fails before the app is stopped. A backup that stops the app runs alone on its volume and on the containers that
  use it: another one at the same time, or a server that cannot lock the volume, fails before anything is stopped. An app in a cluster is always copied while it runs, because Swarm replaces a stopped
  task at once. A compose app's named volumes are backed up the same way (never an `external: true`
  volume). For a database inside a compose stack, add a **database dump** on the app's volume backups card: a
  dump command run in the service's container (templates for PostgreSQL, MySQL, MariaDB and MongoDB read the
  credentials from the container's own environment) and a restore command that reads the dump on its standard
  input. Dumps are stored, encrypted, kept and restored like the volume backups.
- Volume backups and restores of an app in a cluster run on the server that holds its data. When that server is not
  recorded yet, deploy the app once. A restore over a volume that the app is running on in a cluster is refused (`409`,
  `volume_in_use`): stop the app first.
- A volume backup fails instead of saving nothing when the server does not have the volume, or when the volume is empty
  although earlier backups of it have files. The earlier backups of that volume are then kept, whatever the retention
  says, until a backup of it works again. If the volume is meant to be empty, delete those earlier backups.
- A managed-Postgres deployment (external `DATABASE_URL`) shifts hub DR to your database provider's backups;
  the `.env` caveat still applies, and the volume-move path does not apply (there is no local `tugra_pg`).
