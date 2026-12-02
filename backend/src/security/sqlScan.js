// Static check of every SQL statement written in the backend source. Each string or
// template literal that starts like SQL is analysed with the encryption policy, so a
// statement that would compute on ciphertext is caught even on code paths no test runs.
// Statements assembled at run time (template literals with interpolations) are analysed
// with placeholders and, if their shape cannot be checked statically, reported as
// dynamic: the same policy is enforced on them when they execute.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acorn from "acorn";
import * as walk from "acorn-walk";
import { analyzeScript, analyzeStatement, ENGINE_REGISTRY, PLATFORM_REGISTRY } from "./sqlPolicy.js";

const SQL_START = /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|REPLACE)\b/i;
const PLATFORM_FILES = new Set([
  "platform/store.js",
  "platform/accounts.js",
  "platform/routes.js",
  "platform/runService.js",
  "platform/modelBudget.js",
  "platform/server.js",
  "platform/security.js",
  "platform/prolific.js",
  "platform/workerManager.js",
  "security/keyService.js",
]);
// The legacy importer reads an old, unencrypted source database through its own
// connection; its source-side statements are copied verbatim and need no policy.
// translateSql.js holds rewrite patterns applied after the policy, not statements, and
// sqlPolicy.js holds error messages.
const SKIP_FILES = new Set([
  "platform/importLegacy.js",
  "security/sqlScan.js",
  "security/sqlPolicy.js",
  "security/migrateEncryption.js", // works on the raw handle by design, verified by its own test
  "security/atRestCheck.js", // reads raw ciphertext without keys by design, read-only, covered by stored-runs tests
  "storage/translateSql.js",
]);

function literalText(node) {
  if (node.type === "Literal" && typeof node.value === "string") return { sql: node.value, dynamic: false };
  if (node.type === "TemplateLiteral") {
    const parts = [];
    node.quasis.forEach((quasi, index) => {
      parts.push(quasi.value.cooked ?? quasi.value.raw);
      if (index < node.expressions.length) parts.push(" __dyn__ ");
    });
    return { sql: parts.join(""), dynamic: node.expressions.length > 0 };
  }
  return null;
}

export function scanSource(sourceRoot) {
  const violations = [];
  const dynamic = [];
  let statements = 0;
  const files = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith(".js")) files.push(full);
    }
  };
  visit(sourceRoot);
  for (const file of files) {
    const relative = path.relative(sourceRoot, file).split(path.sep).join("/");
    if (SKIP_FILES.has(relative)) continue;
    const registry = PLATFORM_FILES.has(relative) ? PLATFORM_REGISTRY : ENGINE_REGISTRY;
    const source = fs.readFileSync(file, "utf8");
    const ast = acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true, allowHashBang: true });
    const seen = new Set();
    const check = (node) => {
      if (seen.has(node)) return;
      seen.add(node);
      const literal = literalText(node);
      if (!literal || !SQL_START.test(literal.sql)) return;
      statements++;
      const location = `${relative}:${node.loc.start.line}`;
      try {
        if (literal.sql.trim().replace(/;\s*$/, "").includes(";")) analyzeScript(literal.sql, registry);
        else analyzeStatement(literal.sql, registry);
      } catch (error) {
        if (error.name !== "SqlEncryptionPolicyError") throw error;
        (literal.dynamic ? dynamic : violations).push({ location, message: error.message.split("\n")[0], sql: literal.sql.replace(/\s+/g, " ").trim() });
      }
    };
    walk.full(ast, (node) => {
      if (node.type === "Literal" || node.type === "TemplateLiteral") check(node);
    });
  }
  return { statements, violations, dynamic };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const result = scanSource(root);
  for (const v of result.violations) console.log(`VIOLATION ${v.location}\n  ${v.message}\n  ${v.sql.slice(0, 300)}\n`);
  for (const v of result.dynamic) console.log(`DYNAMIC   ${v.location}\n  ${v.message}\n  ${v.sql.slice(0, 300)}\n`);
  console.log(`${result.statements} SQL statements checked, ${result.violations.length} violations, ${result.dynamic.length} dynamic statements to verify at run time.`);
  process.exitCode = result.violations.length ? 1 : 0;
}
