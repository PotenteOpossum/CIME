// Where the platform supervisor gets its master key from (CIME_KEY_PROVIDER):
//
//   unlock  (production default) an operator types a passphrase after each start; the
//           key is derived with scrypt and held only in memory. See scripts/unlock.mjs.
//   vault   HashiCorp Vault / OpenBao KV v2 on another machine. Needs VAULT_ADDR,
//           CIME_VAULT_SECRET_PATH (e.g. secret/data/cime) and CIME_VAULT_TOKEN_FILE.
//   file    a 32-byte key in a file readable only by the CIME user (CIME_MASTER_KEY_FILE).
//           For development and tests; in production only with CIME_ALLOW_KEY_FILE=true,
//           because the key then sits on the same disk as the data.
//   none    no encryption. Development only; refused in production.
import fs from "node:fs";
import { deriveMasterKey } from "./envelope.js";
import { passphraseSalt } from "./keyService.js";

const production = () => process.env.NODE_ENV === "production";

export function keyProviderName() {
  const configured = process.env.CIME_KEY_PROVIDER;
  if (configured) {
    if (!["unlock", "vault", "file", "none"].includes(configured))
      throw new Error(`Unknown CIME_KEY_PROVIDER: ${configured}`);
    if (configured === "none" && (production() || process.env.CIME_ENCRYPTION === "required"))
      throw new Error("CIME_KEY_PROVIDER=none is not allowed when encryption is required");
    return configured;
  }
  if (production()) return "unlock";
  if (process.env.CIME_MASTER_KEY_FILE) return "file";
  if (process.env.CIME_ENCRYPTION === "required")
    throw new Error("Encryption is required: set CIME_KEY_PROVIDER (unlock, vault or file)");
  return "none";
}

function decodeKey(text, source) {
  const value = String(text).trim();
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error(`${source} must contain a 32-byte key (64 hex or 44 base64 characters)`);
  return key;
}

export function readKeyFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error(`${file} is not a file`);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    throw new Error(`${file} must be readable only by its owner (chmod 600)`);
  return decodeKey(fs.readFileSync(file, "utf8"), file);
}

async function vaultKey() {
  const address = process.env.VAULT_ADDR;
  const secretPath = process.env.CIME_VAULT_SECRET_PATH;
  const tokenFile = process.env.CIME_VAULT_TOKEN_FILE;
  if (!address || !secretPath || !tokenFile)
    throw new Error("The vault provider needs VAULT_ADDR, CIME_VAULT_SECRET_PATH and CIME_VAULT_TOKEN_FILE");
  if (production() && !/^https:\/\//.test(address)) throw new Error("VAULT_ADDR must use HTTPS in production");
  if (process.platform !== "win32" && (fs.statSync(tokenFile).mode & 0o077) !== 0)
    throw new Error(`${tokenFile} must be readable only by its owner (chmod 600)`);
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  const response = await fetch(`${address.replace(/\/$/, "")}/v1/${secretPath.replace(/^\//, "")}`, {
    headers: { "X-Vault-Token": token },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`The key vault answered ${response.status}`);
  const body = await response.json();
  const value = body?.data?.data?.master_key ?? body?.data?.master_key;
  if (!value) throw new Error("The key vault secret has no master_key field");
  return decodeKey(value, "The vault secret");
}

// Returns { provider, masterKey, salt } for providers that need no operator input.
export async function obtainMasterKey(store) {
  const provider = keyProviderName();
  if (provider === "none") return { provider, masterKey: null };
  if (provider === "file") {
    if (production() && process.env.CIME_ALLOW_KEY_FILE !== "true")
      throw new Error("A key file on the server disk is not allowed in production unless CIME_ALLOW_KEY_FILE=true");
    if (!process.env.CIME_MASTER_KEY_FILE) throw new Error("Set CIME_MASTER_KEY_FILE");
    return { provider, masterKey: readKeyFile(process.env.CIME_MASTER_KEY_FILE) };
  }
  if (provider === "vault") return { provider, masterKey: await vaultKey() };
  throw new Error("The unlock provider needs an operator: start the platform with its entry point and run npm run unlock");
}

export async function masterKeyFromPassphrase(store, passphrase) {
  const { salt, initialized } = await passphraseSalt(store);
  return { provider: "unlock", masterKey: deriveMasterKey(passphrase, salt), salt, initialized };
}
