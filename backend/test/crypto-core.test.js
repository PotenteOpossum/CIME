import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import {
  DecryptionError, decryptValue, deriveMasterKey, encryptField, encryptLookup, unwrapKey, wrapKey, SCRYPT,
} from "../src/security/envelope.js";
import { configureKeyring, protectLookup, protectValue, revealValue } from "../src/security/keyring.js";
import { analyzeStatement, ENGINE_REGISTRY, SqlEncryptionPolicyError } from "../src/security/sqlPolicy.js";
import { PlaintextInEncryptedColumnError, protectDatabase } from "../src/security/protectedDb.js";
import { obtainMasterKey, readKeyFile } from "../src/security/keyProvider.js";

const scope = "run:12345678-1234-4123-8123-123456789abc";
const key = randomBytes(32);
const id = `${scope}:v1`;
const resolve = (keyId) => {
  if (keyId !== id) throw new DecryptionError("unknown key");
  return key;
};

test("field encryption: randomised, authenticated, bound to its key id", () => {
  const a = encryptField(key, id, "Hello participant");
  const b = encryptField(key, id, "Hello participant");
  assert.notEqual(a, b, "a fresh IV every time");
  assert.equal(decryptValue(a, resolve), "Hello participant");
  assert.equal(a.includes("Hello"), false);
  const [iv, ct, tag] = a.slice(`enc:v1:${id}:`.length).split(".");
  const flipped = Buffer.from(ct, "base64url");
  flipped[0] ^= 1;
  assert.throws(() => decryptValue(`enc:v1:${id}:${iv}.${flipped.toString("base64url")}.${tag}`, resolve), DecryptionError);
  assert.throws(() => decryptValue(a, () => randomBytes(32)), DecryptionError, "wrong key");
  const relabelled = a.replace(`${scope}:v1`, `${scope}:v2`);
  assert.throws(() => decryptValue(relabelled, () => key), DecryptionError, "key id is authenticated");
  assert.equal(decryptValue(encryptField(key, id, "ünïcødé ✓ 🙂"), resolve), "ünïcødé ✓ 🙂");
});

test("lookup encryption is deterministic per key and value only", () => {
  assert.equal(encryptLookup(key, id, "PID123"), encryptLookup(key, id, "PID123"));
  assert.notEqual(encryptLookup(key, id, "PID123"), encryptLookup(key, id, "PID124"));
  assert.notEqual(encryptLookup(key, id, "PID123"), encryptLookup(randomBytes(32), id, "PID123"));
  assert.equal(decryptValue(encryptLookup(key, id, "PID123"), resolve), "PID123");
});

test("key wrapping is bound to the wrapped key's label", () => {
  const kek = randomBytes(32);
  const wrapped = wrapKey(kek, key, id);
  assert.deepEqual(unwrapKey(kek, wrapped, id), key);
  assert.throws(() => unwrapKey(kek, wrapped, `${scope}:v2`));
  assert.throws(() => unwrapKey(randomBytes(32), wrapped, id));
});

test("passphrases are stretched with scrypt and must be long", () => {
  assert.ok(SCRYPT.N >= 2 ** 17);
  const salt = randomBytes(32);
  assert.throws(() => deriveMasterKey("short", salt));
  const fast = { ...SCRYPT, N: 2 ** 10 };
  assert.deepEqual(deriveMasterKey("a sufficiently long passphrase", salt, fast), deriveMasterKey("a sufficiently long passphrase", salt, fast));
  assert.notDeepEqual(deriveMasterKey("a sufficiently long passphrase", salt, fast), deriveMasterKey("a sufficiently long passphrase", randomBytes(32), fast));
});

