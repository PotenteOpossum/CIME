import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";

const run = promisify(execFile);
const NAME = "Canary-owner-name-c0ffee";
const setup = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  await store.query("INSERT INTO accounts(id, email, name, password_hash, verified, created_at) VALUES (?, ?, ?, ?, 1, ?)", ["owner", "owner@example.test", "${NAME}", "hash", "now"]);
  await store.close();
`;
const read = `
  const { openStore } = await import("./src/platform/store.js");
  const { setUpPlatformEncryption } = await import("./src/security/platformEncryption.js");
  const store = await openStore({ dataDir: process.env.CIME_DATA_DIR });
  await setUpPlatformEncryption(store);
  const [byEmail] = await store.query("SELECT name FROM accounts WHERE email = ?", ["owner@example.test"]);
  process.stdout.write(byEmail.name);
  await store.close();
`;

test("key rotation with re-encryption and master key re-wrapping", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-keys-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const dataDir = path.join(directory, "data");
  const oldKey = path.join(directory, "old.key");
  const newKey = path.join(directory, "new.key");
  writeFileSync(oldKey, randomBytes(32).toString("hex"), { mode: 0o600 });
  writeFileSync(newKey, randomBytes(32).toString("hex"), { mode: 0o600 });
  const env = { ...process.env, DATABASE_URL: "", CIME_DATA_DIR: dataDir, CIME_KEY_PROVIDER: "file", CIME_MASTER_KEY_FILE: oldKey };
  const node = (args, extra = {}) => run(process.execPath, args, { env: { ...env, ...extra } });
  await node(["--input-type=module", "-e", setup]);
  const storedName = () => {
    const database = new Database(path.join(dataDir, "platform.db"), { readonly: true });
    try {
      return database.prepare("SELECT name FROM accounts").get().name;
    } finally {
      database.close();
    }
  };
  assert.match(storedName(), /^enc:v1:platform:v1:/);

  const rotated = await node(["src/security/keysCli.js", "rotate", "platform", "--reencrypt"]);
  assert.match(rotated.stdout, /platform:v2/);
  assert.match(rotated.stdout, /Re-encrypted 1 account values/);
  assert.match(storedName(), /^enc:v1:platform:v2:/, "the value now uses the new key version");
  assert.equal((await node(["--input-type=module", "-e", read])).stdout, NAME, "lookups still match after rotation");

  const status = await node(["src/security/keysCli.js", "status"]);
  assert.match(status.stdout, /platform: 2 version/);

  await node(["src/security/keysCli.js", "rewrap", "--to", "file", "--key-file", newKey]);
  await assert.rejects(node(["--input-type=module", "-e", read]), /master key is wrong/, "the old master key no longer opens it");
  assert.equal((await node(["--input-type=module", "-e", read], { CIME_MASTER_KEY_FILE: newKey })).stdout, NAME);
});
