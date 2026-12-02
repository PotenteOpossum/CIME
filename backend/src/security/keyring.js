// Data keys held by this process, for the single key scope it serves:
//   "platform"        the platform supervisor (accounts, run metadata)
//   "run:<run id>"    one experiment engine (all participant data of that run)
//
// Engines receive their keys from the supervisor through an inherited pipe (CIME_KEY_FD),
// never through environment variables or files. The supervisor unwraps them with the
// master key, which never leaves the supervisor's memory.
import fs from "node:fs";
import {
  decryptValue,
  encryptField,
  encryptLookup,
  isEncrypted,
  parseEncrypted,
} from "./envelope.js";

const state = {
  mode: "unset", // "unset" | "locked" | "plaintext" | "encrypted"
  scope: null,
  keys: new Map(),
  current: null,
  lookup: null,
};

const production = () => process.env.NODE_ENV === "production";

export class EncryptionUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "EncryptionUnavailableError";
  }
}

export function configureKeyring({ scope, keys, current, lookup }) {
  if (!scope || !Array.isArray(keys) || !keys.length)
    throw new Error("A key scope and at least one data key are required");
  const map = new Map();
  for (const { id, key } of keys) {
    const buffer = Buffer.isBuffer(key) ? key : Buffer.from(key, "base64");
    if (buffer.length !== 32) throw new Error(`Data key ${id} must be 32 bytes`);
    if (!id.startsWith(`${scope}:v`))
      throw new Error(`Data key ${id} does not belong to scope ${scope}`);
    map.set(id, buffer);
  }
  if (!map.has(current) || !map.has(lookup))
    throw new Error("The current and lookup keys must be among the provided keys");
  Object.assign(state, { mode: "encrypted", scope, keys: map, current, lookup });
}

// The platform supervisor and its command-line tools open the platform store before they
// have the master key (to read the salt and check value). Until configureKeyring() or
// configurePlaintext() is called the process is "locked": every attempt to encrypt or
// decrypt fails, and nothing falls back to plain text automatically.
export function lockKeyring() {
  if (state.mode === "unset") state.mode = "locked";
}

export function configurePlaintext(reason) {
  if (production())
    throw new EncryptionUnavailableError("Encryption cannot be disabled in production");
  if (state.mode === "encrypted")
    throw new Error("Encryption is already configured for this process");
  state.mode = "plaintext";
  if (process.env.NODE_ENV !== "test")
    console.warn(
      `\n*** CIME ENCRYPTION IS OFF (${reason}). Development only: participant data is stored in plain text. ***\n`,
    );
}

// Engines started by the supervisor read their keys synchronously from the inherited
// pipe before the database is first used.
function loadFromPipe() {
  const fd = Number(process.env.CIME_KEY_FD);
  delete process.env.CIME_KEY_FD;
  const chunks = [];
  const buffer = Buffer.alloc(65536);
  const deadline = Date.now() + 15000;
  for (;;) {
    let read;
    try {
      read = fs.readSync(fd, buffer, 0, buffer.length, null);
    } catch (error) {
      if (error.code !== "EAGAIN") throw error;
      if (Date.now() > deadline)
        throw new EncryptionUnavailableError("Timed out waiting for data keys from the supervisor");
      continue;
    }
    if (!read) break;
    chunks.push(Buffer.from(buffer.subarray(0, read)));
  }
  try {
    fs.closeSync(fd);
  } catch {
    /* already closed */
  }
  const message = JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  chunks.forEach((chunk) => chunk.fill(0));
  if (message?.mode === "plaintext") return configurePlaintext("development supervisor");
  if (!message?.keys) throw new EncryptionUnavailableError("The supervisor sent no data keys");
  configureKeyring(message);
}

function ensureConfigured() {
  if (state.mode === "locked")
    throw new EncryptionUnavailableError("CIME is locked: no data keys until the master key is provided");
  if (state.mode !== "unset") return;
  if (process.env.CIME_KEY_FD) return loadFromPipe();
  // Tests that use the engine database directly, without a supervisor.
  if (process.env.NODE_ENV === "test" && process.env.CIME_TEST_DATA_KEY) {
    const runId = /^[a-f0-9-]{36}$/.test(process.env.CIME_RUN_ID || "") ? process.env.CIME_RUN_ID : "00000000-0000-4000-8000-000000000000";
    const scope = `run:${runId}`;
    const id = `${scope}:v1`;
    return configureKeyring({
      scope,
      keys: [{ id, key: process.env.CIME_TEST_DATA_KEY }],
      current: id,
      lookup: id,
    });
  }
  if (production() || process.env.CIME_ENCRYPTION === "required")
    throw new EncryptionUnavailableError(
      "No data keys are available. The CIME engine must be started by the unlocked platform supervisor.",
    );
  configurePlaintext("no keys configured");
}

export function encryptionEnabled() {
  ensureConfigured();
  return state.mode === "encrypted";
}

export function keyScope() {
  ensureConfigured();
  return state.scope;
}

// Whitespace-only strings carry no information and stay as they are, so SQL emptiness
// checks such as TRIM(col) != '' keep working on encrypted columns.
const storable = (value) => value !== null && value !== undefined && String(value).trim() !== "";

function plainString(value, column) {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array)
    throw new Error(`Binary values cannot be stored in encrypted column ${column}`);
  if (typeof value === "object") throw new Error(`Objects must be serialised before storing ${column}`);
  return String(value);
}

export function protectValue(value, column = "value") {
  if (!storable(value) || !encryptionEnabled()) return value;
  if (isEncrypted(value)) return assertOwnCiphertext(value);
  return encryptField(state.keys.get(state.current), state.current, plainString(value, column));
}

export function protectLookup(value, column = "value") {
  if (!storable(value) || !encryptionEnabled()) return value;
  if (isEncrypted(value)) return assertOwnCiphertext(value);
  return encryptLookup(state.keys.get(state.lookup), state.lookup, plainString(value, column));
}

function assertOwnCiphertext(value) {
  const { keyId } = parseEncrypted(value);
  if (!state.keys.has(keyId)) throw new Error("Refusing to store a value encrypted under a foreign key");
  return value;
}

function resolveKey(keyId) {
  const key = state.keys.get(keyId);
  if (!key) throw new EncryptionUnavailableError(`Data key ${keyId} is not available to this process`);
  return key;
}

export function keyBytesFor(keyId) {
  ensureConfigured();
  if (state.mode !== "encrypted")
    throw new EncryptionUnavailableError("This process has no data keys");
  return resolveKey(keyId);
}

export function revealValue(value) {
  if (!isEncrypted(value)) return value;
  ensureConfigured();
  if (state.mode !== "encrypted")
    throw new EncryptionUnavailableError("Encrypted data found, but this process has no data keys");
  return decryptValue(value, resolveKey);
}

export function keyringStatus() {
  return { mode: state.mode, scope: state.scope, current: state.current, keys: [...state.keys.keys()] };
}

// Test helper only.
export function resetKeyringForTests() {
  if (process.env.NODE_ENV !== "test") throw new Error("Test helper");
  Object.assign(state, { mode: "unset", scope: null, keys: new Map(), current: null, lookup: null });
}
