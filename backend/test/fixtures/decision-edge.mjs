import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const scenario = process.env.CIME_EDGE_CASE;
// Each case gets an isolated database, timer registry and model client.
const directory = await fs.mkdtemp(path.join(os.tmpdir(), "cime-edge-probe-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "",
  JWT_SECRET: "temporary-edge-audit-secret-at-least-32-characters",
  OPENAI_API_KEY: [
    "llm_startup_failure",
    "llm_mid_failure",
    "full_stale_reply",
  ].includes(scenario)
    ? "test-key-never-used-on-network"
    : "",
  CIME_API_KEY: "",
  CIME_DB_PATH: path.join(directory, "chat.db"),
  CIME_CONFIG_DIR: path.join(directory, "config"),
  CIME_LOG_DIR: path.join(directory, "logs"),
});
await fs.cp(
  new URL("../../agent-config", import.meta.url),
  process.env.CIME_CONFIG_DIR,
  { recursive: true },
);

const { db, initDb, ensurePersonalRoomsForAllUsers } =
  await import("../../src/config/db.js");
initDb();
const flow = await import("../../src/services/agent3Service.js");
const { getDecisionSettings, updateDecisionSettings } =
  await import("../../src/services/agentConfigService.js");
const { defaultFinalAnswers } =
  await import("../../../shared/discussionSchema.mjs");
