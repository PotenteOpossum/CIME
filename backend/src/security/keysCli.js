// Key administration. Run it while the platform is STOPPED (the data directory lock
// refuses a second process). Every command first asks for / loads the current master key.
//
//   npm run keys -- status
//       Provider, creation and rotation dates, key versions per scope.
//   npm run keys -- rewrap --to unlock|file|vault [--key-file /path/new.key]
//       New master key (new passphrase typed twice, a new 0600 key file, or the key now
//       stored in the vault). All data keys are re-wrapped in one transaction; no
//       participant data is touched. Use it when a passphrase or key may have leaked,
//       when a custodian leaves, or to switch provider.
//   npm run keys -- rotate platform|<run id> [--reencrypt]
//       New data key version for new writes. With --reencrypt every value under an older
//       version is re-encrypted with the new one and the database is compacted.
//       (Lookup values for exact matching, e.g. e-mail addresses, keep the first version.)
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { openStore } from "../platform/store.js";
import { masterKeyForCli, promptHidden } from "./cliKeys.js";
import { KeyService, readMasterRecord } from "./keyService.js";
import { configureKeyring, protectValue, revealValue, keyringStatus } from "./keyring.js";
import { deriveMasterKey, parseEncrypted } from "./envelope.js";
import { obtainMasterKey, readKeyFile } from "./keyProvider.js";
import { ENGINE_REGISTRY } from "./sqlPolicy.js";
import { reencryptEngineData } from "./migrateEncryption.js";
import { MIN_PASSPHRASE_LENGTH } from "./unlock.js";
import { PostgresDatabase } from "../storage/postgres.js";
import { randomBytes } from "node:crypto";

const [command, target, ...rest] = process.argv.slice(2);
const flag = (name) => rest.includes(`--${name}`) || target === `--${name}`;
const option = (name) => {
  const all = [target, ...rest];
  const index = all.indexOf(`--${name}`);
  return index >= 0 ? all[index + 1] : undefined;
};
const dataDir = path.resolve(process.env.CIME_DATA_DIR || "data");

async function newMasterKey(provider) {
  if (provider === "unlock") {
    const passphrase = await promptHidden("New master passphrase: ");
    if (passphrase.length < MIN_PASSPHRASE_LENGTH) throw new Error(`Use at least ${MIN_PASSPHRASE_LENGTH} characters`);
    if ((await promptHidden("Repeat the new passphrase: ")) !== passphrase) throw new Error("The passphrases do not match");
    const salt = randomBytes(32);
    return { masterKey: deriveMasterKey(passphrase, salt), salt };
  }
  if (provider === "file") {
    const file = option("key-file");
    if (!file) throw new Error("Pass --key-file with the new 0600 key file");
    return { masterKey: readKeyFile(file), salt: null };
  }
  if (provider === "vault") {
    const previous = process.env.CIME_KEY_PROVIDER;
    process.env.CIME_KEY_PROVIDER = "vault";
    try {
      return { masterKey: (await obtainMasterKey(null)).masterKey, salt: null };
    } finally {
      process.env.CIME_KEY_PROVIDER = previous;
    }
  }
  throw new Error("--to must be unlock, file or vault");
}

async function reencryptPlatform(store) {
  const { current } = keyringStatus();
  let values = 0;
  await store.rawTransaction(async (query) => {
    for (const account of await query("SELECT id, name FROM accounts")) {
      if (typeof account.name !== "string" || !account.name.startsWith("enc:v1:")) continue;
      if (parseEncrypted(account.name).keyId === current) continue;
      await query("UPDATE accounts SET name = ? WHERE id = ?", [protectValue(revealValue(account.name), "name"), account.id]);
      values++;
    }
  });
  if (values) await store.compact(["accounts"]);
  return values;
}

function openRunDatabase(runId) {
  if (process.env.DATABASE_URL)
    return new PostgresDatabase({ url: process.env.DATABASE_URL, schema: `cime_run_${runId.replaceAll("-", "")}` });
  const file = path.join(dataDir, "runs", runId, "chat.db");
  if (!fs.existsSync(file)) throw new Error(`No database for run ${runId}`);
  const database = new Database(file);
  database.pragma("secure_delete = ON");
  return database;
}

const USAGE = "Usage: npm run keys -- status | rewrap --to unlock|file|vault [--key-file f] | rotate platform|<run id> [--reencrypt]";
if (!["status", "rewrap", "rotate"].includes(command) || (command === "rotate" && !target)) {
  console.error(USAGE);
  process.exit(1);
}
let store;
try {
  store = await openStore({ dataDir });
} catch (error) {
  console.error(`${error.message}. Stop the platform first: key administration needs exclusive access.`);
  process.exit(1);
}
try {
  const unlocked = await masterKeyForCli(store);
  if (!unlocked.masterKey) throw new Error("Encryption is off (CIME_KEY_PROVIDER=none)");
  const keys = await KeyService.open(store, unlocked.masterKey, { provider: unlocked.provider, salt: unlocked.salt, allowInitialize: false });

  if (command === "status") {
    const record = await readMasterRecord(store);
    console.log(`Master key: ${record.provider} provider, created ${record.created_at}${record.rotated_at ? `, re-wrapped ${record.rotated_at}` : ""}`);
    const rows = await store.query("SELECT scope, MAX(version) AS versions, MAX(created_at) AS latest FROM encryption_keys GROUP BY scope ORDER BY scope");
    for (const row of rows) console.log(`  ${row.scope}: ${row.versions} version(s), newest ${row.latest}`);
  } else if (command === "rewrap") {
    const provider = option("to");
    const { masterKey, salt } = await newMasterKey(provider);
    await keys.rewrap(masterKey, { provider, salt });
    // Prove the new key opens the installation before reporting success.
    await KeyService.open(store, masterKey, { allowInitialize: false });
    console.log(`All data keys re-wrapped under the new ${provider} master key.`);
    if (provider !== unlocked.provider) console.log(`Set CIME_KEY_PROVIDER=${provider} before the next start.`);
  } else if (command === "rotate" && target) {
    const scope = target === "platform" ? "platform" : `run:${target}`;
    if (scope !== "platform" && !/^[a-f0-9-]{36}$/.test(target)) throw new Error("Pass platform or a run id");
    const set = await keys.rotateDataKey(scope);
    console.log(`${scope}: new data key ${set.current}`);
    if (flag("reencrypt")) {
      configureKeyring(set);
      if (scope === "platform") console.log(`Re-encrypted ${await reencryptPlatform(store)} account values.`);
      else {
        const database = openRunDatabase(target);
        try {
          const summary = reencryptEngineData(database, ENGINE_REGISTRY);
          console.log(`Re-encrypted ${summary.values} values in ${summary.tables} tables.`);
        } finally {
          database.close();
        }
      }
      console.log("Encrypted run files (logs, snapshots) keep their key version until rewritten.");
    }
  } else {
    console.error(USAGE);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store.close();
}
