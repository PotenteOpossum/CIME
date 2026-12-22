import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";

// Real PostgreSQL drill: runs in CI (TEST_DATABASE_URL + pg_dump/pg_restore installed),
// skipped elsewhere. The SQLite path and the credential handling are covered by
// backup.test.js on every machine.
const url = process.env.TEST_DATABASE_URL;
const hasTools = (() => {
  try {
    execFileSync("pg_dump", ["--version"]);
    execFileSync("pg_restore", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();
const run = promisify(execFile);
const NAME = "Canary-pg-owner-b7a9";

const setup = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["pg-backup-owner", "pg-backup@example.test", "${NAME}", "hash", "now"]);
  await store.close();
`;
const read = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  const [row] = await store.query("SELECT name FROM accounts WHERE email = ?", ["pg-backup@example.test"]);
  process.stdout.write(row.name);
  await store.close();
`;

test("PostgreSQL backup and restore into a second database", { skip: !url || !hasTools, timeout: 120000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-pg-backup-"));
  const keyFile = path.join(directory, "master.key");
  writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
  // Own source and target databases, so parallel PostgreSQL tests are not affected.
  const suffix = randomBytes(4).toString("hex");
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  const databaseUrl = (name) => {
    const value = new URL(url);
    value.pathname = `/${name}`;
    return value.toString();
  };
  for (const name of [`cime_bsrc_${suffix}`, `cime_bdst_${suffix}`]) await admin.query(`CREATE DATABASE ${name}`);
  const source = databaseUrl(`cime_bsrc_${suffix}`);
  const target = databaseUrl(`cime_bdst_${suffix}`);
  const targetClient = new pg.Client({ connectionString: target });
  t.after(async () => {
    await targetClient.end();
    for (const name of [`cime_bsrc_${suffix}`, `cime_bdst_${suffix}`]) await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const env = { ...process.env, CIME_DATA_DIR: path.join(directory, "data"), CIME_KEY_PROVIDER: "file", CIME_MASTER_KEY_FILE: keyFile };
  await run(process.execPath, ["--input-type=module", "-e", setup], { env: { ...env, DATABASE_URL: source } });

  const { createBackup, generateBackupIdentity, restoreBackup } = await import("../src/security/backup.js");
  const { identity, recipient } = await generateBackupIdentity();
  const backup = await createBackup({ dataDir: env.CIME_DATA_DIR, outDir: path.join(directory, "out"), recipients: [recipient], databaseUrl: source });
  assert.equal(backup.manifest.storage, "postgres");
  assert.equal((await fs.readFile(backup.file)).includes(Buffer.from(NAME)), false);

  await targetClient.connect();
  const expectProtected = (folder) => assert.rejects(
    restoreBackup(backup.file, [identity], { dataDir: path.join(directory, folder), databaseUrl: target }),
    /already holds a CIME platform/,
  );

  // A legacy installation must still be protected.
  await targetClient.query("CREATE TABLE public.runs (id text PRIMARY KEY)");
  await expectProtected("legacy");
  await targetClient.query("DROP TABLE public.runs");

  const restoredDir = path.join(directory, "restored");
  await restoreBackup(backup.file, [identity], { dataDir: restoredDir, databaseUrl: target });
  await assert.rejects(fs.access(path.join(restoredDir, "postgres.dump")), "the dump is not left behind");
  const restored = await run(process.execPath, ["--input-type=module", "-e", read], { env: { ...env, CIME_DATA_DIR: restoredDir, DATABASE_URL: target } });
  assert.equal(restored.stdout, NAME);
  // A second restore would undo changes made since the first one.
  await targetClient.query("UPDATE cime_platform.accounts SET verified = 0 WHERE id = 'pg-backup-owner'");
  await expectProtected("again");
  const { rows } = await targetClient.query("SELECT verified FROM cime_platform.accounts WHERE id = 'pg-backup-owner'");
  assert.equal(rows[0].verified, 0);
});
