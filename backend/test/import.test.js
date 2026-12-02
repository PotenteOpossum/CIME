import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";

process.env.DATABASE_URL = "";
process.env.JWT_SECRET = "test-secret-which-is-longer-than-32-characters";
const { openStore } = await import("../src/platform/store.js");
const { KeyService } = await import("../src/security/keyService.js");
const { readKeyFile } = await import("../src/security/keyProvider.js");
const { decryptValue, isEncrypted } = await import("../src/security/envelope.js");
const run = promisify(execFile);
const encrypted = process.env.CIME_ENCRYPTION === "required";

// A legacy database comes from a version without encryption at rest.
const legacyScript = `
  const { db, initDb, ensurePersonalRoomsForAllUsers } = await import("./src/config/db.js");
  initDb();
  db.prepare("INSERT INTO users(username, password_hash, is_admin) VALUES (?, ?, 0)").run("Legacy participant", "stored-password-hash");
  ensurePersonalRoomsForAllUsers();
  const room = db.prepare("SELECT id FROM rooms").get();
  db.prepare("INSERT INTO messages(room_id, sender_id, text, timestamp) VALUES (?, 1, ?, ?)").run(room.id, "Historical message", "2026-01-01T00:00:00.000Z");
  db.prepare("UPDATE system_state SET global_question = 'Legacy question', current_phase = 'completed'").run();
  db.close();
`;
// The owner account is created the way the platform creates it.
const ownerScript = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["owner", "owner@example.test", "Owner", "hash", "now"]);
  await store.close();
`;

test("legacy import preserves source bytes and participant/message records", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-import-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const sourcePath = path.join(directory, "source.db");
  const dataDir = path.join(directory, "platform");
  const plainEnv = { ...process.env, CIME_DB_PATH: sourcePath, CIME_TEST_DATA_KEY: "", CIME_ENCRYPTION: "", CIME_KEY_PROVIDER: "none" };
  await run(process.execPath, ["--input-type=module", "-e", legacyScript], { cwd: path.resolve("."), env: plainEnv });
  const sourceBytes = await fs.readFile(sourcePath);
  await run(process.execPath, ["--input-type=module", "-e", ownerScript], {
    cwd: path.resolve("."),
    env: { ...process.env, CIME_DATA_DIR: dataDir },
  });
  const result = await run(
    process.execPath,
    ["src/platform/importLegacy.js", "--source", sourcePath, "--owner", "owner@example.test"],
    { cwd: path.resolve("."), env: { ...process.env, CIME_DATA_DIR: dataDir }, timeout: 15000 },
  );
  assert.match(result.stdout, /Imported 1 participants/);
  assert.deepEqual(await fs.readFile(sourcePath), sourceBytes, "the source is not modified");
  const reopened = await openStore({ dataDir });
  const [imported] = await reopened.query("SELECT * FROM runs");
  assert.equal(imported.archived, 1);
  assert.equal(imported.status, "completed");
  const runDir = path.join(dataDir, "runs", imported.id);
  assert.equal(existsSync(path.join(runDir, "legacy-source.db")), false, "no plain copy of the source is kept");
  const snapshot = await fs.readFile(path.join(runDir, "legacy-source.db.enc"));
  const database = new Database(path.join(runDir, "chat.db"), { readonly: true });
  const storedText = database.prepare("SELECT text FROM messages").get().text;
  assert.equal(database.prepare("SELECT username FROM run_credentials").get().username, "Legacy participant");
  database.close();
  if (encrypted) {
    assert.equal(snapshot.subarray(0, 8).toString(), "CIMEENC1");
    assert.equal(snapshot.includes(Buffer.from("Historical message")), false);
    assert.ok(isEncrypted(storedText), "imported messages are stored encrypted");
    const keys = await KeyService.open(reopened, readKeyFile(process.env.CIME_MASTER_KEY_FILE));
    const set = await keys.keysFor(`run:${imported.id}`, { create: false });
    const keyFor = (id) => set.keys.find((key) => key.id === id).key;
    assert.equal(decryptValue(storedText, keyFor), "Historical message");
    const raw = await fs.readFile(path.join(runDir, "chat.db"));
    assert.equal(raw.includes(Buffer.from("Historical message")), false, "no plain text in the database file");
  } else assert.equal(storedText, "Historical message");
  await reopened.close();
});
