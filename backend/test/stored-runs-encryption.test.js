import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const CANARY = "Canary-dormant-run-sentence-41c2";
const RUN_ID = "0b6f1c8e-2a44-4c1e-9d7a-5f3e8a1b2c3d";

// A run written by an engine before encryption at rest existed.
const createPlain = `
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
  "runs stored before encryption are encrypted at platform start, without being opened",
  { skip: process.env.CIME_ENCRYPTION !== "required" || !!process.env.TEST_DATABASE_URL, timeout: 120000 },
  async (t) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-stored-runs-"));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    process.env.DATABASE_URL = "";
    const { openStore } = await import("../src/platform/store.js");
    const { setUpPlatformEncryption } = await import("../src/security/platformEncryption.js");
    const store = await openStore({ dataDir: directory });
    await setUpPlatformEncryption(store);
    const now = new Date().toISOString();
    await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["owner", "owner@example.test", "Owner", "hash", now]);
    await store.query("INSERT INTO decisions(id, owner_id, title, created_at) VALUES (?, ?, ?, ?)", ["decision", "owner", "Old decision", now]);
    await store.query("INSERT INTO runs(id, decision_id, status, invite_token, created_at) VALUES (?, ?, 'completed', ?, ?)", [RUN_ID, "decision", "invite-dormant", now]);
    await store.close();

    const runDir = path.join(directory, "runs", RUN_ID);
    await fs.mkdir(runDir, { recursive: true });
    const dbPath = path.join(runDir, "chat.db");
    await run(process.execPath, ["--input-type=module", "-e", createPlain], {
      cwd: new URL("..", import.meta.url),
      env: { ...process.env, CIME_DB_PATH: dbPath, CIME_LOG_DIR: path.join(runDir, "logs"), CIME_TEST_DATA_KEY: "", CIME_ENCRYPTION: "", CIME_KEY_PROVIDER: "none", DATABASE_URL: "" },
    });
    assert.ok((await fs.readFile(dbPath)).includes(Buffer.from(CANARY)) || (await fs.readFile(`${dbPath}-wal`).catch(() => Buffer.alloc(0))).includes(Buffer.from(CANARY)), "the run starts out in plain text");

    const { checkAtRest } = await import("../src/security/atRestCheck.js");
    const plainIn = (report) => report.flatMap((entry) => entry.findings).reduce((sum, f) => sum + f.plain, 0);
    assert.ok(plainIn(await checkAtRest({ dataDir: directory, url: "" })) >= 20, "the at-rest check finds the plain run");

    const { createPlatform } = await import("../src/platform/server.js");
    const platform = await createPlatform({ dataDir: directory });
    try {
      const deadline = Date.now() + 90000;
      while (!(await platform.store.runEncrypted(RUN_ID)) || platform.manager.workers.size || platform.manager.pending.size) {
        assert.ok(Date.now() < deadline, "the stored run is encrypted in the background");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    } finally {
      await platform.close();
    }
    assert.equal(plainIn(await checkAtRest({ dataDir: directory, url: "" })), 0, "no plain text remains in any encrypted column");
    for (const file of await fs.readdir(runDir)) {
      if (!file.startsWith("chat.db")) continue;
      const bytes = await fs.readFile(path.join(runDir, file));
      assert.equal(bytes.includes(Buffer.from(CANARY)), false, `${file} holds no plain participant text`);
    }
  },
);
