// Operator tool for the encrypted files outside the database. Prints to standard output.
//
//   npm run secure:read -- outbox                    account mail waiting for manual delivery
//   npm run secure:read -- engine-log <run id>       engine error output of one run
//   npm run secure:read -- decision-log <run id>     agent decision log of one run
//
// Needs the master key the same way the platform does (passphrase prompt for unlock).
import path from "node:path";
import fs from "node:fs";
import { openStoreReadOnly } from "../platform/store.js";
import { masterKeyForCli } from "./cliKeys.js";
import { KeyService } from "./keyService.js";
import { configureKeyring, configurePlaintext } from "./keyring.js";
import { readSecureLines, readSecureText } from "./secureFiles.js";

const [command, runId] = process.argv.slice(2);
const usage = "Usage: npm run secure:read -- outbox | engine-log <run id> | decision-log <run id>";
if (!["outbox", "engine-log", "decision-log"].includes(command) || (command !== "outbox" && !/^[a-f0-9-]{36}$/.test(runId || ""))) {
  console.error(usage);
  process.exit(1);
}
const dataDir = path.resolve(process.env.CIME_DATA_DIR || "data");
// Read-only: safe while the platform is running.
const store = await openStoreReadOnly({ dataDir });
try {
  const unlocked = await masterKeyForCli(store);
  const keys = unlocked.masterKey
    ? await KeyService.open(store, unlocked.masterKey, { provider: unlocked.provider, salt: unlocked.salt, allowInitialize: false })
    : null;
  const scope = command === "decision-log" ? `run:${runId}` : "platform";
  if (keys) configureKeyring(await keys.keysFor(scope, { create: false }));
  else configurePlaintext("CIME_KEY_PROVIDER=none");
  if (command === "outbox") {
    for (const line of readSecureLines(path.join(dataDir, "mail", "outbox.jsonl"))) console.log(line);
  } else if (command === "engine-log") {
    for (const line of readSecureLines(path.join(dataDir, "runs", runId, "logs", "engine-errors.log"))) console.log(line);
  } else {
    const file = path.join(dataDir, "runs", runId, "logs", "current_decision_log.json");
    if (!fs.existsSync(file)) throw new Error("This run has no decision log");
    console.log(readSecureText(file));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await store.close();
}
