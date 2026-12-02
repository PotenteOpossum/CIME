import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import express from "express";
import jwt from "jsonwebtoken";

// A stand-in for the model API: slow on purpose, and it records what it was sent.
const received = [];
const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    received.push({ url: req.url, body });
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url.includes("/embeddings")) {
        const { input, encoding_format: format } = JSON.parse(body);
        const list = Array.isArray(input) ? input : [input];
        // The SDK asks for base64 unless told otherwise, like the real API answers.
        const vector = format === "base64" ? Buffer.from(new Float32Array([1, 0, 0]).buffer).toString("base64") : [1, 0, 0];
        return res.end(JSON.stringify({ object: "list", data: list.map((_, index) => ({ object: "embedding", index, embedding: vector })), usage: { prompt_tokens: 1, total_tokens: 1 } }));
      }
      res.end(JSON.stringify({
        id: "x", object: "chat.completion", created: 0, model: "mock",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ justification: { level: 2 }, respect: { level: 2 }, constructiveness: { level: 2 }, listening: { level: 1 }, epistemic: { level: 1 }, confidence: 0.9, rationale: "ok" }) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    }, 400);
  });
});
await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));

process.env.DATABASE_URL = "";
process.env.JWT_SECRET = "quality-jobs-secret-longer-than-32-characters";
process.env.OPENAI_API_KEY = "test-key-for-local-mock";
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${mock.address().port}/v1`;
process.env.CIME_API_KEY = "";
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-quality-jobs-"));
process.env.CIME_DB_PATH = path.join(directory, "chat.db");
process.env.CIME_LOG_DIR = path.join(directory, "logs");
process.env.CIME_CONFIG_DIR = path.join(directory, "config");
await fs.cp(new URL("../agent-config", import.meta.url), process.env.CIME_CONFIG_DIR, { recursive: true });
const { db, initDb } = await import("../src/config/db.js");
initDb();
const { default: router } = await import("../src/routes/admin.js");
const app = express();
app.use("/admin", router);
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const root = `http://127.0.0.1:${server.address().port}`;

const SECRET_OPINION = "Canary: I would only accept the plan if night trams keep running";
const user = (name, admin = 0) =>
  Number(db.prepare("INSERT INTO users(username, password_hash, is_admin) VALUES (?, ?, ?)").run(name, "x", admin).lastInsertRowid);
const admin = user("admin", 1);
const people = [user("alice"), user("bob")];
const token = jwt.sign({ id: admin }, process.env.JWT_SECRET);
const room = Number(db.prepare("INSERT INTO rooms(name, room_type) VALUES ('group', 'group')").run().lastInsertRowid);
db.prepare("INSERT INTO gathering_questions(topic, question_text, question_order, created_at) VALUES ('transit', 'transit', 1, ?)").run("2026-10-01T10:00:00.000Z");
for (let i = 0; i < 4; i++)
  db.prepare("INSERT INTO messages(room_id, sender_id, text, timestamp) VALUES (?, ?, ?, ?)").run(
    room, people[i % 2], i === 0 ? SECRET_OPINION : `Message number ${i} about the transit plan`, `2026-10-01T10:0${i}:00.000Z`,
  );

async function stats(query = "") {
  const res = await fetch(`${root}/admin/decision-process/statistics${query}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test("AI quality metrics run as a background job instead of inside the request", async (t) => {
  t.after(async () => {
    server.close();
    mock.close();
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  const started = Date.now();
  const first = await stats("?compute=deliberative");
  assert.ok(Date.now() - started < 1500, "the request returns before the slow model calls finish");
  assert.equal(first.analysisRunning.deliberative, true);
  assert.equal(first.analysisStatus.deliberative, false);

  // A second compute while running does not start a second job.
  const again = await stats("?compute=deliberative");
  assert.equal(again.analysisRunning.deliberative, true);

  let latest = again;
  const deadline = Date.now() + 30000;
  while (latest.analysisRunning.deliberative) {
    assert.ok(Date.now() < deadline, "the job finishes");
    await new Promise((resolve) => setTimeout(resolve, 200));
    latest = await stats();
  }
  assert.equal(latest.analysisStatus.deliberative, true, `results are available after the job: ${latest.analysisError}`);
  assert.equal(latest.analysisError, null);
  assert.equal(typeof latest.summary.deliberativeQuality.score, "number");

  // The model received the decrypted message, never ciphertext.
  const prompts = received.map((call) => call.body).join("\n");
  assert.ok(prompts.includes("night trams keep running"), "the model sees the participant text");
  assert.equal(/enc:[vd]1:/.test(prompts), false, "no ciphertext is sent to the model");
  // The cached analyses themselves are stored encrypted when encryption is on.
  const { encryptionEnabled } = await import("../src/security/keyring.js");
  const raw = (await import("better-sqlite3")).default;
  const file = new raw(process.env.CIME_DB_PATH, { readonly: true });
  const cached = file.prepare("SELECT analysis_json FROM message_deliberative_quality_analyses").all();
  file.close();
  assert.ok(cached.length >= 4);
  if (encryptionEnabled()) assert.ok(cached.every((row) => row.analysis_json.startsWith("enc:v1:")));
  // Only one job ran for two compute requests: each message was analysed once.
  const rubricCalls = received.filter((call) => call.url.includes("/chat/completions")).length;
  assert.equal(rubricCalls, 4);
});
