// Verifies encryption at rest on a live installation, read-only and without keys:
//   npm run check:at-rest
// Reads the raw stored values of every encrypted column, in the platform database and
// in every run (SQLite files or PostgreSQL run schemas), and reports each table and
// column that still holds plain text. Exits 1 if any is found. Safe while the platform
// runs: SQLite is opened read-only, PostgreSQL sessions are read-only transactions.
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { ENGINE_REGISTRY, PLATFORM_REGISTRY } from "./sqlPolicy.js";
import { needsEncryption, ENCRYPTION_MIGRATION } from "./migrateEncryption.js";

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

async function scanSqlite(file, registry) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").pluck().all();
    const migrated = tables.includes("app_migrations")
      ? !!db.prepare("SELECT 1 FROM app_migrations WHERE migration_key = ?").get(ENCRYPTION_MIGRATION)
      : null;
    const findings = [];
    let values = 0;
    for (const table of tables) {
      const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all().map((c) => c.name).filter((c) => registry.kindOf(c));
      for (const column of columns) {
        let plain = 0;
        for (const value of db.prepare(`SELECT ${quote(column)} FROM ${quote(table)}`).pluck().iterate()) {
          values++;
          if (needsEncryption(value)) plain++;
        }
        if (plain) findings.push({ table, column, plain });
      }
    }
    return { findings, values, migrated };
  } finally {
    db.close();
  }
}

async function scanPostgres(client, schema, registry) {
  const { rows } = await client.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position",
    [schema],
  );
  const findings = [];
  let values = 0;
  for (const { table_name: table, column_name: column } of rows) {
    if (!registry.kindOf(column)) continue;
    const result = await client.query(`SELECT ${quote(column)}::text AS v FROM ${quote(schema)}.${quote(table)}`);
    let plain = 0;
    for (const { v } of result.rows) {
      values++;
      if (needsEncryption(v)) plain++;
    }
    if (plain) findings.push({ table, column, plain });
  }
  let migrated = null;
  if (rows.some((row) => row.table_name === "app_migrations"))
    migrated = (await client.query(`SELECT 1 FROM ${quote(schema)}.app_migrations WHERE migration_key = $1`, [ENCRYPTION_MIGRATION])).rowCount > 0;
  return { findings, values, migrated };
}

export async function checkAtRest({ dataDir = path.resolve(process.env.CIME_DATA_DIR || "data"), url = process.env.DATABASE_URL } = {}) {
  const report = [];
  if (url) {
    const client = new pg.Client({ connectionString: url, options: "-c default_transaction_read_only=on" });
    await client.connect();
    try {
      report.push({ scope: "platform", ...(await scanPostgres(client, "cime_platform", PLATFORM_REGISTRY)) });
      const { rows } = await client.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name LIKE 'cime\\_run\\_%' ORDER BY schema_name");
      for (const { schema_name: schema } of rows) report.push({ scope: schema, ...(await scanPostgres(client, schema, ENGINE_REGISTRY)) });
    } finally {
      await client.end();
    }
  } else {
    report.push({ scope: "platform", ...(await scanSqlite(path.join(dataDir, "platform.db"), PLATFORM_REGISTRY)) });
    const runs = path.join(dataDir, "runs");
    for (const id of fs.existsSync(runs) ? fs.readdirSync(runs).sort() : []) {
      const file = path.join(runs, id, "chat.db");
      if (fs.existsSync(file)) report.push({ scope: `run ${id}`, ...(await scanSqlite(file, ENGINE_REGISTRY)) });
    }
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await checkAtRest();
  let plain = 0;
  let values = 0;
  for (const entry of report) {
    values += entry.values;
    const count = entry.findings.reduce((sum, f) => sum + f.plain, 0);
    plain += count;
    const state = entry.scope === "platform" ? "" : entry.migrated === false ? " (not migrated yet)" : "";
    if (count) {
      console.log(`PLAIN TEXT  ${entry.scope}${state}`);
      for (const f of entry.findings) console.log(`  ${f.table}.${f.column}: ${f.plain} value(s)`);
    } else console.log(`ok          ${entry.scope}: no plain text in ${entry.values} value(s)`);
  }
  console.log(`\n${report.length} database(s), ${values} value(s) in encrypted columns, ${plain} in plain text.`);
  process.exitCode = plain ? 1 : 0;
}
