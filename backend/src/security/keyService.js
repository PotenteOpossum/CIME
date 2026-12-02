// Key hierarchy, held by the platform supervisor:
//
//   master key (KEK)      from the configured key provider; held only in memory
//     └─ data keys (DEK)  one per scope ("platform", "run:<id>") and version, stored in the
//                         platform database only in wrapped (encrypted) form
//
// Deleting a run deletes its data keys, which makes any leftover copy of that run's data
// (for example in an old backup) permanently unreadable.
import { randomBytes } from "node:crypto";
import { equalBytes, randomKey, unwrapKey, wrapKey } from "./envelope.js";

const CHECK_LABEL = "master-check";
const CHECK_VALUE = Buffer.alloc(32, 0x5a);
const now = () => new Date().toISOString();

export const KEY_SCHEMA = `
CREATE TABLE IF NOT EXISTS encryption_master (
  id INTEGER PRIMARY KEY CHECK (id = 1), provider TEXT NOT NULL, salt TEXT NOT NULL DEFAULT '',
  check_value TEXT NOT NULL, platform_migrated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, rotated_at TEXT
);
CREATE TABLE IF NOT EXISTS encryption_keys (
  scope TEXT NOT NULL, version INTEGER NOT NULL, wrapped_key TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (scope, version)
);
`;

export class MasterKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = "MasterKeyError";
  }
}

const validScope = (scope) => scope === "platform" || /^run:[a-f0-9-]{36}$/.test(scope);
const keyId = (scope, version) => `${scope}:v${version}`;

export async function readMasterRecord(store) {
  const [record] = await store.query("SELECT * FROM encryption_master WHERE id = 1");
  return record || null;
}

// Salt for passphrase-derived master keys, created on first use.
export async function passphraseSalt(store) {
  const record = await readMasterRecord(store);
  if (record?.salt) return { salt: Buffer.from(record.salt, "base64"), initialized: true };
  if (record)
    throw new MasterKeyError(
      `This installation's master key comes from the ${record.provider} provider, not a passphrase (switch with npm run keys -- rewrap)`,
    );
  return { salt: randomBytes(32), initialized: false };
}

export class KeyService {
  constructor(store, masterKey) {
    this.store = store;
    this.masterKey = masterKey;
    this.cache = new Map();
  }

  // Verifies the master key against the stored check value, or initialises a new
  // installation. A wrong key never reaches the data.
  static async open(store, masterKey, { provider, salt = null, allowInitialize = true } = {}) {
    const record = await readMasterRecord(store);
    if (record) {
      let check;
      try {
        check = unwrapKey(masterKey, record.check_value, CHECK_LABEL);
      } catch {
        throw new MasterKeyError("The master key is wrong: it does not match this installation");
      }
      if (!equalBytes(check, CHECK_VALUE))
        throw new MasterKeyError("The master key is wrong: it does not match this installation");
    } else {
      if (!allowInitialize) throw new MasterKeyError("Encryption has not been initialised for this installation");
      const [existing] = await store.query("SELECT COUNT(*) AS n FROM encryption_keys");
      if (Number(existing.n) > 0)
        throw new MasterKeyError("Data keys exist without a master key record; refusing to continue");
      await store.query(
        "INSERT INTO encryption_master (id, provider, salt, check_value, created_at) VALUES (1, ?, ?, ?, ?)",
        [provider || "unknown", salt ? salt.toString("base64") : "", wrapKey(masterKey, CHECK_VALUE, CHECK_LABEL), now()],
      );
    }
    return new KeyService(store, masterKey);
  }

  async keysFor(scope, { create = true } = {}) {
    if (!validScope(scope)) throw new Error(`Invalid key scope: ${scope}`);
    if (this.cache.has(scope)) return this.cache.get(scope);
    let rows = await this.store.query(
      "SELECT version, wrapped_key FROM encryption_keys WHERE scope = ? ORDER BY version ASC",
      [scope],
    );
    if (!rows.length) {
      if (!create) throw new MasterKeyError(`No data keys exist for ${scope}`);
      await this.store.query(
        "INSERT INTO encryption_keys (scope, version, wrapped_key, created_at) VALUES (?, 1, ?, ?) ON CONFLICT DO NOTHING",
        [scope, wrapKey(this.masterKey, randomKey(), keyId(scope, 1)), now()],
      );
      rows = await this.store.query(
        "SELECT version, wrapped_key FROM encryption_keys WHERE scope = ? ORDER BY version ASC",
        [scope],
      );
    }
    const keys = rows.map((row) => ({
      id: keyId(scope, Number(row.version)),
      key: unwrapKey(this.masterKey, row.wrapped_key, keyId(scope, Number(row.version))),
    }));
    const set = {
      scope,
      keys,
      current: keys.at(-1).id,
      // Lookup (deterministic) values always use the first key so equal values keep
      // matching after a rotation.
      lookup: keys[0].id,
    };
    this.cache.set(scope, set);
    return set;
  }

  // Serialised key set for an engine process; sent over its private pipe.
  async engineMessage(runId) {
    const set = await this.keysFor(`run:${runId}`);
    return JSON.stringify({
      mode: "encrypted",
      scope: set.scope,
      current: set.current,
      lookup: set.lookup,
      keys: set.keys.map(({ id, key }) => ({ id, key: key.toString("base64") })),
    });
  }

  // Adds a new data key version; new values are encrypted with it.
  async rotateDataKey(scope) {
    const set = await this.keysFor(scope);
    const version = set.keys.length + 1;
    await this.store.query(
      "INSERT INTO encryption_keys (scope, version, wrapped_key, created_at) VALUES (?, ?, ?, ?)",
      [scope, version, wrapKey(this.masterKey, randomKey(), keyId(scope, version)), now()],
    );
    this.cache.delete(scope);
    return this.keysFor(scope);
  }

  // Re-wraps every data key under a new master key, atomically.
  async rewrap(newMasterKey, { provider, salt = null } = {}) {
    await this.store.transaction(async (query) => {
      const rows = await query("SELECT scope, version, wrapped_key FROM encryption_keys");
      for (const row of rows) {
        const id = keyId(row.scope, Number(row.version));
        const key = unwrapKey(this.masterKey, row.wrapped_key, id);
        await query("UPDATE encryption_keys SET wrapped_key = ? WHERE scope = ? AND version = ?", [
          wrapKey(newMasterKey, key, id),
          row.scope,
          row.version,
        ]);
      }
      await query(
        "UPDATE encryption_master SET check_value = ?, provider = ?, salt = ?, rotated_at = ? WHERE id = 1",
        [wrapKey(newMasterKey, CHECK_VALUE, CHECK_LABEL), provider || "unknown", salt ? salt.toString("base64") : "", now()],
      );
    });
    this.masterKey = newMasterKey;
    this.cache.clear();
  }

  // Crypto-shredding: without its keys, a deleted run's data cannot be read anywhere.
  async destroy(scope) {
    if (!validScope(scope) || scope === "platform") throw new Error("Only run keys can be destroyed");
    await this.store.query("DELETE FROM encryption_keys WHERE scope = ?", [scope]);
    this.cache.delete(scope);
  }
}
