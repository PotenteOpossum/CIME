import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";

// PostgreSQL variant of stored-runs-encryption.test.js: runs in CI (TEST_DATABASE_URL),
// skipped elsewhere. Covers the run-schema detection, the startup pass and the
// read-only at-rest check against a real PostgreSQL server.
const url = process.env.TEST_DATABASE_URL;
const run = promisify(execFile);
const CANARY = "Canary-dormant-pg-run-5e19";
const RUN_ID = "4c2d9e7a-81b3-4f60-a5d2-9e0b7c6a1f38";
const backend = new URL("..", import.meta.url);

const setupPlatform = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  const now = new Date().toISOString();
  await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["pg-owner", "pg-owner@example.test", "Owner", "hash", now]);
  await store.query("INSERT INTO decisions(id, owner_id, title, created_at) VALUES (?, ?, ?, ?)", ["pg-decision", "pg-owner", "Old decision", now]);
  await store.query("INSERT INTO runs(id, decision_id, status, invite_token, created_at) VALUES (?, ?, 'completed', ?, ?)", ["${RUN_ID}", "pg-decision", "invite-pg-dormant", now]);
  await store.close();
`;
const createPlainRun = `
  const { db, initDb, ensurePersonalRoomsForAllUsers } = await import("./src/config/db.js");
  initDb();
  db.prepare("INSERT INTO users(username, password_hash, is_admin) VALUES (?, ?, 0)").run("p1", "hash");
  ensurePersonalRoomsForAllUsers();
  const room = db.prepare("SELECT id FROM rooms").get();
  for (let i = 0; i < 20; i++)
    db.prepare("INSERT INTO messages(room_id, sender_id, text, timestamp) VALUES (?, 1, ?, ?)").run(room.id, "${CANARY} " + i, new Date().toISOString());
  db.close();
`;

test(
  "PostgreSQL: run schemas stored before encryption are encrypted at platform start",
  { skip: !url || process.env.CIME_ENCRYPTION !== "required", timeout: 180000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-pg-stored-"));
    const name = `cime_stored_${randomBytes(4).toString("hex")}`;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const target = new URL(url);
    target.pathname = `/${name}`;
    const databaseUrl = target.toString();
    t.after(async () => {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
      await fs.rm(directory, { recursive: true, force: true });
    });
    const env = { ...process.env, DATABASE_URL: databaseUrl, CIME_DATA_DIR: directory };
    await run(process.execPath, ["--input-type=module", "-e", setupPlatform], { cwd: backend, env });
    await run(process.execPath, ["--input-type=module", "-e", createPlainRun], {
      cwd: backend,
      env: {
        ...env,
        CIME_RUN_SCHEMA: `cime_run_${RUN_ID.replaceAll("-", "")}`,
        CIME_LOG_DIR: path.join(directory, "logs"),
        CIME_TEST_DATA_KEY: "",
        CIME_ENCRYPTION: "",
        CIME_KEY_PROVIDER: "none",
        CIME_MASTER_KEY_FILE: "",
      },
    });

    const { checkAtRest } = await import("../src/security/atRestCheck.js");
    const plainIn = (report) => report.flatMap((entry) => entry.findings).reduce((sum, f) => sum + f.plain, 0);
    const before = await checkAtRest({ dataDir: directory, url: databaseUrl });
    assert.equal(plainIn(before.filter((entry) => entry.scope === "platform")), 0, "accounts are already encrypted");
    assert.ok(plainIn(before) >= 20, "the at-rest check finds the plain run schema");

    process.env.DATABASE_URL = databaseUrl;
    const { createPlatform } = await import("../src/platform/server.js");
    const platform = await createPlatform({ dataDir: directory });
    try {
      assert.equal(typeof platform.store.runEncrypted, "function");
      const deadline = Date.now() + 120000;
      while (!(await platform.store.runEncrypted(RUN_ID)) || platform.manager.workers.size || platform.manager.pending.size) {
        assert.ok(Date.now() < deadline, "the stored run schema is encrypted in the background");
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } finally {
      await platform.close();
      process.env.DATABASE_URL = "";
    }
    assert.equal(plainIn(await checkAtRest({ dataDir: directory, url: databaseUrl })), 0, "no plain text remains in any encrypted column");
    const check = new pg.Client({ connectionString: databaseUrl });
    await check.connect();
    const { rows } = await check.query(`SELECT text FROM "cime_run_${RUN_ID.replaceAll("-", "")}".messages`);
    await check.end();
    assert.ok(rows.length >= 20 && rows.every((row) => row.text.startsWith("enc:v1:")));
  },
);
