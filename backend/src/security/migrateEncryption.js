// One-time, in-place encryption of data written before encryption at rest was enabled.
// Runs inside one transaction, verifies the result before committing, and records a
// marker so it runs once per database. Safe to re-run: values that are already encrypted
// are left untouched, and an interrupted run leaves the database unchanged.
import { isEncrypted } from "./envelope.js";
import { parseEncrypted } from "./envelope.js";
import { encryptionEnabled, keyringStatus, protectLookup, protectValue, revealValue } from "./keyring.js";

export const ENCRYPTION_MIGRATION = "encryption-at-rest-v1";
const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;
export const needsEncryption = (value) =>
  typeof value === "string" && value.trim() !== "" && !isEncrypted(value) && !["[]", "{}"].includes(value.trim());

function isPostgres(raw) {
  return typeof raw.call === "function";
}

function tables(raw) {
  return raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
}

function columns(raw, table) {
  return raw.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

function primaryKey(raw, table) {
  if (isPostgres(raw)) {
    return raw
      .prepare(
        `SELECT kcu.column_name AS name FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
         WHERE tc.table_schema = current_schema() AND tc.table_name = ? AND tc.constraint_type = 'PRIMARY KEY'
         ORDER BY kcu.ordinal_position`,
      )
      .all(table)
      .map((row) => row.name);
  }
  const keyed = raw.prepare(`PRAGMA table_info(${table})`).all().filter((row) => row.pk > 0);
  return keyed.length ? keyed.sort((a, b) => a.pk - b.pk).map((row) => row.name) : ["rowid"];
}

// Encrypts every plain value of the registry's columns. Returns a summary.
export function encryptExistingEngineData(raw, registry) {
  if (!encryptionEnabled()) return { skipped: "encryption disabled" };
  raw.exec("CREATE TABLE IF NOT EXISTS app_migrations (migration_key TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  if (raw.prepare("SELECT 1 FROM app_migrations WHERE migration_key = ?").get(ENCRYPTION_MIGRATION))
    return { skipped: "already migrated" };
  const summary = { tables: 0, values: 0 };
  const migrate = raw.transaction(() => {
    for (const table of tables(raw)) {
      const sensitive = columns(raw, table).filter((name) => registry.kindOf(name));
      if (!sensitive.length) continue;
      const key = primaryKey(raw, table);
      const select = raw.prepare(
        `SELECT ${[...key, ...sensitive].map(quote).join(", ")} FROM ${quote(table)}`,
      );
      let touched = false;
      for (const row of select.all()) {
        const changes = sensitive.filter((name) => needsEncryption(row[name]));
        if (!changes.length) continue;
        const values = changes.map((name) =>
          registry.kindOf(name) === "lookup" ? protectLookup(row[name], name) : protectValue(row[name], name),
        );
        raw
          .prepare(
            `UPDATE ${quote(table)} SET ${changes.map((name) => `${quote(name)} = ?`).join(", ")} WHERE ${key
              .map((name) => `${name === "rowid" ? "rowid" : quote(name)} = ?`)
              .join(" AND ")}`,
          )
          .run(...values, ...key.map((name) => row[name]));
        summary.values += changes.length;
        touched = true;
      }
      if (touched) summary.tables++;
      // Verify before committing: nothing plain remains and everything decrypts.
      for (const row of raw.prepare(`SELECT ${sensitive.map(quote).join(", ")} FROM ${quote(table)}`).all())
        for (const name of sensitive) {
          if (needsEncryption(row[name])) throw new Error(`Encryption migration left plain text in ${table}.${name}`);
          if (isEncrypted(row[name])) revealValue(row[name]);
        }
    }
    raw
      .prepare("INSERT INTO app_migrations (migration_key, applied_at) VALUES (?, ?)")
      .run(ENCRYPTION_MIGRATION, new Date().toISOString());
  });
  migrate();
  if (summary.values) compact(raw, tables(raw).filter((table) => columns(raw, table).some((name) => registry.kindOf(name))));
  return summary;
}

// The replaced plain values must not survive in free pages, the WAL or dead tuples.
// SQLite: secure_delete is on, and VACUUM rebuilds the file after the WAL is folded in.
// PostgreSQL: VACUUM FULL rewrites the touched tables (it cannot run in a transaction).
function compact(raw, touchedTables) {
  if (isPostgres(raw)) {
    for (const table of touchedTables) raw.exec(`VACUUM FULL ${quote(table)}`);
    return;
  }
  raw.pragma("wal_checkpoint(TRUNCATE)");
  raw.exec("VACUUM");
  raw.pragma("wal_checkpoint(TRUNCATE)");
}

// After a data key rotation: re-encrypts every value written with an older key version
// under the current one (lookup values keep the first key by design), verifies, commits
// and compacts. Afterwards the old key versions protect nothing in this database.
export function reencryptEngineData(raw, registry) {
  const { current } = keyringStatus();
  if (!current) throw new Error("No data keys configured");
  const summary = { tables: 0, values: 0 };
  const stale = (value) => typeof value === "string" && value.startsWith("enc:v1:") && parseEncrypted(value).keyId !== current;
  const touchedTables = [];
  raw.transaction(() => {
    for (const table of tables(raw)) {
      const sensitive = columns(raw, table).filter((name) => registry.kindOf(name) && registry.kindOf(name) !== "lookup");
      if (!sensitive.length) continue;
      const key = primaryKey(raw, table);
      let touched = false;
      for (const row of raw.prepare(`SELECT ${[...key, ...sensitive].map(quote).join(", ")} FROM ${quote(table)}`).all()) {
        const changes = sensitive.filter((name) => stale(row[name]));
        if (!changes.length) continue;
        raw
          .prepare(
            `UPDATE ${quote(table)} SET ${changes.map((name) => `${quote(name)} = ?`).join(", ")} WHERE ${key
              .map((name) => `${name === "rowid" ? "rowid" : quote(name)} = ?`)
              .join(" AND ")}`,
          )
          .run(...changes.map((name) => protectValue(revealValue(row[name]), name)), ...key.map((name) => row[name]));
        summary.values += changes.length;
        touched = true;
      }
      for (const row of raw.prepare(`SELECT ${sensitive.map(quote).join(", ")} FROM ${quote(table)}`).all())
        for (const name of sensitive)
          if (stale(row[name])) throw new Error(`Re-encryption left an old key version in ${table}.${name}`);
      if (touched) {
        summary.tables++;
        touchedTables.push(table);
      }
    }
  })();
  if (summary.values) compact(raw, touchedTables);
  return summary;
}
