# Rolling out encryption at rest on coss-s02

This runbook moves the existing production installation (Podman, user systemd services, PostgreSQL 16, user `arthur`) to the encrypted version. Read [SECURITY.md](../SECURITY.md) first.

Steps marked **TO CONFIRM** depend on how the server is set up today. The repository does not contain the image build or the unit files, so step 1 collects that information before anything changes.

## 0. Decisions before starting

| Decision | Options | Notes |
| --- | --- | --- |
| Master key provider | `unlock` (recommended to start), `vault` | `unlock`: after every restart or reboot, someone runs `npm run unlock` and CIME answers 503 until then. `vault` restarts unattended but needs a Vault/OpenBao on another machine. You can switch later with `keys rewrap`. |
| Passphrase custodians | two people | Each keeps the passphrase in a password manager. Losing it means **losing all data**. |
| Backup key custodians | two people, offline | The private age key is generated on an offline machine and is never on the server. |
| Backup destination | off-host, ideally write-once | The ETH backup service or another host. Backups are encrypted, so the storage does not need to be trusted. |
| Maintenance window | about 30 min | No experiment may be running: check that no run is `active` or `starting`. |

## 1. Inventory (read-only, no change)

Run on coss-s02 as `arthur` and keep the output for the change record. Nothing here changes the system.

```bash
systemctl --user cat cime-platform.service cime-db.service
```

```bash
podman ps --format '{{.Names}} {{.Image}} {{.Status}}'
```

```bash
podman inspect cime-platform --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{println}}{{end}}'
```

```bash
podman inspect cime-platform --format '{{range .Config.Env}}{{println .}}{{end}}' | cut -d= -f1 | sort
```

The last command prints variable **names** only, never values.

```bash
podman exec cime-platform sh -c 'node --version; command -v pg_dump && pg_dump --version'
```

```bash
podman exec cime-db psql -U postgres -Atc "show server_version; show password_encryption; show listen_addresses; show archive_mode; show log_statement; show log_min_duration_statement"
```

```bash
lsblk -o NAME,TYPE,FSTYPE,SIZE,MOUNTPOINT
```

```bash
systemctl --user list-timers --all; crontab -l
```

```bash
journalctl --user -u cime-platform.service --disk-usage
```

Check and write down:
- [ ] Where the data directory and the PostgreSQL data live on the host (mounts).
- [ ] Which env file or unit sets the environment.
- [ ] Whether `pg_dump` exists **in the platform image** and its major version is ≥ the server's (16). If not, the image build must add the PostgreSQL 16 client. **TO CONFIRM**
- [ ] `archive_mode`. If WAL archiving is on, the archive holds plain-text history and must be handled in step 7.
- [ ] Whether the VM disk is encrypted by ETH (ask ETH IT if `lsblk` shows no `crypt` layer). This matters for leftovers in freed disk blocks (step 7).
- [ ] Existing backups or cron jobs that copy the database or data directory in plain text.
- [ ] Old copies on the host: `find ~ -name '*.db' -o -name '*.jsonl' -o -name '*.dump' -o -name '*.sql' 2>/dev/null`. Earlier deployments, pm2 logs, exports.

## 2. Prepare (no downtime)

1. **Backup key, on an offline machine** with Node 22 and a checkout of this commit:
   ```bash
   npm --prefix backend run backup:keygen -- --out /media/offline/cime-backup-key.txt
   ```
   Make the second copy and record the public key `age1…` it prints.
2. **Build the new image** from this commit with the existing procedure. **TO CONFIRM** Add the PostgreSQL 16 client (`pg_dump`, `pg_restore`) if step 1 showed it is missing. Tag it separately (e.g. `localhost/cime:encrypted`) so the current image stays available for rollback.
3. **Backup directory**, on a host path mounted into the container:
   ```bash
   install -d -m 700 /srv/cime-backups
   ```
   **TO CONFIRM** Choose the path and the mount, and how backups are copied off-host.
4. **Environment additions** in the platform's env file:
   ```
   CIME_KEY_PROVIDER=unlock
   CIME_ENCRYPTION=required
   CIME_BACKUP_RECIPIENTS=age1…        # both custodians' public keys, or one shared key
   CIME_BACKUP_DIR=/backups            # path inside the container
   CIME_BACKUP_KEEP=14
   ```
5. **PostgreSQL settings** (confirm or set):
   - `password_encryption = scram-sha-256`, and `scram-sha-256` (not `trust` or `md5`) in `pg_hba.conf` for the CIME user;
   - `listen_addresses` limited to the pod or localhost;
   - `log_statement = none`.

   Participant values arrive at PostgreSQL already encrypted, so PostgreSQL logs and temporary files no longer see plain text. Server-side TDE (pg_tde) and a tmpfs for `pgsql_tmp` are therefore not needed for confidentiality.

## 3. Safety copy of the current state

Take it **before** the switch. It holds plain text, so encrypt it right away, using the public key only.

```bash
systemctl --user stop cime-platform.service
```

