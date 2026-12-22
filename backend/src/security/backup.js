// Encrypted backups of a CIME installation.
//
// A backup is a tar archive encrypted with age (https://age-encryption.org) to one or
// more public keys (CIME_BACKUP_RECIPIENTS). The matching private keys are kept OFFLINE,
// never on the server, so a stolen backup or a compromised server cannot read old
// backups. The archive is streamed from tar into the age encryptor: no unencrypted
// archive is ever written. Restores work with this tool or with the standard age CLI
// (age -d -i key.txt backup.age | tar -x).
//
// Inside the archive:
//   manifest.json        format, storage, creation time, size and SHA-256 of every file
//   postgres.dump        pg_dump --format=custom of the platform database (PostgreSQL)
//   <data dir files>     platform.db and runs/<id>/chat.db (consistent SQLite snapshots),
//                        run configuration, encrypted logs and the encrypted mail outbox
//
// Participant content inside the archive is additionally field-encrypted with the data
// keys, which are themselves wrapped by the master key. Restoring therefore needs the
// offline backup key AND the master key (passphrase, vault or key file).
//
// age encrypts but does not authenticate the sender: anyone with a public key can make a
// file that decrypts. Restores therefore check every archive entry (plain files and
// directories only, relative paths, no "..") and the manifest hashes before using it.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import Database from "better-sqlite3";
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from "age-encryption";

export const BACKUP_FORMAT = "cime-backup-v1";
const STAGING = ".backup-staging";
const SKIP = (name) =>
  name === "platform.lock" || name === STAGING || /-(wal|shm|journal)$/.test(name) || name.endsWith(".tmp") || name === ".DS_Store";

export async function generateBackupIdentity() {
  const identity = await generateX25519Identity();
  return { identity, recipient: await identityToRecipient(identity) };
}

export function backupRecipients() {
  let text = process.env.CIME_BACKUP_RECIPIENTS || "";
  if (process.env.CIME_BACKUP_RECIPIENTS_FILE) text += `\n${fs.readFileSync(process.env.CIME_BACKUP_RECIPIENTS_FILE, "utf8")}`;
  const recipients = text
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter((value) => value && !value.startsWith("#"));
  if (!recipients.length) throw new Error("Set CIME_BACKUP_RECIPIENTS (age public keys, age1…) or CIME_BACKUP_RECIPIENTS_FILE");
  for (const recipient of recipients)
    if (!/^age1[0-9a-z]+$/.test(recipient)) throw new Error(`Not an age public key: ${recipient.slice(0, 12)}…`);
  return recipients;
}

export function readIdentityFile(file) {
  const stat = fs.statSync(file);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    throw new Error(`${file} must be readable only by its owner (chmod 600)`);
  const identities = fs
    .readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("AGE-SECRET-KEY-"));
  if (!identities.length) throw new Error(`${file} contains no age private key`);
  return identities;
}

function sha256File(file) {
  const hash = createHash("sha256");
  const descriptor = fs.openSync(file, "r");
  const buffer = Buffer.alloc(1 << 20);
  try {
    let read;
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
}

function walk(root, relative = "") {
  const entries = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (SKIP(entry.name)) continue;
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) entries.push(...walk(root, name));
    else if (entry.isFile()) entries.push(name);
    // Symbolic links and special files are never part of a CIME data directory.
  }
  return entries;
}

function run(command, args, { env = process.env, stdin, stdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: [stdin ? "pipe" : "ignore", stdout ? "pipe" : "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    child.on("error", reject);
    const finished = new Promise((done, failed) =>
      child.on("close", (code) => (code === 0 ? done() : failed(new Error(`${command} exited with ${code}: ${stderr.trim()}`)))),
    );
    // Callers await it on success; on an earlier failure it must not go unhandled.
    finished.catch(() => {});
    resolve({ child, finished });
  });
}

// libpq settings from a postgres:// URL, so the password never appears on a command line.
export function libpqEnvironment(url) {
  // libpq allows an empty host (postgres://user:pw@/db?host=/run/postgresql) for socket
  // connections; WHATWG URL does not, so a placeholder host is parsed and dropped.
  const PLACEHOLDER = "socket.invalid";
  const parsed = new URL(String(url).replace(/^(postgres(?:ql)?:\/\/(?:[^@/]*@)?)(?=[/?]|$)/, `$1${PLACEHOLDER}`));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("PG")) delete env[key];
  const hostname = parsed.hostname === PLACEHOLDER ? "" : decodeURIComponent(parsed.hostname);
  const host = parsed.searchParams.get("host") || hostname;
  if (host) env.PGHOST = host;
  if (parsed.port) env.PGPORT = parsed.port;
  if (parsed.username) env.PGUSER = decodeURIComponent(parsed.username);
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  env.PGDATABASE = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const sslmode = parsed.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

