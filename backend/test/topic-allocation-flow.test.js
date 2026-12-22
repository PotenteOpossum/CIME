import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
const directory = await fs.mkdtemp(
  path.join(os.tmpdir(), "cime-allocation-flow-"),
);
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "",
  JWT_SECRET: "temporary-allocation-test-secret-at-least-32",
  OPENAI_API_KEY: "",
  CIME_API_KEY: "",
  CIME_DB_PATH: path.join(directory, "chat.db"),
  CIME_CONFIG_DIR: path.join(directory, "config"),
  CIME_LOG_DIR: path.join(directory, "logs"),
});
await fs.cp(
  new URL("../agent-config", import.meta.url),
  process.env.CIME_CONFIG_DIR,
  { recursive: true },
);
const database = await import("../src/config/db.js");
const { db } = database;
database.initDb();
const allocation = await import("../src/services/topicAllocationService.js");
const agent2 = await import("../src/services/agent2Service.js");
const flow = await import("../src/services/agent3Service.js");
const config = await import("../src/services/agentConfigService.js");
const work = await import("../src/services/decisionWorkService.js");
const question = (topic, index, general = false) =>
  db
    .prepare(
      "INSERT INTO gathering_questions(topic,question_text,question_order,predefined_answers_json,is_general_question,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      topic,
      `Question about ${topic}?`,
      index,
      '["One","Two"]',
      general ? 1 : 0,
      new Date().toISOString(),
    );
