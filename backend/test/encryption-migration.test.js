import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";

const run = promisify(execFile);
const CANARY = "Canary-participant-sentence-7f3a";

const createPlain = `
  const { db, initDb, ensurePersonalRoomsForAllUsers } = await import("./src/config/db.js");
  initDb();
  db.prepare("INSERT INTO users(username, password_hash, is_admin) VALUES (?, ?, 0)").run("p1", "hash");
  ensurePersonalRoomsForAllUsers();
  const room = db.prepare("SELECT id FROM rooms").get();
  for (let i = 0; i < 50; i++)
    db.prepare("INSERT INTO messages(room_id, sender_id, text, timestamp) VALUES (?, 1, ?, ?)").run(room.id, "${CANARY} " + i, new Date().toISOString());
  db.close();
`;
const openEncrypted = `
  const { db, initDb } = await import("./src/config/db.js");
  initDb();
  const rows = db.prepare("SELECT text FROM messages ORDER BY id").all();
  process.stdout.write(JSON.stringify(rows.map((r) => r.text)));
  db.close();
`;

test("an existing plain-text engine database is encrypted in place without leftovers", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-migrate-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dbPath = path.join(directory, "chat.db");
  const base = { ...process.env, CIME_DB_PATH: dbPath, CIME_LOG_DIR: path.join(directory, "logs"), DATABASE_URL: "" };
  await run(process.execPath, ["--input-type=module", "-e", createPlain], {
    env: { ...base, CIME_TEST_DATA_KEY: "", CIME_ENCRYPTION: "", CIME_KEY_PROVIDER: "none" },
  });
  const plainBytes = await fs.readFile(dbPath);
  assert.ok(plainBytes.includes(Buffer.from(CANARY)), "the fixture really starts in plain text");

  const key = randomBytes(32).toString("base64");
  const encryptedEnv = { ...base, NODE_ENV: "test", CIME_ENCRYPTION: "required", CIME_TEST_DATA_KEY: key };
  const first = await run(process.execPath, ["--input-type=module", "-e", openEncrypted], { env: encryptedEnv });
  const texts = JSON.parse(first.stdout);
  assert.equal(texts.length, 50);
  assert.equal(texts[0], `${CANARY} 0`, "the application reads the migrated values");

  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    const bytes = await fs.readFile(file).catch(() => Buffer.alloc(0));
    assert.equal(bytes.includes(Buffer.from(CANARY)), false, `no plain text left in ${path.basename(file)}`);
  }
  const raw = new Database(dbPath, { readonly: true });
  assert.ok(raw.prepare("SELECT text FROM messages").all().every((row) => row.text.startsWith("enc:v1:")));
  raw.close();

  // A second start finds the marker and does not migrate again; the data still reads.
  const second = await run(process.execPath, ["--input-type=module", "-e", openEncrypted], { env: encryptedEnv });
  assert.deepEqual(JSON.parse(second.stdout), texts);

  // The wrong key is refused instead of silently returning garbage.
  await assert.rejects(
    run(process.execPath, ["--input-type=module", "-e", openEncrypted], {
      env: { ...encryptedEnv, CIME_TEST_DATA_KEY: randomBytes(32).toString("base64") },
    }),
  );
});
