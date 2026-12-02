// Runs before every test file (node --import). Tests run with encryption at rest
// switched on and required, exactly like production, using throwaway keys:
//   - the platform supervisor reads a random master key from a 0600 key file;
//   - tests that use an engine database directly get a random data key.
// `npm run test:plaintext` runs the same suite without this file, as a baseline.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

if (!process.env.CIME_KEY_FD && process.env.CIME_ENGINE !== "true") {
  process.env.NODE_ENV ||= "test";
  process.env.CIME_ENCRYPTION = "required";
  process.env.CIME_KEY_PROVIDER = "file";
  if (!process.env.CIME_MASTER_KEY_FILE) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cime-test-keys-"));
    const file = path.join(directory, "master.key");
    fs.writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600 });
    process.env.CIME_MASTER_KEY_FILE = file;
    process.once("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
  }
  process.env.CIME_TEST_DATA_KEY ||= randomBytes(32).toString("base64");
}