function linkOrCopy(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.linkSync(source, target);
  } catch (error) {
    if (!["EXDEV", "EPERM", "ENOTSUP"].includes(error.code)) throw error;
    fs.copyFileSync(source, target);
  }
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export async function createBackup({ dataDir, outDir, recipients = backupRecipients(), databaseUrl = process.env.DATABASE_URL, keep } = {}) {
  dataDir = path.resolve(dataDir);
  outDir = path.resolve(outDir);
  if (outDir === dataDir || outDir.startsWith(`${dataDir}${path.sep}`))
    throw new Error("Write backups outside the data directory");
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const staging = path.join(dataDir, STAGING, randomBytes(6).toString("hex"));
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  const target = path.join(outDir, `cime-backup-${stamp()}.age`);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    const storage = databaseUrl ? "postgres" : "sqlite";
    for (const name of walk(dataDir)) {
      const source = path.join(dataDir, name);
      const destination = path.join(staging, name);
      if (name.endsWith(".db")) {
        // Online, consistent snapshot of a live SQLite database (WAL included).
        fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
        const database = new Database(source, { readonly: true, fileMustExist: true });
        try {
          await database.backup(destination);
        } finally {
          database.close();
        }
      } else linkOrCopy(source, destination);
    }
    if (storage === "postgres") {
      const { finished } = await run(
        process.env.CIME_PG_DUMP || "pg_dump",
        ["--format=custom", "--no-owner", "--no-privileges", "--file", path.join(staging, "postgres.dump")],
        { env: libpqEnvironment(databaseUrl) },
      );
      await finished;
    }
    const files = {};
    for (const name of walk(staging)) {
      const file = path.join(staging, name);
      files[name] = { size: fs.statSync(file).size, sha256: sha256File(file) };
    }
    const manifest = { format: BACKUP_FORMAT, created_at: new Date().toISOString(), storage, files };
    fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });

    const encrypter = new Encrypter();
    for (const recipient of recipients) encrypter.addRecipient(recipient);
    const { child, finished } = await run("tar", ["-cf", "-", "-C", staging, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      stdout: true,
    });
    const encrypted = await encrypter.encrypt(Readable.toWeb(child.stdout));
    const descriptor = fs.openSync(temporary, "wx", 0o600);
    try {
      await pipeline(Readable.fromWeb(encrypted), fs.createWriteStream(null, { fd: descriptor, autoClose: false }));
      await finished;
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, target);
    const removed = keep ? pruneBackups(outDir, keep) : [];
    return { file: target, manifest, removed };
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    try {
      fs.rmdirSync(path.join(dataDir, STAGING));
    } catch {
      /* another backup is running or it is already gone */
    }
  }
}

export function pruneBackups(outDir, keep) {
  const backups = fs
    .readdirSync(outDir)
    .filter((name) => /^cime-backup-\d{8}T\d{6}Z\.age$/.test(name))
    .sort();
  const removed = backups.slice(0, Math.max(0, backups.length - keep));
  for (const name of removed) fs.rmSync(path.join(outDir, name));
  return removed;
}

// Feeds the decrypted archive to a tar process. The whole stream is always read to the
// end, so every age chunk is authenticated even when tar stops early (BSD tar exits at
// the end-of-archive marker and leaves the block padding unread).
async function feed(stream, child) {
  let open = true;
  let failure = null;
  child.stdin.on("error", (error) => {
    if (error.code !== "EPIPE") failure = error;
    open = false;
  });
  child.stdin.on("close", () => (open = false));
  try {
    for await (const chunk of stream) {
      if (!open) continue;
      if (!child.stdin.write(chunk))
        await new Promise((resolve) => {
          const done = () => {
            child.stdin.off("drain", done);
            child.stdin.off("close", done);
            resolve();
          };
          child.stdin.on("drain", done);
          child.stdin.on("close", done);
        });
    }
    if (failure) throw failure;
  } catch (error) {
    // Wrong key or tampered data: stop tar and discard what it produced.
    child.stdin.destroy();
    child.kill("SIGKILL");
    throw error;
  }
  if (open) child.stdin.end();
}

function decryptedStream(file, identities) {
  const decrypter = new Decrypter();
  for (const identity of identities) decrypter.addIdentity(identity);
  const web = Readable.toWeb(fs.createReadStream(file));
  return decrypter.decrypt(web).then((stream) => Readable.fromWeb(stream));
}

