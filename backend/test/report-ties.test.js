import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
process.env.DATABASE_URL = "";
process.env.JWT_SECRET = "test-secret-which-is-longer-than-32-characters";
process.env.OPENAI_API_KEY = "";
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-report-"));
process.env.CIME_DB_PATH = path.join(directory, "chat.db");
process.env.CIME_CONFIG_DIR = path.join(directory, "agent-config");
await fs.cp(new URL("../agent-config", import.meta.url), process.env.CIME_CONFIG_DIR, { recursive: true });
const { initDb, db } = await import("../src/config/db.js");
initDb();
const { withTiedOptions } = await import("../src/services/agent3Service.js");

test("report option lists include options tied with the last one shown", async (t) => {
  t.after(async () => {
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const names = (rows) => rows.map((r) => r.option_text);
  const threeWay = [
    { option_text: "Maybe", votes: 2 },
    { option_text: "Yes, I am open", votes: 2 },
    { option_text: "Yes, very open", votes: 2 },
    { option_text: "No", votes: 0 },
  ];
  assert.deepEqual(names(withTiedOptions(threeWay, 2)), ["Maybe", "Yes, I am open", "Yes, very open"]);
  const clear = [
    { option_text: "A", votes: 4 },
    { option_text: "B", votes: 1 },
    { option_text: "C", votes: 0 },
  ];
  assert.deepEqual(names(withTiedOptions(clear, 2)), ["A", "B"]);
  // Options without votes are never added just because they tie at zero.
  assert.deepEqual(names(withTiedOptions([{ option_text: "A", votes: 3 }, { option_text: "B", votes: 0 }, { option_text: "C", votes: 0 }], 2)), ["A", "B"]);
});
