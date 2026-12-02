import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { Encrypter } from "age-encryption";

process.env.DATABASE_URL = "";
const { createBackup, generateBackupIdentity, pruneBackups, restoreBackup, verifyBackup } = await import("../src/security/backup.js");
const run = promisify(execFile);
const CANARY = "Canary-backup-account-5d21";

// A platform data directory created the way the platform creates it, with encryption.
const setupScript = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["owner", "owner@example.test", "${CANARY}", "hash", "now"]);
  await store.close();
`;
const readScript = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  const [account] = await store.query("SELECT name FROM accounts WHERE id = 'owner'");
  process.stdout.write(account.name);
  await store.close();
`;

test("encrypted backup, verification and restore drill", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-backup-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, "data");
  const outDir = path.join(directory, "backups");
  const keyFile = path.join(directory, "master.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  const env = { ...process.env, DATABASE_URL: "", CIME_DATA_DIR: dataDir, CIME_KEY_PROVIDER: "file", CIME_MASTER_KEY_FILE: keyFile };
  await run(process.execPath, ["--input-type=module", "-e", setupScript], { env });
  // Run files: a SQLite engine database and a run log.
  const runDir = path.join(dataDir, "runs", "11111111-2222-4333-8444-555555555555");
  await fs.mkdir(path.join(runDir, "logs"), { recursive: true });
  const chat = new Database(path.join(runDir, "chat.db"));
  chat.pragma("journal_mode = WAL");
  chat.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT)");
  chat.prepare("INSERT INTO messages (text) VALUES (?)").run("enc:v1:placeholder");
  // Left open on purpose: the backup must snapshot a live WAL database.
  t.after(() => chat.close());
  await fs.writeFile(path.join(runDir, "logs", "engine-errors.log"), "enc:v1:line\n");

  const { identity, recipient } = await generateBackupIdentity();
  const { identity: otherIdentity } = await generateBackupIdentity();
  const result = await createBackup({ dataDir, outDir, recipients: [recipient] });
  assert.equal((await fs.stat(result.file)).mode & 0o777, 0o600);
  const bytes = await fs.readFile(result.file);
  assert.match(bytes.subarray(0, 40).toString(), /^age-encryption\.org\/v1/);
  assert.equal(bytes.includes(Buffer.from(CANARY)), false);
  assert.equal(bytes.includes(Buffer.from("CREATE TABLE")), false, "no readable database content");
  assert.ok(result.manifest.files["platform.db"]);
  assert.ok(result.manifest.files[`runs/${path.basename(runDir)}/chat.db`]);
  assert.equal(result.manifest.files["platform.lock"], undefined, "the lock file is not backed up");
  await assert.rejects(fs.access(path.join(dataDir, ".backup-staging")), "staging is removed");

  // The standard age CLI format: verification with the right key only.
  assert.equal((await verifyBackup(result.file, [identity], directory)).files, Object.keys(result.manifest.files).length);
  await assert.rejects(verifyBackup(result.file, [otherIdentity], directory));

  // Tampering with the ciphertext is detected.
  const tampered = path.join(directory, "tampered.age");
  const copy = Buffer.from(bytes);
  copy[copy.length - 100] ^= 1;
  await fs.writeFile(tampered, copy);
  await assert.rejects(verifyBackup(tampered, [identity], directory));

  // Restore into a fresh directory and read the account with the master key.
  const restored = path.join(directory, "restored");
  await restoreBackup(result.file, [identity], { dataDir: restored });
  await assert.rejects(fs.access(path.join(restored, "manifest.json")));
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", readScript], { env: { ...env, CIME_DATA_DIR: restored } });
  assert.equal(stdout, CANARY);
  const restoredChat = new Database(path.join(restored, "runs", path.basename(runDir), "chat.db"), { readonly: true });
  assert.equal(restoredChat.prepare("SELECT text FROM messages").get().text, "enc:v1:placeholder");
  restoredChat.close();
  await assert.rejects(restoreBackup(result.file, [identity], { dataDir: restored }), /not empty/);

  // Without the master key the restored data stays unreadable.
  const wrongKey = path.join(directory, "wrong.key");
  writeFileSync(wrongKey, randomBytes(32).toString("hex"), { mode: 0o600 });
  await assert.rejects(run(process.execPath, ["--input-type=module", "-e", readScript], { env: { ...env, CIME_DATA_DIR: restored, CIME_MASTER_KEY_FILE: wrongKey } }));
});