Then make the copy with the **new** image, which has the backup tool. It creates a consistent `pg_dump` plus the data directory and encrypts both to the offline key. **TO CONFIRM** Use the mounts and env from step 1.

```bash
podman run --rm --env-file <platform env file> -v <data mount> -v /srv/cime-backups:/backups localhost/cime:encrypted npm --prefix /app/backend run backup -- --out-dir /backups
```

On the **offline machine**, verify the copy:

```bash
npm --prefix backend run backup:verify -- <file> --identity /media/offline/cime-backup-key.txt
```

Do not continue until verification passes. This file is also the rollback path.

## 4. Switch

The platform is still stopped from step 3. **TO CONFIRM** Point `cime-platform.service` at the new image with the existing procedure, then start it:

```bash
systemctl --user start cime-platform.service
```

`/api/health` and every request now answer 503 `locked`. Initialise the master key, typing the passphrase twice. Only the very first time uses `--init`:

```bash
podman exec -it cime-platform npm --prefix /app/backend run unlock -- --init
```

What happens next, automatically:
- The platform database (accounts) is encrypted in place, in one transaction, then compacted (`VACUUM FULL`).
- In the background, every run schema still in plain text is opened by its engine one at a time, encrypted, compacted and closed again. The service keeps serving meanwhile. The log reports `Encrypted N stored run(s) at rest`.

Watch it:

```bash
journalctl --user -u cime-platform.service -f
```

## 5. Verify

```bash
podman exec cime-platform npm --prefix /app/backend run check:at-rest
```

This reads every encrypted column in the platform and in every run schema directly from PostgreSQL, read-only and without keys. It must end with `0 in plain text`. A run listed as `not migrated yet` is still waiting for the background pass. Run the check again after the log line in step 4. A run whose engine fails to start is logged as `Encrypting stored run failed` and retried at every start.

Then, as a researcher, open an old run and a recent run in the console, check messages, statistics and the export, and complete one short Test Lab-style run in a test decision.

## 6. Backups

1. Install `deploy/systemd/cime-backup.service` and `.timer` as user units (**TO CONFIRM**: container name and paths), then:
   ```bash
   systemctl --user daemon-reload && systemctl --user enable --now cime-backup.timer
   ```
2. Trigger one run now and verify it **on the offline machine**:
   ```bash
   systemctl --user start cime-backup.service
   ```
3. Restore drill, at least once now and then every term: restore into a scratch database and data directory with `backup:restore`, start a platform on them, unlock, and open a run.
4. Set up the off-host copy of `/srv/cime-backups`.

## 7. Remove plain-text leftovers

Encryption protects everything written from now on. Copies made **before** the switch must be removed deliberately:
- [ ] **Old plain backups and dumps** found in step 1: delete them, after the encrypted backup in step 3 has been verified.
- [ ] **WAL archive** (if `archive_mode` was on): delete the segments and base backups from before the switch, and start a new base backup.
- [ ] **System journal**: engine errors from before the switch could quote participant text. Vacuum the user journal:
  ```bash
  journalctl --user --rotate && journalctl --user --vacuum-time=1s
  ```
  Ask ETH IT if the system journal also keeps these entries.
- [ ] **Old files in the data directory**: decision logs are re-encrypted on first read. List the remaining files and review them:
  ```bash
  find <data dir> -type f ! -path '*/agent-config/*' ! -path '*/prompts/*' -exec sh -c 'printf "%s  %s\n" "$(head -c 8 "$1" | tr -cd "[:print:]")" "$1"' _ {} \;
  ```
  Whole encrypted files start with `CIMEENC1`, and encrypted logs start with `enc:v1:`. Anything else that is not researcher configuration is a plain leftover from before the switch. Remove it after review. **TO CONFIRM**
- [ ] **Freed disk blocks**: `VACUUM FULL` writes new files, but the blocks of the old files are only freed, not wiped. If the VM disk is not encrypted, the cleanest removal is: restore the verified encrypted backup into a **new** PostgreSQL volume, switch to it, delete the old volume, and run `fstrim`. Otherwise record this as accepted residual risk with the date of the switch.

## Rollback

- **Before `unlock --init`:** stop the service, point it back at the old image and start it. No data was changed.
- **After the switch:** the old image cannot read encrypted data. Restore the step 3 backup into the old setup:
  1. `backup:restore` into a new data directory and an empty database (`--database-url`, `--overwrite-database` only for that empty database).
  2. Run the old image on them.

  Data written after the switch is lost on this path. Prefer fixing forward.

## Afterwards (routine)

- After every restart or reboot: `podman exec -it cime-platform npm --prefix /app/backend run unlock`.
- A custodian leaves or the passphrase may be known: stop the platform, then:
  ```bash
  podman run --rm -it … npm --prefix /app/backend run keys -- rewrap --to unlock
  ```
- Periodically:
  ```bash
  podman exec cime-platform npm --prefix /app/backend run check:at-rest
  ```
  Also run a restore drill each term.
