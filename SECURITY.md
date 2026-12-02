# CIME data protection

This document describes how CIME protects participant data at rest: what is encrypted, where keys live, how operators unlock, rotate keys and back up, and what remains outside this protection.

## What is encrypted

CIME encrypts participant data **in the application, before it reaches the disk**. The protection does not depend on disk or volume encryption. It covers SQLite and PostgreSQL in the same way.

| Data | Where | Protection |
| --- | --- | --- |
| Chat messages, free-text answers, write-in options, profiles, recaps, decision texts, AI analyses and embeddings, LLM prompts/responses, survey answers | run database (`runs/<id>/chat.db` or the run schema) | AES-256-GCM per value with the run's data key (`enc:v1:`) |
| Prolific PID, study and session IDs | run database | deterministic AES-256-GCM (`enc:d1:`) so exact lookups and UNIQUE constraints still work |
| Researcher account e-mail (lookup) and name | platform database | as above, with the platform data key |
| Decision log, legacy-import snapshot, imported legacy logs | `runs/<id>/logs/…` | whole-file AES-256-GCM (`CIMEENC1`), 0600, atomic writes |
| Engine error output | `runs/<id>/logs/engine-errors.log` | one encrypted line per entry. The system journal only learns that an error happened |
| Account mail outbox (verification/reset links) | `mail/outbox.jsonl` | one encrypted line per message |
| Backups | anywhere, e.g. `CIME_BACKUP_DIR` | age (X25519) to offline keys, on top of the field encryption inside |

The complete list of encrypted columns is the registry in `backend/src/security/sqlPolicy.js`.

**Not encrypted, by design:**
- Researcher-authored configuration: questions, topics, scenario texts, topic description incl. images, prompts, agent settings.
- Numeric IDs, timestamps, phase/state fields.
- Vote choices, which are references to researcher-defined options.

All of these are needed in plain form to run the process, and they contain no participant-authored content.

## How it is enforced

- **One database wrapper** (`security/protectedDb.js`) encrypts every parameter bound to an encrypted column and decrypts every encrypted value it reads. Application code uses the wrapper and never sees ciphertext.
- **A SQL policy analyser** (`security/sqlPolicy.js`) refuses statements that would compute on ciphertext:
  - comparisons, `LIKE`, `ORDER BY`, `GROUP BY`, `DISTINCT` and functions on encrypted columns;
  - `INSERT` statements without a column list.

  Such logic runs in JavaScript on decrypted rows instead (`services/encryptedQueries.js`).
- **A static scan** (`npm run check:sql`, run in CI) checks every SQL string in the code base against the policy.
- **Plain text is never accepted silently:**
  - Reading plain text from an encrypted column raises an error while encryption is on.
  - Production refuses to start without keys.
  - The supervisor process starts *locked* and never falls back to plain text.
- **No other writes:** a test (`test/file-writes.test.js`) fails if code writes files other than through `security/secureFiles.js` or the reviewed configuration sites.
- **Old plaintext is removed:**
  - Existing plain-text databases are encrypted in place on first start, in one verified transaction.
  - After unlocking, the supervisor goes through every stored run that is not encrypted yet, one at a time, in the background. Old runs are encrypted without anyone opening them, and engines started only for this are stopped again.
  - Afterwards each database is compacted (SQLite `VACUUM` with `secure_delete`, PostgreSQL `VACUUM FULL`), so the replaced plain values do not survive in free pages or the WAL.
  - `npm run check:at-rest` verifies the result on a live installation. It reads every encrypted column of the platform and of every run, read-only and without keys, and exits 1 if any plain value remains.

## Keys

```
master key (in memory only)
  └─ wraps ─ platform data key(s)       accounts
  └─ wraps ─ run:<id> data key(s)       everything of one run
```

- Data keys are random 256-bit keys, stored only wrapped (AES-256-GCM, bound to their key ID) in `encryption_keys`.
- A check value in `encryption_master` detects a wrong master key before any data is touched.
- An engine process receives **only its own run's keys**, from the supervisor over a private pipe. Keys never pass through environment variables or files.
- **Deleting a run destroys its keys** (crypto-shredding). Copies of its data in backups become unreadable once the backups that still hold the keys have expired.

### Master key providers (`CIME_KEY_PROVIDER`)

| Provider | Use | Where the master key is |
| --- | --- | --- |
| `unlock` (production default) | an operator unlocks after every start | derived from a passphrase (scrypt, N=2¹⁷) and held only in memory |
| `vault` | unattended restarts | HashiCorp Vault / OpenBao KV v2 on another machine (`VAULT_ADDR` over HTTPS, `CIME_VAULT_SECRET_PATH`, `CIME_VAULT_TOKEN_FILE` 0600) |
| `file` | development, tests | a 0600 key file. In production only with `CIME_ALLOW_KEY_FILE=true`, because the key then sits next to the data |
| `none` | development only | refused when `NODE_ENV=production` or `CIME_ENCRYPTION=required` |

## Operations

All commands run in `backend/`. In the container, run them as `podman exec -it <container> npm --prefix /app/backend run …`.

### First start and unlocking (`unlock` provider)

```bash
npm run unlock -- --init
```

The `--init` form is only for the very first start. It asks for the passphrase twice. Use at least 16 characters; a long random passphrase is better. Keep it in two separate safe places.

```bash
npm run unlock
```

Run this after every later restart.

