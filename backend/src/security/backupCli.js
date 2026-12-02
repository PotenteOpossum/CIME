// npm run backup:keygen -- --out /media/offline-stick/cime-backup-key.txt
//     Creates an age key pair. Keep the private key file OFFLINE (two custodians, two
//     copies); put only the printed public key (age1…) in CIME_BACKUP_RECIPIENTS.
// npm run backup -- [--out-dir /srv/cime-backups] [--keep 14]
//     Encrypted backup of CIME_DATA_DIR (and DATABASE_URL). Default output directory:
//     CIME_BACKUP_DIR. Needs only the public key, so it can run unattended.
// npm run backup:verify -- <file> [--identity key.txt]
//     Decrypts and checks every file against the manifest, then deletes the copy.
// npm run backup:restore -- <file> --data-dir /new/dir [--identity key.txt]
//                          [--database-url postgres://…] [--overwrite-database]
//     Restores into a new data directory (and database). The platform then needs the
//     master key as usual (passphrase, vault or key file).
// Without --identity the private key is asked for on the terminal (it is not echoed).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBackup, generateBackupIdentity, readIdentityFile, restoreBackup, verifyBackup } from "./backup.js";
import { promptHidden } from "./cliKeys.js";

const [command, ...rest] = process.argv.slice(2);
const options = {};
const positional = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith("--")) {
    const name = rest[i].slice(2);
    if (["overwrite-database"].includes(name)) options[name] = true;
    else options[name] = rest[++i];
  } else positional.push(rest[i]);
}

async function identities() {
  if (options.identity) return readIdentityFile(options.identity);
  const value = (await promptHidden("Backup private key (AGE-SECRET-KEY-…): ")).trim();
  if (!value.startsWith("AGE-SECRET-KEY-")) throw new Error("That is not an age private key");
  return [value];
}

try {
  if (command === "keygen") {
    const { identity, recipient } = await generateBackupIdentity();
    const text = `# CIME backup private key, created ${new Date().toISOString()}\n# public key: ${recipient}\n${identity}\n`;
    if (options.out) {
      fs.writeFileSync(options.out, text, { mode: 0o600, flag: "wx" });
      console.log(`Private key written to ${options.out}. Store it offline; never copy it to the server.`);
    } else process.stdout.write(text);
    console.error(`Public key for CIME_BACKUP_RECIPIENTS: ${recipient}`);
  } else if (command === "create") {
    const outDir = options["out-dir"] || process.env.CIME_BACKUP_DIR;
    if (!outDir) throw new Error("Set CIME_BACKUP_DIR or pass --out-dir");
    const keep = Number(options.keep || process.env.CIME_BACKUP_KEEP || 0) || undefined;
    const result = await createBackup({ dataDir: process.env.CIME_DATA_DIR || "data", outDir, keep });
    console.log(`Backup written: ${result.file} (${Object.keys(result.manifest.files).length} files, ${result.manifest.storage})`);
    if (result.removed.length) console.log(`Removed old backups: ${result.removed.join(", ")}`);
  } else if (command === "verify" && positional[0]) {
    const result = await verifyBackup(positional[0], await identities(), options["scratch-dir"] || os.tmpdir());
    console.log(`Backup OK: ${result.files} files, ${result.manifest.storage}, created ${result.manifest.created_at}`);
  } else if (command === "restore" && positional[0] && options["data-dir"]) {
    const manifest = await restoreBackup(positional[0], await identities(), {
      dataDir: options["data-dir"],
      databaseUrl: options["database-url"],
      overwriteDatabase: Boolean(options["overwrite-database"]),
    });
    console.log(`Restored ${Object.keys(manifest.files).length} files from ${manifest.created_at} into ${path.resolve(options["data-dir"])}.`);
    console.log("Start the platform with CIME_DATA_DIR pointing there and unlock it with the master key.");
  } else {
    console.error("Usage: backup:keygen [--out file] | backup [--out-dir dir] [--keep n] | backup:verify <file> | backup:restore <file> --data-dir dir");
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