const now = () => new Date().toISOString();
const past = "2000-01-01T00:00:00.000Z";
let server;
function users(count = 2) {
  for (let i = 1; i <= count; i++)
    db.prepare(
      "INSERT INTO users(username,password_hash,is_admin) VALUES (?,'test',0)",
    ).run(`User ${i}`);
  return db.prepare("SELECT id,username FROM users ORDER BY id").all();
}
function question(topic = "topic", general = false, options = ["A", "B"]) {
  return db
    .prepare(
      "INSERT INTO gathering_questions(topic,question_text,question_order,predefined_answers_json,is_general_question,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      topic,
      general ? "Main question?" : "Topic question?",
      general ? 2 : 1,
      JSON.stringify(options),
      general ? 1 : 0,
      now(),
    ).lastInsertRowid;
}
function room(
  people,
  { type = "group", general = false, options = ["A", "B"], round = 1 } = {},
) {
  const memory = [
    {
      key: general ? "general-question" : "topic",
      question: general ? "Main question?" : "Topic question?",
      options,
      status: "open",
      is_general_question: general,
    },
  ];
  const id = Number(
    db
      .prepare(
        "INSERT INTO rooms(name,room_type,is_active,decision_round,topic_memory_json,convergence_finalized,opened_at) VALUES (?,?,1,?,?,1,?)",
      )
      .run("Fixture room", type, round, JSON.stringify(memory), now())
      .lastInsertRowid,
  );
  for (const user of people)
    db.prepare("INSERT INTO room_members(user_id,room_id) VALUES (?,?)").run(
      user.id,
      id,
    );
  db.prepare(
    "UPDATE system_state SET global_question='Main question?',decision_context='Fixture',current_phase='discussing',discussion_round=? WHERE id=1",
  ).run(round);
  return id;
}
function poll(roomId, type = "ranking", options = ["A", "B"], general = false) {
  const id = Number(
    db
      .prepare(
        "INSERT INTO polls(room_id,question,poll_type,chain_stage,suggestion,mandatory,created_at,expires_at) VALUES (?,?,?,?,?,1,?,?)",
      )
      .run(
        roomId,
        general ? "Main question?" : "Topic question?",
        type,
        type === "ranking" ? "ranking" : "none",
        general ? "general-question" : "topic",
        now(),
        new Date(Date.now() + 60000).toISOString(),
      ).lastInsertRowid,
  );
  for (const text of options)
    db.prepare(
      "INSERT INTO poll_options(poll_id,option_text) VALUES (?,?)",
    ).run(id, text);
  return {
    id,
    options: db
      .prepare(
        "SELECT id,option_text FROM poll_options WHERE poll_id=? ORDER BY id",
      )
      .all(id),
  };
}
const summary = (roomId, pollId) => ({
  poll: db
    .prepare(
      "SELECT poll_type,is_closed,has_consensus,closed_reason FROM polls WHERE id=?",
    )
    .get(pollId),
  memory: JSON.parse(
    db.prepare("SELECT topic_memory_json FROM rooms WHERE id=?").get(roomId)
      .topic_memory_json,
  ),
  phase: db.prepare("SELECT current_phase FROM system_state WHERE id=1").get()
    .current_phase,
  messages: db
    .prepare("SELECT text FROM messages WHERE room_id=? ORDER BY id")
    .all(roomId)
    .map((row) => row.text),
});
await import("../../src/services/simulationService.js");
async function run() {
  try {
    if (scenario === "llm_mid_failure") {
      const [person] = users(1);
      const q = question();
      question("general-question", true);
      ensurePersonalRoomsForAllUsers();
      db.prepare(
        "UPDATE system_state SET current_phase='gathering', global_question='Main question?' WHERE id=1",
      ).run();
      const roomId = db
        .prepare("SELECT id FROM rooms WHERE room_type='personal'")
        .get().id;
      db.prepare(
        "UPDATE rooms SET is_active=1, current_gathering_question_id=? WHERE id=?",
      ).run(q, roomId);
      db.prepare(
        "INSERT INTO messages(room_id,sender_id,text,timestamp) VALUES (?,?,?,?)",
      ).run(roomId, person.id, "Can you clarify this?", now());
      const client = (await import("../../src/services/llm.js")).default;
      client.chat.completions.create = async () => {
        throw new Error("test outage");
      };
      await flow.checkPersonalRoom(roomId, person.id);
      await flow.checkPersonalRoom(roomId, person.id);
      return {
        answered: db
          .prepare("SELECT COUNT(*) AS n FROM gathering_answers")
          .get().n,
        polls: db.prepare("SELECT question FROM polls WHERE is_closed=0").all(),
        messages: db.prepare("SELECT text FROM messages").all(),
      };
    }
    if (scenario === "simple_outage") {
      const simple =
        await import("../../src/services/simplifiedCimeService.js");
      users();
      const { roomId } = simple.startSimplifiedCime({
        discussionType: "simplified",
        globalQuestion: "Main?",
        decisionContext: "Fixture",
        deliberationQuestions: ["First", "Second", "Third", "Fourth"].map(
          (topic) => ({
            topic,
            question_text: topic + "?",
            durationMinutes: 1,
            predefined_answers: ["A", "B"],
          }),
        ),
      });
      const deadline = Date.parse(simple.getSimplifiedSession().deadline_at);
      simple.advanceSimplifiedCime(deadline + 90000);
      assert.equal(simple.getSimplifiedSession().topic_index, 2);
      assert.equal(
        Date.parse(simple.getSimplifiedSession().deadline_at),
        deadline + 120000,
      );
      simple.advanceSimplifiedCime(deadline + 86400000);
      const messages = db
        .prepare("SELECT text FROM messages WHERE room_id=?")
        .all(roomId);
      assert.ok(
        !messages.some((row) => /Topic [24] of|now open for/.test(row.text)),
      );
      return {
        phase: simple.getSimplifiedSession().stage,
        report: db
          .prepare("SELECT recap_report FROM rooms WHERE id=?")
          .get(roomId).recap_report,
      };
    }
    const quorumCase = scenario.includes("_quorum_");
    const turnout = scenario.endsWith("_met")
      ? 5
      : scenario.endsWith("_zero")
        ? 0
        : 4;
    if (
      (quorumCase && scenario.startsWith("simple_")) ||
      ["simple_tie", "simple_unanimous", "simple_low"].includes(scenario)
    ) {
      const simple =
        await import("../../src/services/simplifiedCimeService.js");
      const people = users(quorumCase ? 7 : 2);
      const { roomId } = simple.startSimplifiedCime({
        discussionType: "simplified",
        finalQuorumPercent: quorumCase ? 60 : null,
        globalQuestion: "Main?",
        decisionContext: "Example",
        generalQuestionAnswers: ["A", "B"],
        deliberationQuestions: [
          {
            topic: "Topic",
            question_text: "Topic?",
            predefined_answers: ["First", "Second"],
            durationMinutes: 1,
          },
        ],
      });
      simple.advanceSimplifiedCime(
        Date.parse(simple.getSimplifiedSession().deadline_at),
      );
      const session = simple.getSimplifiedSession();
      const options = db
        .prepare("SELECT id FROM poll_options WHERE poll_id=? ORDER BY id")
        .all(session.final_poll_id);
      for (const [index, user] of people.entries()) {
        if (quorumCase && index >= turnout) continue;
        if (index && scenario === "simple_low") continue;
        db.prepare(
          "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
        ).run(
          session.final_poll_id,
          user.id,
          options[scenario === "simple_tie" ? index : 0].id,
          now(),
        );
      }
      simple.advanceSimplifiedCime(Date.parse(session.deadline_at));
      return {
        phase: simple.getSimplifiedSession().stage,
        report: db
          .prepare("SELECT recap_report FROM rooms WHERE id=?")
          .get(roomId).recap_report,
      };
    }
    if (
      quorumCase ||
      [
        "ranking_tie",
        "ranking_lower_tie",
        "ranking_zero",
        "all_swipe_yes",
        "all_swipe_no",
        "final_default_unanimous",
        "final_custom_tie",
        "final_zero",
        "final_low_turnout",
        "ranking_keep_current",
        "ranking_reopen_roads",
        "all_swipe_no_chain",
        "all_swipe_no_winner",
        "all_swipe_no_split",
        "all_swipe_no_single",
        "all_swipe_no_partial",
      ].includes(scenario)
    ) {
      const people = users(
        quorumCase ? 7 : scenario === "final_low_turnout" ? 4 : 2,
      );
      const general = scenario.startsWith("final_");
      const options =
        scenario === "ranking_lower_tie" ? ["A", "B", "C"] :
        scenario === "final_default_unanimous"
          ? defaultFinalAnswers()
          : scenario === "ranking_keep_current"
            ? ["Keep current access", "Change access"]
            : scenario === "ranking_reopen_roads"
              ? ["Reopen the road", "Keep it closed"]
              : ["A", "B"];
      question(general ? "general-question" : "topic", general, options);
      const r = room(people, {
        type: general ? "convergence" : "group",
        general,
        options,
        round: general ? 2 : 1,
      });
      const type = scenario.startsWith("all_swipe")
        ? "swipe"
        : general
          ? "plurality"
          : "ranking";
      const p = poll(r, type, options, general);
      if (quorumCase) {
        db.prepare(
          "UPDATE system_state SET final_quorum_percent=60 WHERE id=1",
        ).run();
        for (const user of people.slice(0, turnout))
          db.prepare(
            "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
          ).run(p.id, user.id, p.options[0].id, now());
        await flow.resolvePoll(p.id, r);
        assert.equal(summary(r, p.id).poll.is_closed, 0);
        db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(past, p.id);
      }
      if (["ranking_tie", "ranking_lower_tie"].includes(scenario))
        for (const [i, user] of people.entries())
          for (const [rank, opt] of (i === 0
            ? p.options
            : scenario === "ranking_lower_tie"
              ? [p.options[0], p.options[2], p.options[1]]
              : [...p.options].reverse()
          ).entries())
            db.prepare(
              "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,?,?)",
            ).run(p.id, user.id, opt.id, rank + 1, now());
      if (["ranking_keep_current", "ranking_reopen_roads"].includes(scenario))
        for (const user of people)
          for (const [rank, opt] of p.options.entries())
            db.prepare(
              "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,?,?)",
            ).run(p.id, user.id, opt.id, rank + 1, now());
      if (["ranking_zero", "final_zero"].includes(scenario))
        db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(past, p.id);
      if (scenario.endsWith("_partial"))
        db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(past, p.id);
      if (scenario.startsWith("all_swipe"))
        for (const user of scenario.endsWith("_partial") ? people.slice(0, 1) : people)
          for (const opt of p.options)
            db.prepare(
              "INSERT INTO swipe_votes(poll_id,user_id,option_id,swipe_direction,created_at) VALUES (?,?,?,?,?)",
            ).run(
              p.id,
              user.id,
              opt.id,
              scenario === "all_swipe_yes" ? "right" : "left",
              now(),
            );
      if (scenario === "final_default_unanimous")
        for (const user of people)
          db.prepare(
            "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
          ).run(p.id, user.id, p.options.at(-1).id, now());
      if (scenario === "final_custom_tie")
        for (const [i, user] of people.entries())
          db.prepare(
            "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
          ).run(p.id, user.id, p.options[i].id, now());
      if (scenario === "final_low_turnout") {
        db.prepare(
          "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
        ).run(p.id, people[0].id, p.options[0].id, now());
        db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(past, p.id);
      }
      await flow.resolvePoll(p.id, r);
      if (scenario.startsWith("all_swipe_no_")) {
        db.prepare("UPDATE rooms SET room_timer_expired_at=? WHERE id=?").run(
          past,
          r,
        );
        const live = db
          .prepare("SELECT id FROM polls WHERE room_id=? AND is_closed=0")
          .get(r);
        if (scenario.endsWith("_winner") || scenario.endsWith("_split") || scenario.endsWith("_single")) {
          updateDecisionSettings({ minimum_live_voting_duration_minutes: 0,
            consensus_stability_duration_seconds: 0, poll_approval_threshold: 3 });
          for (const [i, user] of people.entries()) {
            if (i && scenario.endsWith("_single")) continue;
            const label = i && scenario.endsWith("_split") ? "Plan D" : "Plan C";
            const choice = flow.ensureLiveOption(live.id, label);
            db.prepare("INSERT INTO poll_votes(poll_id,user_id,option_id,created_at) VALUES (?,?,?,?)")
              .run(live.id, user.id, choice, now());
          }
        }
        db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(
          past,
          live.id,
        );
        await flow.resolvePoll(live.id, r);
        const ranking = db
          .prepare("SELECT id FROM polls WHERE room_id=? AND is_closed=0")
          .get(r);
        if (ranking) {
          const options = db.prepare("SELECT option_text FROM poll_options WHERE poll_id=?")
            .all(ranking.id).map(item => item.option_text).sort();
          if (scenario.endsWith("_split")) assert.deepEqual(options, ["Plan C", "Plan D"]);
          if (scenario.endsWith("_partial")) assert.deepEqual(options, ["A", "B"]);
          db.prepare("UPDATE polls SET expires_at=? WHERE id=?").run(
            past,
            ranking.id,
          );
          await flow.resolvePoll(ranking.id, r);
        }
      }
      if (general) await flow.reconcileClosedDiscussionRooms();
      await new Promise((resolve) => setImmediate(resolve));
      return {
        scenario,
        ...summary(r, p.id),
        rankingCount: db.prepare("SELECT COUNT(*) AS n FROM polls WHERE room_id=? AND poll_type='ranking'").get(r).n,
        report: db.prepare("SELECT recap_report FROM rooms WHERE id=?").get(r)
          .recap_report,
      };
    } else if (scenario === "showdown") {
      const people = users();
      const r = room(people);
      question();
      const p = poll(r, "swipe");
      await flow.forceShowdown();
      return summary(r, p.id);
    } else if (scenario === "everyone_excluded") {
      const people = users();
      question("topic");
      question("general-question", true);
      ensurePersonalRoomsForAllUsers();
      updateDecisionSettings({
        clustering_strategy: "topic_preference",
        kick_out_no_voters: 2,
      });
      db.prepare(
        "UPDATE system_state SET global_question='Main question?',decision_context='Fixture',current_phase='gathering' WHERE id=1",
      ).run();
      for (const user of people) {
        const r = db
          .prepare("SELECT id FROM rooms WHERE name=?")
          .get(`${user.username}-personal`).id;
        const p = poll(r, "plurality", ["No", "Yes, very open"], true);
        db.prepare("UPDATE polls SET question=? WHERE id=?").run(
          'How open are you to debate and changing your mind on the following topic?\n\n"Main question?"',
          p.id,
        );
        db.prepare(
          "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
        ).run(p.id, user.id, p.options[0].id, now());
        await flow.resolvePoll(p.id, r);
      }
      await flow.maybeAdvanceToGroupPhase();
      return {
        scenario,
        remainingUsers: db.prepare("SELECT COUNT(*) AS n FROM users").get().n,
        phase: db
          .prepare("SELECT current_phase FROM system_state WHERE id=1")
          .get().current_phase,
        activeGroups: db
          .prepare(
            "SELECT COUNT(*) AS n FROM rooms WHERE room_type='group' AND is_active=1",
          )
          .get().n,
      };
    } else if (
      [
        "warning_group",
        "warning_convergence",
        "simple_multiple",
        "ranking_bad_replacement",
        "ranking_duplicate",
        "ranking_valid",
        "plurality_multiple",
        "ranking_partial",
        "ranking_wrong_poll",
      ].includes(scenario)
    ) {
      const people = users(3);
      const r = room(people, {
        type: scenario === "simple_multiple" ? "plenary"
          : scenario === "warning_group" ? "group" : "convergence",
        general: true,
        round: 2,
      });
      question("general-question", true);
      const p = poll(
        r,
        scenario.endsWith("_multiple") ? "plurality" : "ranking",
        ["A", "B"],
        true,
      );
      const { default: express } = await import("express");
      const { default: jwt } = await import("jsonwebtoken");
      const app = express();
      app.use(express.json());
      app.use("/rooms", (await import("../../src/routes/rooms.js")).default);
      app.use((error, _req, res, _next) =>
        res.status(error.status || 500).json({ error: error.message }),
      );
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      if (scenario.startsWith("warning_")) {
        const headers = {
          Authorization: "Bearer " + jwt.sign({ id: people[0].id }, process.env.JWT_SECRET),
          "Content-Type": "application/json",
        };
        const base = `http://127.0.0.1:${server.address().port}/rooms`;
        const status = async () => {
          const response = await fetch(`${base}/${r}/status`, { headers });
          assert.equal(response.status, 200);
          return response.json();
        };
        db.prepare("UPDATE polls SET mandatory=0 WHERE id=?").run(p.id);
        assert.equal((await status()).warning, false);
        updateDecisionSettings({ user_inactivity_timeout_minutes: 3 });
        const message = db.prepare("INSERT INTO messages(room_id,sender_id,text,timestamp) VALUES (?,?,?,?)");
        message.run(r, people[0].id, "Reading", new Date(Date.now() - 190000).toISOString());
        assert.equal((await status()).warning, true);
        db.prepare("UPDATE messages SET timestamp=? WHERE room_id=?").run(past, r);
        const late = await status();
        assert.equal(late.warning, true);
        assert.equal((await status()).warning_since, late.warning_since);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM room_members WHERE room_id=?").get(r).n, 3);
        assert.deepEqual(summary(r, p.id).messages, ["Reading"]);
        db.prepare("UPDATE polls SET mandatory=1 WHERE id=?").run(p.id);
        assert.equal((await status()).warning, false);
        const vote = await fetch(`${base}/polls/${p.id}/vote`, {
          method: "POST", headers,
          body: JSON.stringify({ rankedOptions: p.options.map(opt => opt.id) }),
        });
        assert.equal(vote.status, 200);
        db.prepare("UPDATE polls SET mandatory=0 WHERE id=?").run(p.id);
        return { warning: (await status()).warning };
      }
      let body = scenario.endsWith("_multiple")
        ? { optionIds: p.options.map((opt) => opt.id) }
        : { rankedOptions: [p.options[0].id] };
      if (scenario === "ranking_bad_replacement") {
        for (const [rank, option] of p.options.entries())
          db.prepare(
            "INSERT INTO poll_votes(poll_id,option_id,user_id,created_at,rank) VALUES(?,?,?,?,?)",
          ).run(p.id, option.id, people[0].id, now(), rank + 1);
        body = { optionId: p.options[1].id };
      }
      if (scenario === "ranking_wrong_poll") {
        const other = poll(r, "ranking", ["Foreign A", "Foreign B"]);
        body = { rankedOptions: [p.options[0].id, other.options[0].id] };
      }
      if (scenario === "ranking_duplicate")
        body = { rankedOptions: [p.options[0].id, p.options[0].id] };
      if (scenario === "ranking_valid")
        body = { rankedOptions: p.options.map((o) => o.id) };
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/rooms/polls/${p.id}/vote`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization:
              "Bearer " +
              jwt.sign({ id: people[0].id }, process.env.JWT_SECRET),
          },
          body: JSON.stringify(body),
        },
      );
      return {
        scenario,
        httpStatus: response.status,
        body: await response.json(),
        stored: db
          .prepare(
            "SELECT option_id,rank FROM poll_votes WHERE poll_id=? AND user_id=?",
          )
          .all(p.id, people[0].id),
      };
    } else if (scenario === "llm_startup_failure") {
      users(1);
      const admin = Number(
        db
          .prepare(
            "INSERT INTO users(username,password_hash,is_admin) VALUES ('Owner','test',1)",
          )
          .run().lastInsertRowid,
      );
      const client = (await import("../../src/services/llm.js")).default;
      client.chat.completions.create = async () => {
        throw new Error("simulated provider unavailable");
      };
      const { default: express } = await import("express");
      const { default: jwt } = await import("jsonwebtoken");
      const app = express();
      app.use(express.json());
      app.set("io", {
        emit() {},
        to() {
          return this;
        },
      });
      app.use("/admin", (await import("../../src/routes/admin.js")).default);
      server = app.listen(0, "127.0.0.1");
      await new Promise((resolve) => server.once("listening", resolve));
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/admin/decision-process/start`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization:
              "Bearer " + jwt.sign({ id: admin }, process.env.JWT_SECRET),
          },
          body: JSON.stringify({
            globalQuestion: "Main question?",
            decisionContext: "Fixture",
            deliberationQuestions: [
              {
                topic: "Trees",
                question_text: "Trees?",
                predefined_answers: ["A", "B"],
              },
            ],
          }),
        },
      );
      return {
        scenario,
        httpStatus: response.status,
        body: await response.json(),
        phase: db
          .prepare("SELECT current_phase FROM system_state WHERE id=1")
          .get().current_phase,
        personalRooms: db
          .prepare(
            "SELECT is_active,personal_poll_mode,collection_complete FROM rooms WHERE room_type='personal'",
          )
          .all(),
      };
    } else if (scenario === "departed_votes") {
      const people = users(3);
      question("topic");
      const r = room(people);
      const p = poll(r, "continuous");
      updateDecisionSettings({
        minimum_live_voting_duration_minutes: 0,
        consensus_stability_duration_seconds: 0,
        minimum_votes_for_approval: 100,
        poll_approval_threshold: 3,
      });
      for (const user of people.slice(0, 2)) {
        db.prepare(
          "INSERT INTO poll_votes(poll_id,user_id,option_id,rank,created_at) VALUES (?,?,?,1,?)",
        ).run(p.id, user.id, p.options[0].id, now());
        db.prepare(
          "DELETE FROM room_members WHERE room_id=? AND user_id=?",
        ).run(r, user.id);
      }
      await flow.resolvePoll(p.id, r);
      return {
        scenario,
        currentMembers: 1,
        currentMembersWhoVoted: 0,
        oldVotes: 2,
        ...summary(r, p.id),
      };
    } else if (scenario === "full_stale_reply") {
      const people = users();
      question("topic");
      const r = room(people);
      const { default: client } = await import("../../src/services/llm.js");
      const { generateAgent1Reply } =
        await import("../../src/services/agent1Service.js");
      let resolveLate;
      client.chat.completions.create = () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        });
      const pending = generateAgent1Reply({
        roomId: r,
        triggerText: "Respond about the current topic.",
      });
      await new Promise((resolve) => setImmediate(resolve));
      const memory = JSON.parse(
        db.prepare("SELECT topic_memory_json FROM rooms WHERE id=?").get(r)
          .topic_memory_json,
      );
      memory[0].status = "resolved";
      memory.push({
        key: "new-topic",
        question: "New question?",
        options: ["C", "D"],
        status: "open",
      });
      db.prepare("UPDATE rooms SET topic_memory_json=? WHERE id=?").run(
        JSON.stringify(memory),
        r,
      );
      resolveLate({
        choices: [
          { message: { content: "This answer still concerns the old topic." } },
        ],
      });
      const result = await pending;
      return {
        scenario,
        currentTopic: flow.getUnresolvedRoomMemoryTopics(r)[0].key,
        staleReplyPosted: !!result,
        text: result?.text,
      };
    } else if (scenario === "final_report_restart") {
      const people = users();
      const r = room(people, { type: "convergence", general: true, round: 2 });
      db.prepare(
        "UPDATE system_state SET current_phase='completed' WHERE id=1",
      ).run();
      db.prepare(
        "UPDATE rooms SET is_active=0,collection_complete=1,recap_report=NULL WHERE id=?",
      ).run(r);
      const p = poll(r, "plurality", ["Yes", "No"], true);
      db.prepare("UPDATE polls SET is_closed=1 WHERE id=?").run(p.id);
      db.prepare(
        "INSERT INTO poll_votes(poll_id,option_id,user_id,created_at,rank) VALUES(?,?,?,?,1)",
      ).run(p.id, p.options[0].id, people[0].id, now());
      db.prepare("UPDATE rooms SET topic_memory_json=? WHERE id=?").run(
        JSON.stringify([
          {
            key: "general-question",
            is_general_question: true,
            status: "resolved",
            decision: "Yes: 100% (1). 1 of 2 participants voted.",
            poll_id: p.id,
            poll_type: "plurality",
          },
        ]),
        r,
      );
      await flow.recoverFinalReports();
      const report = () =>
        db.prepare("SELECT recap_report FROM rooms WHERE id=?").get(r)
          .recap_report;
      assert.match(report(), /1 of 2 participants voted/);
      db.prepare("UPDATE rooms SET recap_report=? WHERE id=?").run(
        "Already generated",
        r,
      );
      await flow.recoverFinalReports();
      return { report: report() };
    }
  } finally {
    await new Promise((resolve) => setImmediate(resolve));
    flow.cancelDecisionWork();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const result = await run();
console.log("RESULT " + JSON.stringify(result));
