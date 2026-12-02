import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
process.env.DATABASE_URL = "";
process.env.JWT_SECRET = "test-secret-which-is-longer-than-32-characters";
process.env.OPENAI_API_KEY = "";
process.env.CIME_API_KEY = "";
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-openness-"));
process.env.CIME_DB_PATH = path.join(directory, "chat.db");
process.env.CIME_CONFIG_DIR = path.join(directory, "agent-config");
await fs.cp(new URL("../agent-config", import.meta.url), process.env.CIME_CONFIG_DIR, { recursive: true });
const { db, initDb, ensurePersonalRoomsForAllUsers } = await import("../src/config/db.js");
initDb();
const { updateDecisionSettings, getDecisionSettings } = await import("../src/services/agentConfigService.js");
const flow = await import("../src/services/agent3Service.js");

const now = new Date().toISOString();
const main = "Should the City renovate the square?";

function participantAnswersNo(username) {
  const userId = Number(
    db.prepare("INSERT INTO users(username,password_hash,is_admin) VALUES (?, 'test', 0)").run(username).lastInsertRowid,
  );
  ensurePersonalRoomsForAllUsers();
  const roomId = db.prepare("SELECT id FROM rooms WHERE name = ?").get(`${username}-personal`).id;
  const pollId = Number(
    db
      .prepare("INSERT INTO polls(room_id,question,mandatory,created_at,expires_at) VALUES (?, ?, 1, ?, ?)")
      .run(roomId, `How open are you to debate and changing your mind on the following topic?\n\n"${main}"`, now, new Date(Date.now() + 60000).toISOString())
      .lastInsertRowid,
  );
  const options = ["No", "Maybe", "Yes, very open"].map((text) =>
    Number(db.prepare("INSERT INTO poll_options(poll_id,option_text) VALUES (?, ?)").run(pollId, text).lastInsertRowid),
  );
  db.prepare("INSERT INTO poll_votes(poll_id,option_id,user_id,created_at) VALUES (?, ?, ?, ?)").run(pollId, options[0], userId, now);
  return { userId, roomId, pollId };
}

test("participants who are not open to debate stay in unless exclusion is switched on", async (t) => {
  t.after(async () => {
    flow.cancelDecisionWork();
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  db.prepare(
    "INSERT INTO gathering_questions(topic, question_text, question_order, predefined_answers_json, is_general_question, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("general-question", main, 1, '["Yes","No"]', 1, now);

  assert.equal(getDecisionSettings().kick_out_no_voters, 1, "keeping everyone is the default");
  const kept = participantAnswersNo("Anna");
  await flow.resolvePoll(kept.pollId, kept.roomId);
  assert.ok(db.prepare("SELECT 1 FROM users WHERE id = ?").get(kept.userId), "Anna is still a participant");
  assert.equal(
    db.prepare("SELECT text FROM messages WHERE room_id = ?").all(kept.roomId)
      .filter((message) => message.text.toLowerCase().includes("not open to debate")).length,
    0,
  );

  updateDecisionSettings({ kick_out_no_voters: 2 });
  const removed = participantAnswersNo("Ben");
  await flow.resolvePoll(removed.pollId, removed.roomId);
  assert.equal(db.prepare("SELECT 1 FROM users WHERE id = ?").get(removed.userId), undefined, "Ben is removed when exclusion is on");
});