test("the SQL policy encrypts bound parameters and refuses computation on ciphertext", () => {
  assert.deepEqual([...analyzeStatement("INSERT INTO messages (room_id, sender_id, text) VALUES (?, ?, ?)", ENGINE_REGISTRY).encrypt], [[2, "field"]]);
  assert.deepEqual([...analyzeStatement("UPDATE messages SET text = ? WHERE id = ?", ENGINE_REGISTRY).encrypt], [[0, "field"]]);
  assert.deepEqual([...analyzeStatement("SELECT id FROM run_participants WHERE prolific_pid = ?", ENGINE_REGISTRY).encrypt], [[0, "lookup"]]);
  for (const sql of [
    "SELECT * FROM messages WHERE text = ?",
    "SELECT * FROM messages WHERE text LIKE ?",
    "SELECT id FROM messages ORDER BY text",
    "SELECT text, COUNT(*) FROM messages GROUP BY text",
    "SELECT DISTINCT text FROM messages",
    "SELECT LOWER(text) FROM messages",
    "SELECT * FROM messages WHERE id = $1",
    "INSERT INTO messages VALUES (?, ?, ?)",
  ])
    assert.throws(() => analyzeStatement(sql, ENGINE_REGISTRY), SqlEncryptionPolicyError, sql);
  for (const sql of ["SELECT COUNT(text) FROM messages", "SELECT * FROM messages WHERE text IS NOT NULL", "SELECT * FROM messages WHERE TRIM(text) != ''"])
    assert.doesNotThrow(() => analyzeStatement(sql, ENGINE_REGISTRY), sql);
});

test("the database wrapper stores ciphertext and returns plain text", () => {
  configureKeyring({ scope, keys: [{ id, key }], current: id, lookup: id });
  const raw = new Database(":memory:");
  raw.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, room_id INTEGER, text TEXT)");
  const db = protectDatabase(raw, ENGINE_REGISTRY);
  db.prepare("INSERT INTO messages (room_id, text) VALUES (?, ?)").run(1, "Secret opinion");
  assert.match(raw.prepare("SELECT text FROM messages").get().text, /^enc:v1:/);
  assert.equal(db.prepare("SELECT text FROM messages").get().text, "Secret opinion");
  assert.equal(db.prepare("SELECT text FROM messages").all()[0].text, "Secret opinion");
  db.prepare("INSERT INTO messages (room_id, text) VALUES (?, ?)").run(1, "   ");
  assert.equal(raw.prepare("SELECT text FROM messages WHERE id = 2").get().text, "   ", "whitespace carries nothing");
  raw.prepare("INSERT INTO messages (room_id, text) VALUES (1, 'sneaked in plain')").run();
  assert.throws(() => db.prepare("SELECT text FROM messages WHERE id = 3").get(), PlaintextInEncryptedColumnError);
  assert.throws(() => protectLookup(encryptField(randomBytes(32), `run:00000000-0000-4000-8000-000000000000:v1`, "x"), "prolific_pid"));
  assert.equal(revealValue(protectValue("round trip", "text")), "round trip");
});

test("key files must be private; the vault provider reads KV v2 over HTTP(S)", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-vault-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const open = path.join(directory, "open.key");
  writeFileSync(open, randomBytes(32).toString("hex"), { mode: 0o644 });
  await fs.chmod(open, 0o644);
  assert.throws(() => readKeyFile(open), /chmod 600/);

  const master = randomBytes(32);
  const server = http.createServer((req, res) => {
    if (req.headers["x-vault-token"] !== "good-token") return res.writeHead(403).end("{}");
    if (req.url !== "/v1/secret/data/cime") return res.writeHead(404).end("{}");
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { data: { master_key: master.toString("base64") } } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const tokenFile = path.join(directory, "token");
  const saved = { ...process.env };
  t.after(() => {
    for (const name of ["CIME_KEY_PROVIDER", "VAULT_ADDR", "CIME_VAULT_SECRET_PATH", "CIME_VAULT_TOKEN_FILE", "NODE_ENV"])
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
  });
  Object.assign(process.env, {
    CIME_KEY_PROVIDER: "vault",
    VAULT_ADDR: `http://127.0.0.1:${server.address().port}`,
    CIME_VAULT_SECRET_PATH: "secret/data/cime",
    CIME_VAULT_TOKEN_FILE: tokenFile,
  });
  writeFileSync(tokenFile, "good-token\n", { mode: 0o600 });
  assert.deepEqual((await obtainMasterKey(null)).masterKey, master);
  writeFileSync(tokenFile, "bad-token\n", { mode: 0o600 });
  await assert.rejects(obtainMasterKey(null), /403/);
  process.env.NODE_ENV = "production";
  await assert.rejects(obtainMasterKey(null), /HTTPS/);
});
