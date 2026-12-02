// Statement-level encryption policy.
//
// Every SQL statement is analysed once before it runs. The analysis decides which bound
// parameters must be encrypted (because they are written to, or compared with, an encrypted
// column) and rejects statements that would silently compute on ciphertext: searching,
// sorting, grouping, deduplicating or transforming an encrypted column in SQL. Such logic
// must run in JavaScript after decryption.
//
// Encrypted columns are identified by name and are listed in the registries below.
// "field" columns use randomised encryption; "lookup" columns use deterministic encryption
// and may additionally be compared for equality with a bound parameter (`col = ?`).

export class SqlEncryptionPolicyError extends Error {
  constructor(message, sql) {
    super(`${message}\n  SQL: ${String(sql).replace(/\s+/g, " ").trim().slice(0, 400)}`);
    this.name = "SqlEncryptionPolicyError";
  }
}

export function createRegistry({ fields = [], lookups = [] }) {
  const registry = { fields: new Set(fields), lookups: new Set(lookups) };
  for (const name of registry.lookups)
    if (registry.fields.has(name)) throw new Error(`Column ${name} cannot be both field and lookup`);
  registry.kindOf = (name) =>
    registry.fields.has(name) ? "field" : registry.lookups.has(name) ? "lookup" : null;
  return registry;
}

// Participant-written or participant-derived content in an experiment (engine) database.
export const ENGINE_REGISTRY = createRegistry({
  fields: [
    // messages and private interview answers
    "text",
    "answer_text",
    "raw_answer_text",
    // proposals, alternatives and ballot content
    "option_text",
    "custom_option_text",
    "replaces_option",
    "source_text",
    // AI analyses derived from participant text
    "analysis_json",
    "embedding_json",
    "extracted_preferences",
    "profile_info",
    "decision_text",
    "normalized_decision",
    "reason",
    "status_text",
    "agreed_points",
    "discussion_points",
    "recap_report",
    "topic_memory_json",
    "topic_timeline_json",
    "timeout_snapshot_json",
    "signals_json",
    "detail",
    // model traffic
    "prompt",
    "response",
    // questionnaires and topic choices
    "answers_json",
    "selected_topics_json",
  ],
  lookups: ["prolific_pid", "prolific_study_id", "prolific_session_id"],
});

// Account data in the platform database.
export const PLATFORM_REGISTRY = createRegistry({
  fields: ["name"],
  lookups: ["email"],
});

const EMPTY_LITERALS = new Set(["", "[]", "{}"]);
const SKIP_STATEMENTS = new Set([
  "CREATE", "ALTER", "DROP", "PRAGMA", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT",
  "RELEASE", "VACUUM", "ANALYZE", "REINDEX", "SET", "SHOW", "LOCK",
]);
const CLAUSE_KEYWORDS = {
  SELECT: "select", RETURNING: "select", FROM: "from", JOIN: "from", ON: "on",
  USING: "on", WHERE: "where", GROUP: "group", ORDER: "order", HAVING: "having",
  LIMIT: "limit", OFFSET: "limit", SET: "set", VALUES: "values", WINDOW: "order",
  PARTITION: "order", UNION: "none", EXCEPT: "none", INTERSECT: "none",
};
const PROJECTION_END = new Set([",", "AS", "FROM", ")", "EOF"]);
// Words that can precede "(" without being a function call.
const NOT_FUNCTIONS = new Set([
  "AND", "OR", "NOT", "IN", "ON", "WHERE", "WHEN", "THEN", "ELSE", "SELECT", "VALUES",
  "SET", "BY", "AS", "FROM", "JOIN", "HAVING", "EXISTS", "CASE", "RETURNING", "USING",
  "DISTINCT", "ALL", "ANY", "UNION", "INTO", "IS", "LIKE", "BETWEEN",
]);

