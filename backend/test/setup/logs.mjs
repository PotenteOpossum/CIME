import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Independent workers must never share decision logs or touch a development run.
if (!process.env.CIME_LOG_DIR) {
  const logs = fs.mkdtempSync(path.join(os.tmpdir(), "cime-test-logs-"));
  process.env.CIME_LOG_DIR = logs;
  process.once("exit", () => fs.rmSync(logs, { recursive: true, force: true }));
}