test("restores reject archives with links or paths outside the target", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-backup-evil-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { identity, recipient } = await generateBackupIdentity();
  const source = path.join(directory, "source");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "manifest.json"), JSON.stringify({ format: "cime-backup-v1", storage: "sqlite", files: {} }));
  await fs.symlink("/etc", path.join(source, "escape"));
  const tar = execFileSync("tar", ["-cf", "-", "-C", source, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const encrypter = new Encrypter();
  encrypter.addRecipient(recipient);
  const file = path.join(directory, "evil.age");
  await fs.writeFile(file, await encrypter.encrypt(new Uint8Array(tar)));
  await assert.rejects(restoreBackup(file, [identity], { dataDir: path.join(directory, "target") }), /link or special file|unlisted/);
});

test("old backups are pruned by name order", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-backup-prune-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const day of ["01", "02", "03", "04"]) await fs.writeFile(path.join(directory, `cime-backup-202612${day}T020000Z.age`), "x");
  await fs.writeFile(path.join(directory, "unrelated.txt"), "x");
  assert.deepEqual(pruneBackups(directory, 2), ["cime-backup-20261201T020000Z.age", "cime-backup-20261202T020000Z.age"]);
  assert.deepEqual((await fs.readdir(directory)).sort(), ["cime-backup-20261203T020000Z.age", "cime-backup-20261204T020000Z.age", "unrelated.txt"]);
});

test("PostgreSQL backups pass credentials through the environment, never the command line", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-backup-pg-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, "data");
  await fs.mkdir(path.join(dataDir, "mail"), { recursive: true });
  await fs.writeFile(path.join(dataDir, "mail", "outbox.jsonl"), "enc:v1:x\n");
  // Stand-ins for pg_dump / pg_restore that record what they received.
  const record = path.join(directory, "calls.jsonl");
  const fake = path.join(directory, "fake-pg.mjs");
  await fs.writeFile(fake, `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ args, PGPASSWORD: process.env.PGPASSWORD, PGHOST: process.env.PGHOST, PGUSER: process.env.PGUSER, PGDATABASE: process.env.PGDATABASE }) + "\\n");
const file = args[args.indexOf("--file") + 1];
if (args.includes("--file")) fs.writeFileSync(file, "PGDMP fake dump");
`, { mode: 0o700 });
  process.env.CIME_PG_DUMP = fake;
  process.env.CIME_PG_RESTORE = fake;
  t.after(() => { delete process.env.CIME_PG_DUMP; delete process.env.CIME_PG_RESTORE; });
  const url = "postgres://cime:s3cr%40t-pass@/cime?host=/run/postgresql";
  const { identity, recipient } = await generateBackupIdentity();
  const result = await createBackup({ dataDir, outDir: path.join(directory, "out"), recipients: [recipient], databaseUrl: url });
  assert.equal(result.manifest.storage, "postgres");
  assert.ok(result.manifest.files["postgres.dump"]);
  const [dump] = readFileSync(record, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(dump.PGPASSWORD, "s3cr@t-pass");
  assert.equal(dump.PGHOST, "/run/postgresql");
  assert.equal(dump.PGUSER, "cime");
  assert.equal(dump.PGDATABASE, "cime");
  assert.equal(dump.args.join(" ").includes("s3cr"), false, "no password in arguments");
  await assert.rejects(restoreBackup(result.file, [identity], { dataDir: path.join(directory, "r1") }), /--database-url/);
});