export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  let param = 0;
  const text = String(sql);
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (c === "'") {
      let j = i + 1;
      let value = "";
      for (;;) {
        if (j >= text.length) throw new SqlEncryptionPolicyError("Unterminated string literal", sql);
        if (text[j] === "'" && text[j + 1] === "'") {
          value += "'";
          j += 2;
        } else if (text[j] === "'") break;
        else value += text[j++];
      }
      tokens.push({ type: "str", value });
      i = j + 1;
    } else if (c === '"' || c === "`") {
      const end = text.indexOf(c, i + 1);
      if (end < 0) throw new SqlEncryptionPolicyError("Unterminated identifier", sql);
      const value = text.slice(i + 1, end);
      tokens.push({ type: "id", value, upper: value.toUpperCase(), quoted: true });
      i = end + 1;
    } else if (c === "?") {
      tokens.push({ type: "param", index: param++ });
      i++;
    } else if (c === "$" && /[0-9]/.test(text[i + 1] || "")) {
      throw new SqlEncryptionPolicyError("Use ? placeholders, not $n, in engine and platform SQL", sql);
    } else if (/[0-9]/.test(c)) {
      let j = i;
      while (j < text.length && /[0-9.eE]/.test(text[j])) j++;
      tokens.push({ type: "num", value: text.slice(i, j) });
      i = j;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) j++;
      const value = text.slice(i, j);
      tokens.push({ type: "id", value, upper: value.toUpperCase() });
      i = j;
    } else {
      const two = text.slice(i, i + 2);
      if (["!=", "<>", "<=", ">=", "||", "::", "->", "=="].includes(two)) {
        tokens.push({ type: "op", value: two === "==" ? "=" : two });
        i += 2;
      } else {
        tokens.push({ type: "op", value: c });
        i++;
      }
    }
  }
  return tokens;
}

const isOp = (token, value) => token?.type === "op" && token.value === value;
const isKw = (token, value) => token?.type === "id" && !token.quoted && token.upper === value;
const columnName = (token) => (token?.type === "id" ? token.value.toLowerCase() : null);

function splitStatements(tokens) {
  const statements = [];
  let current = [];
  let depth = 0;
  for (const token of tokens) {
    if (isOp(token, "(")) depth++;
    if (isOp(token, ")")) depth--;
    if (isOp(token, ";") && depth === 0) {
      if (current.length) statements.push(current);
      current = [];
    } else current.push(token);
  }
  if (current.length) statements.push(current);
  return statements;
}

function matchParen(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isOp(tokens[i], "(")) depth++;
    if (isOp(tokens[i], ")") && --depth === 0) return i;
  }
  return -1;
}

// Split tokens[start, end) on commas at depth 0; returns [start, end) ranges.
function splitCommas(tokens, start, end) {
  const ranges = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < end; i++) {
    if (isOp(tokens[i], "(")) depth++;
    if (isOp(tokens[i], ")")) depth--;
    if (isOp(tokens[i], ",") && depth === 0) {
      ranges.push([from, i]);
      from = i + 1;
    }
  }
  if (from < end) ranges.push([from, end]);
  return ranges;
}

// Index of the first token in [start, end) at depth 0 that is one of the keywords.
function findKeyword(tokens, start, end, keywords) {
  let depth = 0;
  for (let i = start; i < end; i++) {
    if (isOp(tokens[i], "(")) depth++;
    if (isOp(tokens[i], ")")) depth--;
    if (depth === 0 && tokens[i].type === "id" && !tokens[i].quoted && keywords.includes(tokens[i].upper)) return i;
  }
  return end;
}

// A column reference occupying [start, end): `col` or `alias.col`.
function columnRef(tokens, start, end) {
  if (end - start === 1 && tokens[start].type === "id") return columnName(tokens[start]);
  if (end - start === 3 && tokens[start].type === "id" && isOp(tokens[start + 1], ".") && tokens[start + 2].type === "id")
    return columnName(tokens[start + 2]);
  return null;
}

function constantValue(tokens, start, end) {
  if (end - start !== 1) return { constant: false };
  const token = tokens[start];
  if (isKw(token, "NULL")) return { constant: true, empty: true };
  if (token.type === "str") return { constant: true, empty: EMPTY_LITERALS.has(token.value.trim()) };
  if (token.type === "num") return { constant: true, empty: false };
  return { constant: false };
}