- **While locked:** every HTTP request answers 503 `locked`, and `/api/health` reports it.
- **Unlock socket:** the passphrase is sent through `<data dir>/unlock.sock`, which is owner-only and is removed after unlocking.
- **Wrong passphrases:** they are refused and slowed down, from 1 s up to 5 min.
- **No accidental second key:** a wrong passphrase can never initialise a new key, because initialisation needs `--init`.

### Key administration (platform stopped)

```bash
npm run keys -- status
```

```bash
npm run keys -- rewrap --to unlock
```

`rewrap` sets a new master key (`--to unlock|file|vault`): a new passphrase, a new key file (`--key-file`), or the key now stored in the vault. Use it when a custodian leaves, a passphrase may have leaked, or to switch provider. It touches no participant data.

```bash
npm run keys -- rotate <run id> --reencrypt
```

`rotate` adds a new data key version for a run or for `platform`. With `--reencrypt` it re-encrypts all values to the new version and compacts the database. Lookup values keep the first version so that exact matching keeps working.

### Reading encrypted files (safe while running)

```bash
npm run secure:read -- engine-log <run id>
```

```bash
npm run secure:read -- decision-log <run id>
```

```bash
npm run secure:read -- outbox
```

### Backups

```bash
npm run backup:keygen -- --out /media/offline/cime-backup-key.txt
```

Run `backup:keygen` once, on an offline machine. Keep the private key offline, with two copies held by two people. Put only the printed public key (`age1…`) in `CIME_BACKUP_RECIPIENTS`. Several keys can be listed.

```bash
npm run backup
```

The daily backup:
- takes consistent SQLite snapshots, or `pg_dump` with the password passed only via the environment;
- streams tar into the age encryptor, so no unencrypted archive is ever written;
- writes a 0600 file in `CIME_BACKUP_DIR`;
- keeps `CIME_BACKUP_KEEP` backups.

Templates for the systemd timer are in `deploy/systemd/`.

```bash
npm run backup:verify -- <file> --identity key.txt
```

```bash
npm run backup:restore -- <file> --identity key.txt --data-dir /new/dir --database-url postgres://…
```

What restore does:
- It writes into a new, empty directory, and into a database that holds no CIME platform unless `--overwrite-database` is given.
- It checks every archive entry: only plain files, no links, no `..`, every SHA-256 hash in the manifest matches.
- The restored platform then needs the **master key** as usual. A backup alone is not enough to read participant data.

Without CIME, a backup can also be opened with the standard tools:

```bash
age -d -i key.txt backup.age | tar -x
```

Test a restore regularly (`backup:verify` covers decryption and integrity).

## Threat model

**Protected:** someone who obtains the disk, a database dump, a copy of the data directory, a backup or a log file. Without the master key and the offline backup key they get ciphertext only. This holds for stolen backup media, a misplaced copy, a database exposed by mistake, and an administrator of another service on the same host who can read files.

**Not protected by this layer (handled elsewhere or accepted):**
- **Someone with control of the running server while it is unlocked** (root, or the CIME account) can read the keys from memory. Mitigations: least-privilege accounts, rootless Podman, SSH hardening, and restarting into the locked state after an incident (`unlock` provider).
- **The LLM provider receives plain text.** That is necessary for facilitation and analysis. The DeSciL endpoints and their data-processing terms apply.
- **Metadata stays readable:** timestamps, message counts, room membership and vote choices.
- **Integrity against an attacker who can write the database** is limited. Values are authenticated and bound to their key, but not to their row, so such an attacker could swap encrypted cells within the same run. The goal of this layer is confidentiality.
- **Backups have no sender authentication.** age does not authenticate who created a file. Restores check the archive structure and hashes, and backups should be stored write-once.
- **Browsers:** while a page is open, the researcher console holds run data only in memory. It never writes room or participant lists to browser storage, and it removes copies left by earlier versions. What it does store is the researcher's own drafts and simulation settings (`localStorage`) and the session token (`sessionStorage`). The participant app keeps its own session token and room metadata in `sessionStorage`, which is scoped to the tab and cleared when it closes. Data shown on screen can still reach the browser's memory and swap, so use managed devices.
- **Researcher configuration is plain text,** including the topic description images.

The first switch of an existing installation, including removal of plain copies made before it, is described step by step in [deploy/ENCRYPTION-ROLLOUT.md](deploy/ENCRYPTION-ROLLOUT.md).

## Verification

- `npm test` runs the suite with encryption required. `npm run test:plaintext` runs it in plain development mode.
- Dedicated tests cover:
  - envelope, policy and wrapper (`crypto-core`);
  - in-place migration without leftovers (`encryption-migration`), and encryption of stored runs at start on SQLite and PostgreSQL (`stored-runs-encryption`, `stored-runs-postgres`);
  - AI quality metrics as background jobs that send only decrypted text to the model and store their results encrypted (`quality-jobs`);
  - encrypted files (`secure-files`);
  - unlock end to end (`unlock`);
  - key rotation and rewrap (`keys-cli`, `reencrypt`);
  - backups (`backup`, plus `backup-postgres` against real PostgreSQL in CI);
  - the file-write guard (`file-writes`).
- Full CIME and Simplified CIME were run end to end in the Test Lab with encryption required, on both the participant and the researcher side, including quality metrics and the research export. A leak scan then searched every file of the data directory, DB, WAL, logs and backups for every decrypted participant value and found none.
