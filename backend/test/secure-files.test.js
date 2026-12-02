import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const CANARY = "Canary-decision-detail-91bc";
const script = `
  const log = await import("./src/services/decisionLogService.js");
  log.initializeLog({ a: 1 }, "Question?", "context");
  log.appendAgentEvent("agent3", "summary", { quote: "${CANARY}" });
  process.stdout.write(JSON.stringify(log.readLog()));
`;

test("decision logs are encrypted on disk and plain legacy logs are re-encrypted", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-securefiles-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const logDir = path.join(directory, "logs");
  const file = path.join(logDir, "current_decision_log.json");
  const env = { ...process.env, CIME_LOG_DIR: logDir, NODE_ENV: "test", CIME_ENCRYPTION: "required", CIME_TEST_DATA_KEY: randomBytes(32).toString("base64") };

  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", script], { env });
  assert.equal(JSON.parse(stdout).agent_events[0].detail.quote, CANARY);
  const bytes = await fs.readFile(file);
  assert.equal(bytes.subarray(0, 8).toString(), "CIMEENC1");
  assert.equal(bytes.includes(Buffer.from(CANARY)), false);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  // A log written by an earlier version without encryption.
  await fs.writeFile(file, JSON.stringify({ setting_updates: [], agent_events: [{ detail: CANARY }] }));
  const reread = await run(process.execPath, ["--input-type=module", "-e", `
    const log = await import("./src/services/decisionLogService.js");
    process.stdout.write(JSON.stringify(log.readLog()));`], { env });
  assert.equal(JSON.parse(reread.stdout).agent_events[0].detail, CANARY);
  assert.equal((await fs.readFile(file)).includes(Buffer.from(CANARY)), false, "re-encrypted on first read");
});