class Analysis {
  constructor(sql, tokens, registry) {
    this.sql = sql;
    this.tokens = tokens;
    this.registry = registry;
    this.encrypt = new Map(); // parameter index -> "field" | "lookup"
    this.consumed = new Set(); // token indexes already validated by the write rules
  }
  fail(message) {
    throw new SqlEncryptionPolicyError(message, this.sql);
  }
  mark(start, end) {
    for (let i = start; i < end; i++) this.consumed.add(i);
  }
  // Validate the value written to an encrypted column.
  assignValue(column, kind, start, end, { allowColumnCopy = true } = {}) {
    const { tokens } = this;
    if (end - start === 1 && tokens[start].type === "param") {
      this.encrypt.set(tokens[start].index, kind);
      this.mark(start, end);
      return;
    }
    const constant = constantValue(tokens, start, end);
    if (constant.constant) {
      if (!constant.empty)
        this.fail(`Encrypted column ${column} may only be set from a bound parameter, not a literal`);
      this.mark(start, end);
      return;
    }
    const source = columnRef(tokens, start, end);
    if (allowColumnCopy && source && this.registry.kindOf(source) === kind) {
      // Copying ciphertext between encrypted columns of the same kind.
      this.mark(start, end);
      return;
    }
    this.fail(`Encrypted column ${column} may only be set from a bound parameter (no SQL expressions)`);
  }
  assignments(start, end) {
    const { tokens } = this;
    for (const [from, to] of splitCommas(tokens, start, end)) {
      let eq = from;
      while (eq < to && !isOp(tokens[eq], "=")) eq++;
      if (eq >= to) this.fail("Malformed SET clause");
      const target = columnRef(tokens, from, eq);
      const kind = target && this.registry.kindOf(target);
      this.mark(from, eq + 1);
      if (kind) this.assignValue(target, kind, eq + 1, to);
    }
  }
  insert() {
    const { tokens } = this;
    let i = 0;
    while (i < tokens.length && !isKw(tokens[i], "INTO")) i++;
    if (i >= tokens.length) this.fail("Malformed INSERT");
    i += 2; // INTO table
    if (isKw(tokens[i], "AS")) i += 2;
    if (!isOp(tokens[i], "(")) {
      this.fail("INSERT statements must name their columns");
    }
    const close = matchParen(tokens, i);
    const columns = splitCommas(tokens, i + 1, close).map(([a, b]) => columnRef(tokens, a, b));
    this.mark(0, close + 1);
    i = close + 1;
    const conflict = findKeyword(tokens, i, tokens.length, ["ON", "RETURNING"]);
    if (isKw(tokens[i], "VALUES")) {
      this.mark(i, i + 1);
      let j = i + 1;
      while (j < conflict && isOp(tokens[j], "(")) {
        const end = matchParen(tokens, j);
        const values = splitCommas(tokens, j + 1, end);
        if (values.length !== columns.length) this.fail("INSERT column and value counts differ");
        values.forEach(([a, b], index) => {
          const kind = columns[index] && this.registry.kindOf(columns[index]);
          if (kind) this.assignValue(columns[index], kind, a, b, { allowColumnCopy: false });
        });
        j = end + 1;
        if (isOp(tokens[j], ",")) j++;
      }
    } else if (isKw(tokens[i], "SELECT")) {
      const from = findKeyword(tokens, i + 1, conflict, ["FROM"]);
      const items = splitCommas(tokens, i + 1, from);
      if (items.length !== columns.length) this.fail("INSERT … SELECT column counts differ");
      this.mark(i, i + 1);
      items.forEach(([a, b], index) => {
        const kind = columns[index] && this.registry.kindOf(columns[index]);
        if (kind) this.assignValue(columns[index], kind, a, b);
      });
    } else if (!isKw(tokens[i], "DEFAULT")) this.fail("Unsupported INSERT form");
    // ON CONFLICT (...) DO UPDATE SET ... [WHERE ...]
    if (isKw(tokens[conflict], "ON")) {
      const set = findKeyword(tokens, conflict, tokens.length, ["SET"]);
      if (set < tokens.length) {
        const end = findKeyword(tokens, set + 1, tokens.length, ["WHERE", "RETURNING"]);
        this.mark(conflict, set + 1);
        this.assignments(set + 1, end);
      }
    }
  }
  update() {
    const { tokens } = this;
    const set = findKeyword(tokens, 0, tokens.length, ["SET"]);
    if (set >= tokens.length) this.fail("Malformed UPDATE");
    const end = findKeyword(tokens, set + 1, tokens.length, ["WHERE", "FROM", "RETURNING"]);
    this.mark(0, set + 1);
    this.assignments(set + 1, end);
  }
  // Every remaining reference to an encrypted column must be harmless on ciphertext.
  references() {
    const { tokens } = this;
    const clauses = ["none"];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (isOp(token, "(")) clauses.push("expr");
      else if (isOp(token, ")")) clauses.pop();
      else if (token.type === "id" && !token.quoted && CLAUSE_KEYWORDS[token.upper] && !isOp(tokens[i - 1], "."))
        clauses[clauses.length - 1] = CLAUSE_KEYWORDS[token.upper];
      if (this.consumed.has(i) || token.type !== "id") continue;
      const name = columnName(token);
      const kind = this.registry.kindOf(name);
      if (!kind) continue;
      if (isOp(tokens[i + 1], "(") || isOp(tokens[i + 1], ".")) continue; // function name or qualifier
      if (isKw(tokens[i - 1], "AS")) continue; // alias declaration
      const start = isOp(tokens[i - 1], ".") ? i - 2 : i;
      this.reference(name, kind, start, i, clauses[clauses.length - 1]);
    }
  }
  reference(name, kind, start, at, clause) {
    const { tokens } = this;
    let unitStart = start;
    let unitEnd = at + 1;
    const fn = tokens[start - 2];
    if (isOp(tokens[start - 1], "(") && fn?.type === "id" && !fn.quoted && !NOT_FUNCTIONS.has(fn.upper)) {
      const upper = fn.upper;
      if (upper === "COUNT" && isOp(tokens[unitEnd], ")")) return;
      if ((upper === "COALESCE" || upper === "IFNULL") && isOp(tokens[unitEnd], ",")) {
        const close = matchParen(tokens, start - 1);
        const fallback = constantValue(tokens, unitEnd + 1, close);
        if (!fallback.constant) this.fail(`${upper}(${name}, …) must fall back to a constant`);
        unitStart = start - 2;
        unitEnd = close + 1;
      } else if (upper === "TRIM" && isOp(tokens[unitEnd], ")")) {
        unitStart = start - 2;
        unitEnd = unitEnd + 1;
        if (!this.emptinessCheck(unitStart, unitEnd))
          this.fail(`TRIM(${name}) on an encrypted column is only allowed in an emptiness check`);
        return;
      } else this.fail(`SQL function ${upper}() cannot operate on encrypted column ${name}`);
    }
    if (isKw(tokens[unitEnd], "IS")) return; // IS [NOT] NULL
    if (this.emptinessCheck(unitStart, unitEnd)) return;
    if (kind === "lookup" && this.lookupComparison(unitStart, unitEnd)) return;
    if (clause === "select") {
      const before = tokens[unitStart - 1];
      const after = tokens[unitEnd] || { type: "op", value: "EOF" };
      if (isKw(before, "DISTINCT"))
        this.fail(`DISTINCT cannot be applied to encrypted column ${name}`);
      const afterKey = after.type === "id" && !after.quoted ? after.upper : after.value;
      if ((isKw(before, "SELECT") || isOp(before, ",") || isKw(before, "RETURNING")) &&
          (PROJECTION_END.has(afterKey) || (after.type === "id" && !CLAUSE_KEYWORDS[after.upper])))
        return;
    }
    this.fail(`Encrypted column ${name} cannot be used in SQL ${clause === "select" ? "expressions" : `${clause.toUpperCase()} clauses`}; filter, sort or group in JavaScript after decryption`);
  }
  emptinessCheck(start, end) {
    const { tokens } = this;
    const op = tokens[end];
    if (op?.type === "op" && ["=", "!=", "<>"].includes(op.value)) {
      const value = constantValue(this.tokens, end + 1, end + 2);
      return value.constant && value.empty;
    }
    const before = tokens[start - 1];
    if (before?.type === "op" && ["=", "!=", "<>"].includes(before.value)) {
      const value = constantValue(this.tokens, start - 2, start - 1);
      return value.constant && value.empty;
    }
    return false;
  }
  lookupComparison(start, end) {
    const { tokens } = this;
    const op = tokens[end];
    if (isOp(op, "=") && tokens[end + 1]?.type === "param") {
      this.encrypt.set(tokens[end + 1].index, "lookup");
      this.mark(end + 1, end + 2);
      return true;
    }
    if (isOp(op, "=")) {
      const other = columnRef(tokens, end + 1, isOp(tokens[end + 2], ".") ? end + 4 : end + 2);
      if (other && this.registry.kindOf(other) === "lookup") return true;
    }
    if (isKw(op, "IN") && isOp(tokens[end + 1], "(")) {
      const close = matchParen(tokens, end + 1);
      for (const [a, b] of splitCommas(tokens, end + 2, close)) {
        if (b - a !== 1 || tokens[a].type !== "param") return false;
        this.encrypt.set(tokens[a].index, "lookup");
        this.mark(a, b);
      }
      return true;
    }
    return false;
  }
}

function analyzeTokens(sql, tokens, registry) {
  const analysis = new Analysis(sql, tokens, registry);
  const first = tokens[0];
  if (!first) return analysis;
  const keyword = first.type === "id" ? first.upper : "";
  if (SKIP_STATEMENTS.has(keyword)) return analysis;
  if (keyword === "INSERT" || keyword === "REPLACE") analysis.insert();
  else if (keyword === "UPDATE") analysis.update();
  analysis.references();
  return analysis;
}

export function analyzeStatement(sql, registry) {
  const statements = splitStatements(tokenize(sql));
  if (statements.length > 1) throw new SqlEncryptionPolicyError("Prepared statements must contain one statement", sql);
  const analysis = analyzeTokens(sql, statements[0] || [], registry);
  return { encrypt: analysis.encrypt };
}

export function analyzeScript(sql, registry) {
  const tokens = tokenize(sql);
  if (tokens.some((token) => token.type === "param"))
    throw new SqlEncryptionPolicyError("Scripts run with exec() cannot have parameters", sql);
  for (const statement of splitStatements(tokens)) analyzeTokens(sql, statement, registry);
}
