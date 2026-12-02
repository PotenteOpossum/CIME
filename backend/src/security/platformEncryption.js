// Supervisor start-up: obtain the master key, open the key service, configure this
// process for the platform scope and encrypt any account data stored in plain text.
import { configureKeyring, configurePlaintext, protectLookup, protectValue } from "./keyring.js";
import { KeyService } from "./keyService.js";
import { obtainMasterKey } from "./keyProvider.js";
import { isEncrypted } from "./envelope.js";

export async function setUpPlatformEncryption(store, unlocked = null) {
  const { provider, masterKey, salt } = unlocked || (await obtainMasterKey(store));
  if (!masterKey) {
    configurePlaintext("CIME_KEY_PROVIDER=none");
    return null;
  }
  const keys = await KeyService.open(store, masterKey, { provider, salt });
  configureKeyring(await keys.keysFor("platform"));
  await encryptExistingPlatformData(store);
  return keys;
}

async function encryptExistingPlatformData(store) {
  const [record] = await store.query("SELECT platform_migrated FROM encryption_master WHERE id = 1");
  if (record && Number(record.platform_migrated) === 1) return;
  await store.rawTransaction(async (query) => {
    for (const account of await query("SELECT id, email, name FROM accounts")) {
      const email = isEncrypted(account.email) ? account.email : protectLookup(account.email, "email");
      const name = isEncrypted(account.name) || !String(account.name).trim() ? account.name : protectValue(account.name, "name");
      if (email !== account.email || name !== account.name)
        await query("UPDATE accounts SET email = ?, name = ? WHERE id = ?", [email, name, account.id]);
    }
    for (const account of await query("SELECT email, name FROM accounts"))
      if (!isEncrypted(account.email) || (String(account.name).trim() && !isEncrypted(account.name)))
        throw new Error("Account encryption left plain text behind");
    await query("UPDATE encryption_master SET platform_migrated = 1 WHERE id = 1");
  });
  await store.compact(["accounts"]);
}
