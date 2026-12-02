import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// Participant data may reach the disk only through the database wrapper or
// src/security/secureFiles.js. The writes below handle researcher configuration
// (agent settings, prompt templates, model lists) or the supervisor lock file.
// A new direct write must be reviewed and either use secureFiles or be added here.
const ALLOWED = {
  "platform/store.js": 1, // supervisor lock file (process id)
  "platform/routes.js": 2, // repeated run: copy of agent-config/prompts, initial-models.json
  "platform/importLegacy.js": 1, // legacy agent-config/prompts copy
  "platform/workerManager.js": 2, // default agent-config/prompts for a new run
  "services/agent2Service.js": 1, // researcher-authored prompt template
  "services/agentConfigService.js": 3, // agent settings
  "security/backup.js": 3, // age-encrypted archive, manifest and hard-link fallback inside the 0700 staging dir
  "security/backupCli.js": 1, // offline backup private key, written only where the operator says
};
const WRITE = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|cp|cpSync|writeSync)\s*\(/g;

function sources(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return sources(full);
    return entry.name.endsWith(".js") || entry.name.endsWith(".mjs") ? [full] : [];
  });
}

test("files are written only through secureFiles or reviewed configuration sites", () => {
  const root = path.resolve("src");
  const found = {};
  for (const file of sources(root)) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    if (relative === "security/secureFiles.js") continue;
    const code = fs.readFileSync(file, "utf8").replace(/\/\/.*$/gm, "");
    const count = [...code.matchAll(WRITE)].length;
    if (count) found[relative] = count;
  }
  assert.deepEqual(found, ALLOWED);
});
