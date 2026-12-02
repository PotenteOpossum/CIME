// Cryptographic primitives for CIME data at rest.
//
// Field values:   enc:v1:<keyId>:<iv>.<ciphertext>.<tag>   (AES-256-GCM, random IV)
// Lookup values:  enc:d1:<keyId>:<iv>.<ciphertext>.<tag>   (AES-256-GCM, IV = HMAC of the
//                 plaintext, so equal plaintexts give equal ciphertexts and can be used
//                 in UNIQUE constraints and `col = ?` lookups; leaks equality only)
// Wrapped keys:   wk:v1:<iv>.<ciphertext>.<tag>            (a data key encrypted by the master key)
//
// The key ID is bound into every ciphertext as additional authenticated data, so a value
// cannot be decrypted under, or moved to, another key scope (another run) without failing.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

export const FIELD_PREFIX = "enc:v1:";
export const LOOKUP_PREFIX = "enc:d1:";
export const WRAP_PREFIX = "wk:v1:";
const ALGORITHM = "aes-256-gcm";
const KEY_ID = /^[a-z]+(?::[a-f0-9-]{36})?:v[0-9]+$/;

const b64 = (buffer) => buffer.toString("base64url");
const unb64 = (text) => Buffer.from(text, "base64url");

export class DecryptionError extends Error {
  constructor(message) {
    super(message);
    this.name = "DecryptionError";
  }
}

export const isEncrypted = (value) =>
  typeof value === "string" &&
  (value.startsWith(FIELD_PREFIX) || value.startsWith(LOOKUP_PREFIX));

export function assertKey(key, label = "key") {
  if (!Buffer.isBuffer(key) || key.length !== 32)
    throw new Error(`The ${label} must be 32 bytes`);
}

export function deriveSubkey(key, purpose) {
  assertKey(key);
  return Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `cime:${purpose}`, 32));
}

function seal(key, iv, plaintext, aad) {
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return `${b64(iv)}.${b64(ciphertext)}.${b64(cipher.getAuthTag())}`;
}

function open(key, body, aad) {
  const parts = body.split(".");
  if (parts.length !== 3) throw new DecryptionError("Malformed encrypted value");
  const [iv, ciphertext, tag] = parts.map(unb64);
  if (iv.length !== 12 || tag.length !== 16)
    throw new DecryptionError("Malformed encrypted value");
  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new DecryptionError("Encrypted value failed authentication (wrong key or tampered data)");
  }
}

export function encryptField(key, keyId, plaintext) {
  assertKey(key, "data key");
  if (!KEY_ID.test(keyId)) throw new Error(`Invalid key ID: ${keyId}`);
  return `${FIELD_PREFIX}${keyId}:${seal(key, randomBytes(12), Buffer.from(String(plaintext), "utf8"), keyId)}`;
}

export function encryptLookup(key, keyId, plaintext) {
  assertKey(key, "data key");
  if (!KEY_ID.test(keyId)) throw new Error(`Invalid key ID: ${keyId}`);
  const data = Buffer.from(String(plaintext), "utf8");
  const iv = createHmac("sha256", deriveSubkey(key, "lookup-iv"))
    .update(keyId)
    .update("\0")
    .update(data)
    .digest()
    .subarray(0, 12);
  return `${LOOKUP_PREFIX}${keyId}:${seal(deriveSubkey(key, "lookup-cipher"), iv, data, keyId)}`;
}

export function parseEncrypted(value) {
  const prefix = value.startsWith(FIELD_PREFIX) ? FIELD_PREFIX : value.startsWith(LOOKUP_PREFIX) ? LOOKUP_PREFIX : null;
  if (!prefix) throw new DecryptionError("Value is not encrypted");
  const rest = value.slice(prefix.length);
  const split = rest.lastIndexOf(":");
  if (split <= 0) throw new DecryptionError("Malformed encrypted value");
  const keyId = rest.slice(0, split);
  if (!KEY_ID.test(keyId)) throw new DecryptionError("Malformed key ID in encrypted value");
  return { lookup: prefix === LOOKUP_PREFIX, keyId, body: rest.slice(split + 1) };
}

// `resolveKey(keyId)` returns the 32-byte key or throws when the key is unknown.
export function decryptValue(value, resolveKey) {
  const { lookup, keyId, body } = parseEncrypted(value);
  const key = resolveKey(keyId);
  assertKey(key, "data key");
  return open(lookup ? deriveSubkey(key, "lookup-cipher") : key, body, keyId).toString("utf8");
}

export function wrapKey(kek, dataKey, label) {
  assertKey(kek, "master key");
  assertKey(dataKey, "data key");
  return `${WRAP_PREFIX}${seal(kek, randomBytes(12), dataKey, `wrap:${label}`)}`;
}

export function unwrapKey(kek, wrapped, label) {
  assertKey(kek, "master key");
  if (typeof wrapped !== "string" || !wrapped.startsWith(WRAP_PREFIX))
    throw new DecryptionError("Malformed wrapped key");
  const key = open(kek, wrapped.slice(WRAP_PREFIX.length), `wrap:${label}`);
  assertKey(key, "data key");
  return key;
}

// Passphrase-derived master key. N = 2^17 needs ~128 MB and ~0.3 s per attempt.
export const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export function deriveMasterKey(passphrase, salt, params = SCRYPT) {
  if (typeof passphrase !== "string" || passphrase.length < 16)
    throw new Error("The passphrase must contain at least 16 characters");
  return scryptSync(passphrase.normalize("NFKC"), salt, 32, params);
}

export const randomKey = () => randomBytes(32);
export const equalBytes = (a, b) => a.length === b.length && timingSafeEqual(a, b);
