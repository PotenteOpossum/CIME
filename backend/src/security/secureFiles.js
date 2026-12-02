// Encrypted files for everything CIME writes about participants outside the database
// (decision logs, engine error logs, mail outbox, import snapshots).
//
// Whole files:  "CIMEENC1" | keyId length (2 bytes) | keyId | IV (12) | tag (16) | ciphertext
// Line logs:    one encrypted value (enc:v1:…) per line, so appending needs no rewrite.
//
// Files are written atomically (temporary file + rename) with 0600 permissions, using the
// data key of this process's scope. In unencrypted development they are written as is.
import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { encryptionEnabled, keyBytesFor, keyringStatus, protectValue, revealValue } from "./keyring.js";
import { DecryptionError, isEncrypted } from "./envelope.js";

const MAGIC = Buffer.from("CIMEENC1");

function atomicWrite(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const descriptor = fs.openSync(temporary, "wx", 0o600);
  try {
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(temporary, file);
}

export function isEncryptedFile(bytes) {
  return bytes.length >= MAGIC.length && bytes.subarray(0, MAGIC.length).equals(MAGIC);
}

export function encryptBytes(data) {
  const keyId = keyringStatus().current;
  const key = keyBytesFor(keyId);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const id = Buffer.from(keyId, "utf8");
  cipher.setAAD(Buffer.concat([MAGIC, id]));
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(id.length);
  return Buffer.concat([MAGIC, length, id, iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptBytes(bytes) {
  if (!isEncryptedFile(bytes)) throw new DecryptionError("Not an encrypted CIME file");
  const idLength = bytes.readUInt16BE(MAGIC.length);
  let offset = MAGIC.length + 2;
  const id = bytes.subarray(offset, offset + idLength);
  offset += idLength;
  const iv = bytes.subarray(offset, offset + 12);
  const tag = bytes.subarray(offset + 12, offset + 28);
  const key = keyBytesFor(id.toString("utf8"));
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.concat([MAGIC, id]));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(bytes.subarray(offset + 28)), decipher.final()]);
  } catch {
    throw new DecryptionError("Encrypted file failed authentication (wrong key or tampered data)");
  }
}

export function writeSecureFile(file, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  atomicWrite(file, encryptionEnabled() ? encryptBytes(bytes) : bytes);
}

export function readSecureFile(file) {
  const bytes = fs.readFileSync(file);
  if (isEncryptedFile(bytes)) return decryptBytes(bytes);
  if (encryptionEnabled()) throw new DecryptionError(`${file} is not encrypted`);
  return bytes;
}

export function readSecureText(file) {
  return readSecureFile(file).toString("utf8");
}

export function appendSecureLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = String(line).replace(/\r?\n/g, " ");
  fs.appendFileSync(file, `${encryptionEnabled() ? protectValue(text) : text}\n`, { mode: 0o600 });
}

export function readSecureLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      if (isEncrypted(line)) return revealValue(line);
      if (encryptionEnabled()) throw new DecryptionError(`${file} contains a plain-text line`);
      return line;
    });
}
