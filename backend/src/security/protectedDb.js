// Wraps a better-sqlite3 database or the PostgreSQL adapter so that encrypted columns are
// encrypted on every write and decrypted on every read, with no changes to calling code.
import { analyzeScript, analyzeStatement } from "./sqlPolicy.js";
import { encryptionEnabled, protectLookup, protectValue, revealValue } from "./keyring.js";
import { isEncrypted } from "./envelope.js";

export class PlaintextInEncryptedColumnError extends Error {
  constructor(column) {
    super(`Plain text found in encrypted column ${column}; run the encryption migration first`);
    this.name = "PlaintextInEncryptedColumnError";
  }
}

const ALLOWED_PLAIN = new Set(["", "[]", "{}"]);

export function createRowRevealer(registry) {
  return function revealRow(row) {
    if (!row || typeof row !== "object") return row;
    for (const key of Object.keys(row)) {
      const value = row[key];
      if (typeof value !== "string") continue;
      if (isEncrypted(value)) row[key] = revealValue(value);
      // The key state is consulted only when it matters, so rows without protected
      // content (e.g. key records read before unlocking) never need data keys.
      else if (registry.kindOf(key) && !ALLOWED_PLAIN.has(value.trim()) && encryptionEnabled())
        throw new PlaintextInEncryptedColumnError(key);
    }
    return row;
  };
}

export function protectParams(params, policy) {
  if (!policy.encrypt.size) return params;
  // better-sqlite3 binds arrays positionally; flatten them like it does.
  const flat = params.flatMap((value) => (Array.isArray(value) ? value : [value]));
  if (flat.some((value) => value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Date)))
    throw new Error("Named parameters are not supported for statements that touch encrypted columns");
  for (const [index, kind] of policy.encrypt)
    if (index < flat.length)
      flat[index] = kind === "lookup" ? protectLookup(flat[index]) : protectValue(flat[index]);
  return flat;
}

export function protectDatabase(raw, registry) {
  const cache = new Map();
  const revealRow = createRowRevealer(registry);
  const policyFor = (sql) => {
    let policy = cache.get(sql);
    if (!policy) {
      policy = analyzeStatement(sql, registry);
      if (cache.size > 5000) cache.clear();
      cache.set(sql, policy);
    }
    return policy;
  };
  const wrapper = {
    prepare(sql) {
      const policy = policyFor(sql);
      const statement = raw.prepare(sql);
      return {
        get reader() {
          return statement.reader;
        },
        run: (...params) => statement.run(...protectParams(params, policy)),
        get: (...params) => revealRow(statement.get(...protectParams(params, policy))),
        all: (...params) => statement.all(...protectParams(params, policy)).map(revealRow),
      };
    },
    exec(sql) {
      analyzeScript(sql, registry);
      return raw.exec(sql);
    },
    pragma: (...args) => raw.pragma(...args),
    transaction: (fn) => raw.transaction(fn),
    close: () => raw.close(),
    get inTransaction() {
      return raw.inTransaction;
    },
    get open() {
      return raw.open;
    },
    get storageBackend() {
      return raw.constructor.name;
    },
  };
  return wrapper;
}
