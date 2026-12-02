import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { configureKeyring, protectLookup, protectValue, revealValue } from "../src/security/keyring.js";
import { reencryptEngineData } from "../src/security/migrateEncryption.js";
import { ENGINE_REGISTRY } from "../src/security/sqlPolicy.js";

test("run data re-encrypted to the newest key version; lookups keep the first", () => {
  const scope = "run:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const v1 = { id: `${scope}:v1`, key: randomBytes(32) };
  const v2 = { id: `${scope}:v2`, key: randomBytes(32) };
  configureKeyring({ scope, keys: [v1], current: v1.id, lookup: v1.id });
  const db = new Database(":memory:");
  db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT, prolific_pid TEXT, room_id INTEGER)");
  const insert = db.prepare("INSERT INTO messages (text, prolific_pid, room_id) VALUES (?, ?, 1)");
  for (let i = 0; i < 5; i++) insert.run(protectValue(`message ${i}`, "text"), protectLookup(`pid-${i}`, "prolific_pid"));
  insert.run("", null);
  const lookupsBefore = db.prepare("SELECT prolific_pid FROM messages ORDER BY id").all();

  configureKeyring({ scope, keys: [v1, v2], current: v2.id, lookup: v1.id });
  const summary = reencryptEngineData(db, ENGINE_REGISTRY);
  assert.deepEqual(summary, { tables: 1, values: 5 });
  const rows = db.prepare("SELECT text FROM messages WHERE text != '' ORDER BY id").all();
  assert.ok(rows.every((row) => row.text.startsWith(`enc:v1:${v2.id}:`)));
  assert.deepEqual(rows.map((row) => revealValue(row.text)), [0, 1, 2, 3, 4].map((i) => `message ${i}`));
  assert.deepEqual(db.prepare("SELECT prolific_pid FROM messages ORDER BY id").all(), lookupsBefore);

  // Without the old key the re-encrypted data is still readable.
  configureKeyring({ scope, keys: [v2], current: v2.id, lookup: v2.id });
  assert.equal(revealValue(rows[0].text), "message 0");
  assert.deepEqual(reencryptEngineData(db, ENGINE_REGISTRY), { tables: 0, values: 0 }, "nothing left to do");
});