test("Full flow pauses safely for admin choices, persists them, and excludes omissions from groups, review and export", async (t) => {
  t.after(async () => {
    flow.cancelDecisionWork();
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  });
  config.updateDecisionSettings({
    clustering_strategy: "topic_preference",
    clustering_min_users_per_room: 2,
    clustering_min_rooms: 2,
  });
  work.beginDecisionRun();
  db.prepare(
    "UPDATE system_state SET global_question='Improve the square?',decision_context='Fixture',current_phase='gathering' WHERE id=1",
  ).run();
  for (const [index, topic] of ["Trees", "Access", "Funding"].entries())
    question(topic, index);
  question("general-question", 4, true);
  for (let index = 0; index < 8; index++)
    db.prepare(
      "INSERT INTO users(username,password_hash,is_admin) VALUES (?,'test',0)",
    ).run(`Participant ${index + 1}`);
  database.ensurePersonalRoomsForAllUsers();
  db.prepare(
    "UPDATE rooms SET collection_complete=1 WHERE room_type='personal'",
  ).run();
  const users = db
    .prepare("SELECT id,username FROM users WHERE is_admin=0 ORDER BY id")
    .all();
  const seedRoom = db
    .prepare(
      "SELECT id FROM rooms WHERE room_type='personal' ORDER BY id LIMIT 1",
    )
    .get().id;
  const poll = db
    .prepare(
      "INSERT INTO polls(room_id,question,created_at,is_closed) VALUES (?,'Interests','now',1)",
    )
    .run(seedRoom).lastInsertRowid;
  for (const user of users)
    db.prepare(
      "INSERT INTO topic_preference_responses(user_id,room_id,poll_id,selected_topics_json,selected_all_topics,created_at) VALUES (?,?,?,?,0,?)",
    ).run(user.id, seedRoom, poll, '["Trees"]', "now");
  await flow.maybeAdvanceToGroupPhase();
  let review = allocation.getTopicAllocationReview();
  assert.equal(review.status, "awaiting_admin");
  if (process.env.CIME_ENCRYPTION === "required") {
    const { default: Database } = await import("better-sqlite3");
    const raw = new Database(process.env.CIME_DB_PATH, { readonly: true });
    const stored = raw
      .prepare("SELECT analysis_json FROM topic_allocation WHERE id=1")
      .get().analysis_json;
    assert.ok(
      stored.startsWith("enc:v1:"),
      "individual topic preferences and decisions remain encrypted at rest",
    );
    raw.close();
  }
  assert.match(
    db.prepare("SELECT collection_banner FROM rooms WHERE id=?").get(seedRoom)
      .collection_banner,
    /organiser is reviewing/,
  );
  assert.deepEqual(review.pendingTopics, ["Access", "Funding"]);
  let emitted;
  agent2.emitDecisionStatus({
    emit: (_event, payload) => {
      emitted = payload;
    },
  });
  assert.equal(emitted.awaiting_topic_allocation, true);
  assert.equal(
    emitted.topic_allocation,
    undefined,
    "individual interests must not be broadcast on participant sockets",
  );
  assert.equal(
    db.prepare("SELECT current_phase FROM system_state WHERE id=1").get()
      .current_phase,
    "gathering",
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM rooms WHERE room_type='group'").get()
      .n,
    0,
  );
  // Another sweep (or restart reading the same encrypted state) cannot silently assign them.
  await flow.maybeAdvanceToGroupPhase();
  database.initDb();
  assert.deepEqual(allocation.getTopicAllocationReview(), review);
  assert.throws(
    () =>
      allocation.saveTopicAllocationChoices({
        revision: "outdated",
        decisions: [],
      }),
    { status: 409 },
  );
  for (const decisions of [
    [],
    [{ topic: "Access", action: "assign" }],
    [
      { topic: "Access", action: "assign" },
      { topic: "Access", action: "omit" },
    ],
    [
      { topic: "Trees", action: "omit" },
      { topic: "Funding", action: "omit" },
    ],
    [
      { topic: "Access", action: "invent" },
      { topic: "Funding", action: "omit" },
    ],
  ])
    assert.throws(
      () =>
        allocation.saveTopicAllocationChoices({
          revision: review.revision,
          decisions,
        }),
      { status: 400 },
    );
  // A changed room setting invalidates an open review even before the next watchdog sweep.
  config.updateDecisionSettings({ clustering_min_rooms: 3 });
  assert.throws(
    () =>
      allocation.saveTopicAllocationChoices({
        revision: review.revision,
        decisions: [
          { topic: "Access", action: "assign" },
          { topic: "Funding", action: "omit" },
        ],
      }),
    { status: 409 },
  );
  config.updateDecisionSettings({ clustering_min_rooms: 2 });
  allocation.prepareTopicAllocation(users, config.getDecisionSettings(), [
    "Trees",
    "Access",
    "Funding",
  ]);
  review = allocation.getTopicAllocationReview();
  allocation.saveTopicAllocationChoices({
    revision: review.revision,
    decisions: [
      { topic: "Access", action: "assign" },
      { topic: "Funding", action: "omit" },
    ],
  });
  await flow.maybeAdvanceToGroupPhase();
  assert.equal(
    db.prepare("SELECT current_phase FROM system_state WHERE id=1").get()
      .current_phase,
    "discussing",
  );
  const groups = db
    .prepare(
      "SELECT id,topic_memory_json FROM rooms WHERE room_type='group' AND is_active=1 ORDER BY id",
    )
    .all();
  assert.equal(groups.length, 2);
  assert.deepEqual(
    groups.map(
      (group) =>
        db
          .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id=?")
          .get(group.id).n,
    ),
    [4, 4],
  );
  const memories = groups.map((group) => JSON.parse(group.topic_memory_json));
  assert.ok(
    memories.every(
      (memory) => !memory.some((topic) => topic.key === "Funding"),
    ),
  );
  assert.equal(
    memories.flat().filter((topic) => topic.key === "Access").length,
    1,
  );
  for (const group of groups)
    assert.equal(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM polls WHERE room_id=? AND poll_type='swipe' AND is_closed=0",
        )
        .get(group.id).n,
      1,
    );
  assert.equal(allocation.getTopicAllocationReview().status, "published");
  assert.deepEqual(allocation.getTopicAllocationReview().omittedTopics, [
    "Funding",
  ]);
  assert.ok(allocation.getTopicAllocationReview().decidedAt);
  config.updateDecisionSettings({ clustering_strategy: "random" });
  assert.deepEqual(
    allocation.omittedAllocationTopics(),
    ["Funding"],
    "published omissions remain fixed even if later settings change",
  );
  config.updateDecisionSettings({ clustering_strategy: "topic_preference" });
  assert.throws(
    () =>
      allocation.saveTopicAllocationChoices({
        revision: review.revision,
        decisions: [],
      }),
    { status: 409 },
  );
  const convergence = await agent2.createConvergenceDiscussionRoom({
    globalQuestion: "Improve the square?",
    decisions: [],
  });
  const memory = JSON.parse(
    db
      .prepare("SELECT topic_memory_json FROM rooms WHERE id=?")
      .get(convergence.roomId).topic_memory_json,
  );
  assert.ok(memory.some((topic) => topic.key === "general-question"));
  assert.ok(!memory.some((topic) => topic.key === "Funding"));
  db.prepare(
    "INSERT INTO rooms(name,room_type,is_active,decision_round,topic_memory_json) VALUES ('Legacy omitted topic','group',0,1,?)",
  ).run(
    JSON.stringify([
      {
        key: "Funding",
        question: "Funding?",
        options: ["One", "Two"],
        status: "open",
      },
    ]),
  );
  assert.ok(
    !flow
      .getConvergenceSummaryData(1)
      .topics.some((topic) => topic.key === "Funding"),
  );
  const { buildComputedRunExport } =
    await import("../src/services/runExportService.js");
  const exported = buildComputedRunExport();
  assert.deepEqual(exported.configuration.topicAllocation.omittedTopics, [
    "Funding",
  ]);
  assert.ok(
    exported.configuration.deliberationQuestions.some(
      (topic) => topic.topic === "Funding",
    ),
    "original configuration remains auditable",
  );
  work.beginDecisionRun();
  assert.equal(
    allocation.getTopicAllocationReview(),
    null,
    "a repeated/new run must not inherit previous omissions",
  );
  db.prepare(
    "UPDATE topic_preference_responses SET selected_topics_json = ?, selected_all_topics=1",
  ).run("[]");
  db.prepare(
    "UPDATE system_state SET current_phase='gathering' WHERE id=1",
  ).run();
  await flow.maybeAdvanceToGroupPhase();
  const allTopicGroups = db
    .prepare(
      "SELECT id,topic_memory_json FROM rooms WHERE room_type='group' AND is_active=1 ORDER BY id",
    )
    .all();
  assert.equal(allTopicGroups.length, 2);
  const assigned = allTopicGroups.flatMap((group) =>
    JSON.parse(group.topic_memory_json)
      .filter((topic) => !topic.is_general_question)
      .map((topic) => topic.key),
  );
  assert.deepEqual(
    assigned.sort(),
    ["Access", "Funding", "Trees"],
    "real rooms cannot expand empty scopes back into all topics",
  );
  assert.deepEqual(
    allTopicGroups.map(
      (group) =>
        db
          .prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id=?")
          .get(group.id).n,
    ),
    [4, 4],
  );
  assert.deepEqual(allocation.getTopicAllocationReview().pendingTopics, []);
  work.beginDecisionRun();
  db.prepare(
    "UPDATE topic_preference_responses SET selected_topics_json = ?, selected_all_topics=0 WHERE user_id<=?",
  ).run('["Trees"]', users[3].id);
  db.prepare(
    "UPDATE system_state SET current_phase='gathering' WHERE id=1",
  ).run();
  await flow.maybeAdvanceToGroupPhase();
  const mixed = db
    .prepare(
      "SELECT id,topic_memory_json FROM rooms WHERE room_type='group' AND is_active=1",
    )
    .all();
  for (const topic of ["Access", "Funding"]) {
    const room = mixed.find((room) =>
      JSON.parse(room.topic_memory_json).some((entry) => entry.key === topic),
    );
    const members = db
      .prepare("SELECT user_id FROM room_members WHERE room_id=?")
      .all(room.id)
      .map((row) => row.user_id);
    assert.ok(
      members.some((id) => id > users[3].id),
      "unsupported topics go to actual rooms with flexible participants",
    );
  }

  // Exercise the real admin route, including participant and anonymous denial.
  work.beginDecisionRun();
  db.prepare(
    "UPDATE topic_preference_responses SET selected_topics_json=?,selected_all_topics=0",
  ).run('["Trees"]');
  db.prepare(
    "UPDATE system_state SET current_phase='gathering' WHERE id=1",
  ).run();
  await flow.maybeAdvanceToGroupPhase();
  const ownerId = db
    .prepare(
      "INSERT INTO users(username,password_hash,is_admin) VALUES ('Owner','test',1)",
    )
    .run().lastInsertRowid;
  const { default: express } = await import("express");
  const { default: jwt } = await import("jsonwebtoken");
  const app = express();
  app.use(express.json());
  app.use("/api/admin", (await import("../src/routes/admin.js")).default);
  app.use("/api/decision", (await import("../src/routes/decision.js")).default);
  app.use((error, _req, res, _next) =>
    res.status(error.status || 500).json({ error: error.message }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = async (route, id, body) => {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api${route}`,
      {
        method: body ? "POST" : "GET",
        headers: {
          "Content-Type": "application/json",
          ...(id
            ? {
                Authorization:
                  "Bearer " + jwt.sign({ id }, process.env.JWT_SECRET),
              }
            : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
    );
    return { status: response.status, body: await response.json() };
  };
  review = allocation.getTopicAllocationReview();
  const choices = {
    revision: review.revision,
    decisions: [
      { topic: "Access", action: "omit" },
      { topic: "Funding", action: "assign" },
    ],
  };
  assert.equal(
    (await request("/admin/decision-process/topic-allocation", null, choices))
      .status,
    401,
  );
  assert.equal(
    (
      await request(
        "/admin/decision-process/topic-allocation",
        users[0].id,
        choices,
      )
    ).status,
    403,
  );
  assert.equal(
    (await request("/decision", users[0].id)).body.awaiting_topic_allocation,
    true,
  );
  assert.deepEqual(
    (await request("/admin/monitoring", ownerId)).body.topicAllocation
      .pendingTopics,
    ["Access", "Funding"],
  );
  const applied = await request(
    "/admin/decision-process/topic-allocation",
    Number(ownerId),
    choices,
  );
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.allocation.status, "published");
  assert.deepEqual(applied.body.allocation.omittedTopics, ["Access"]);
  assert.equal(
    (
      await request(
        "/admin/decision-process/topic-allocation",
        Number(ownerId),
        choices,
      )
    ).status,
    409,
  );
});