// Lists archive member names (portable "tar -tf" output) and rejects absolute paths and
// "..". The extracted tree is checked again afterwards for links and special files.
async function checkedMembers(file, identities) {
  // The header is decrypted first, so a wrong key fails before tar is started.
  const stream = await decryptedStream(file, identities);
  const { child, finished } = await run("tar", ["-tf", "-"], { stdin: true, stdout: true });
  let listing = "";
  child.stdout.on("data", (chunk) => (listing += chunk));
  await feed(stream, child);
  await finished;
  const names = [];
  for (const raw of listing.split("\n").filter(Boolean)) {
    if (path.isAbsolute(raw) || raw.split("/").includes("..")) throw new Error(`Unsafe path in backup: ${raw}`);
    const name = raw.replace(/^\.\//, "").replace(/\/$/, "");
    if (name && name !== ".") names.push(name);
  }
  return names;
}

function extractedEntries(root, relative = "") {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, relative))) {
    const name = relative ? `${relative}/${entry}` : entry;
    const stat = fs.lstatSync(path.join(root, name));
    if (stat.isDirectory()) files.push(...extractedEntries(root, name));
    else if (stat.isFile()) files.push(name);
    else throw new Error(`Backup contains a link or special file: ${name}`);
  }
  return files;
}

async function extract(file, identities, directory) {
  const members = await checkedMembers(file, identities);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stream = await decryptedStream(file, identities);
  const { child, finished } = await run("tar", ["-xf", "-", "-C", directory], { stdin: true });
  await feed(stream, child);
  await finished;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8"));
  if (manifest.format !== BACKUP_FORMAT) throw new Error(`Unknown backup format: ${manifest.format}`);
  const expected = new Set([...Object.keys(manifest.files), "manifest.json"]);
  const directories = new Set([...expected].flatMap((name) => name.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"))));
  for (const name of members)
    if (!expected.has(name) && !directories.has(name)) throw new Error(`Backup contains an unlisted entry: ${name}`);
  for (const name of extractedEntries(directory))
    if (!expected.has(name)) throw new Error(`Backup contains an unlisted file: ${name}`);
  for (const [name, { size, sha256 }] of Object.entries(manifest.files)) {
    const extracted = path.join(directory, name);
    if (!fs.existsSync(extracted)) throw new Error(`Backup is missing ${name}`);
    if (fs.statSync(extracted).size !== size || sha256File(extracted) !== sha256)
      throw new Error(`Backup file ${name} does not match its manifest`);
  }
  return manifest;
}

// Decrypts and checks a backup in a temporary directory, then removes it.
export async function verifyBackup(file, identities, scratchDir) {
  const directory = path.join(path.resolve(scratchDir), `cime-verify-${randomBytes(6).toString("hex")}`);
  try {
    const manifest = await extract(file, identities, directory);
    return { manifest, files: Object.keys(manifest.files).length };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function databaseHasPlatformTables(databaseUrl) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // Protect both the current platform schema and older public-schema installs.
    const { rows } = await client.query(`
      SELECT to_regclass('cime_platform.runs') IS NOT NULL
          OR to_regclass('public.runs') IS NOT NULL AS present
    `);
    return rows[0].present;
  } finally {
    await client.end();
  }
}

// Restores into a new, empty data directory (and, for PostgreSQL, into the database
// given explicitly). Existing installations are never overwritten unless asked.
export async function restoreBackup(file, identities, { dataDir, databaseUrl, overwriteDatabase = false } = {}) {
  dataDir = path.resolve(dataDir);
  if (fs.existsSync(dataDir) && fs.readdirSync(dataDir).length)
    throw new Error(`${dataDir} is not empty: restore into a new directory`);
  const manifest = await extract(file, identities, dataDir);
  try {
    if (manifest.storage === "postgres") {
      if (!databaseUrl) throw new Error("This backup holds a PostgreSQL database: pass --database-url for the target");
      if (!overwriteDatabase && (await databaseHasPlatformTables(databaseUrl)))
        throw new Error("The target database already holds a CIME platform: pass --overwrite-database to replace it");
      const env = libpqEnvironment(databaseUrl);
      // --dbname carries only the database name; host, user and password come from env.
      const restore = await run(
        process.env.CIME_PG_RESTORE || "pg_restore",
        ["--clean", "--if-exists", "--no-owner", "--no-privileges", "--exit-on-error", "--single-transaction",
          "--dbname", env.PGDATABASE, path.join(dataDir, "postgres.dump")],
        { env },
      );
      await restore.finished;
    }
  } finally {
    fs.rmSync(path.join(dataDir, "postgres.dump"), { force: true });
    fs.rmSync(path.join(dataDir, "manifest.json"), { force: true });
  }
  return manifest;
}
