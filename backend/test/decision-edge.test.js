import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateBallots } from "../../shared/discussionSchema.mjs";

function scenario(name, check) {
  test(name, () => {
    const output = execFileSync(
      process.execPath,
      [
        ...process.execArgv,
        fileURLToPath(new URL("./fixtures/decision-edge.mjs", import.meta.url)),
      ],
      {
        env: { ...process.env, CIME_EDGE_CASE: name },
        encoding: "utf8",
        timeout: 15000,
      },
    );
    const data = JSON.parse(
      output
        .split("\n")
        .find((line) => line.startsWith("RESULT "))
        .slice(7),
    );
    check(data);
  });
}

for (const name of [
  "simple_multiple",
  "plurality_multiple",
  "ranking_partial",
  "ranking_duplicate",
  "ranking_wrong_poll",
])
  scenario(name, (result) => {
    assert.equal(result.httpStatus, 400);
    assert.deepEqual(result.stored, []);
  });
scenario("ranking_valid", (result) => {
  assert.equal(result.httpStatus, 200);
  assert.deepEqual(result.stored.map((v) => v.rank).sort(), [1, 2]);
});
for (const [name, winner] of [
  ["ranking_lower_tie", "A"],
  ["ranking_keep_current", "Keep current access"],
  ["ranking_reopen_roads", "Reopen the road"],
])
  scenario(name, (result) => {
    assert.equal(result.memory[0].status, "resolved");
    assert.equal(result.memory[0].decision, winner);
  });
scenario("showdown", (result) => {
  assert.equal(result.poll.is_closed, 0);
  assert.doesNotMatch(result.messages.join(" "), /please rank/i);
});
scenario("full_stale_reply", (result) =>
  assert.equal(result.staleReplyPosted, false),
);
scenario("final_report_restart", (result) =>
  assert.equal(result.report, "Already generated"),
);
scenario("final_default_unanimous", (result) => {
  assert.equal(result.phase, "completed");
  assert.match(result.messages.join(" "), /Yes, very open: 100%/);
  assert.doesNotMatch(result.messages.join(" "), /tie\b/i);
});
for (const name of ["all_swipe_yes", "all_swipe_no"])
  scenario(name, (result) => {
    assert.equal(result.poll.has_consensus, 0);
    assert.notEqual(result.memory[0].status, "resolved");
  });
test("start rejects ambiguous Full topics and invalid ballot options in both modes", () => {
  const first = {
    topic: "Roads",
    question_text: "Roads?",
    predefined_answers: ["A", "B"],
  };
  for (const topic of ["  ROADS ", "general-question", "All topics", "Other"]) {
    assert.throws(
      () =>
        validateBallots({
          deliberationQuestions: [
            first,
            { ...first, topic, question_text: "Another?" },
          ],
        }),
      { status: 400 },
    );
  }
  for (const values of [["Only"], ["One", " one "], ["Other", "B"]]) {
    assert.throws(
      () =>
        validateBallots({
          deliberationQuestions: [{ ...first, predefined_answers: values }],
        }),
      { status: 400 },
    );
    for (const discussionType of ["full", "simplified"])
      assert.throws(
        () =>
          validateBallots({ discussionType, generalQuestionAnswers: values }),
        { status: 400 },
      );
  }
});
scenario("llm_startup_failure", (result) => {
  assert.equal(result.httpStatus, 200, JSON.stringify(result.body));
  assert.equal(result.phase, "gathering");
  assert.equal(result.body.fallback, true);
  assert.equal(result.personalRooms[0].personal_poll_mode, 1);
  assert.equal(result.personalRooms[0].is_active, 1);
});
for (const [name, text] of [
  ["final_custom_tie", /Tie between A and B/],
  ["final_zero", /No votes recorded/],
  ["final_low_turnout", /1 of 4 participants voted/],
])
  scenario(name, (result) => {
    assert.equal(result.phase, "completed");
    assert.match(result.memory[0].decision, text);
    if (name !== "final_low_turnout")
      assert.equal(result.poll.has_consensus, 0);
  });
for (const [name, text] of [
  ["simple_tie", /Tie between/],
  ["simple_unanimous", /received the most votes \(2\)/],
  ["simple_low", /1 of 2 participants voted/],
])
  scenario(name, (result) => {
    assert.match(result.report, text);
    assert.equal(result.phase, "completed");
  });

scenario("everyone_excluded", (result) => {
  assert.equal(result.phase, "interrupted");
  assert.equal(result.remainingUsers, 0);
  assert.equal(result.activeGroups, 0);
});
scenario("simple_outage", (result) => {
  assert.equal(result.phase, "completed");
  assert.match(result.report, /No votes were cast/);
  assert.equal(result.report.match(/skipped during outage/g).length, 2);
});

scenario("llm_mid_failure", (result) => {
  assert.equal(result.answered, 0);
  assert.deepEqual(result.polls, [{ question: "Topic question?" }]);
  assert.ok(
    result.messages.some((row) =>
      row.text.includes("AI interviewer is unavailable"),
    ),
  );
});
test("final quorum validation accepts only whole percentages and the disabled state", () => {
  for (const value of [null, undefined, 1, 50, 100])
    validateBallots({ finalQuorumPercent: value });
  for (const value of [0, 101, -1, 50.5, "50", ""])
    assert.throws(() => validateBallots({ finalQuorumPercent: value }), {
      status: 400,
    });
});

scenario("ranking_bad_replacement", (result) => {
  assert.equal(result.httpStatus, 400);
  assert.deepEqual(result.stored.map((v) => v.rank).sort(), [1, 2]);
});

for (const mode of ["simple", "final"])
  for (const outcome of ["met", "missed", "zero"]) {
    scenario(mode + "_quorum_" + outcome, (result) => {
      assert.equal(result.phase, "completed");
      assert.match(result.report, /60%, 5 of 7 required/);
      if (outcome === "met") assert.match(result.report, /Quorum met/);
      else {
        assert.match(result.report, /Quorum not met.*No decision was made/);
        assert.doesNotMatch(
          result.report,
          /received the most votes|proposal passed/i,
        );
        if (mode === "final") {
          assert.equal(result.poll.has_consensus, 0);
          assert.equal(result.memory[0].quorum_met, false);
          assert.match(result.messages.join(" "), /No decision was made/);
        }
      }
    });
  }

for (const name of ["warning_group", "warning_convergence"]) {
  scenario(name, result => assert.equal(result.warning, false));
}

for (const [name, reason] of [
  ["ranking_tie", "ranking_tie"],
  ["ranking_zero", "ranking_no_votes"],
  ["all_swipe_no_chain", "all_rejected"],
]) {
  scenario(name, result => {
    const topic = result.memory[0];
    assert.equal(topic.status, "unresolved");
    assert.equal(topic.decision, null);
    assert.equal(topic.unresolved_reason, reason);
    assert.equal(result.poll.has_consensus, 0);
    assert.equal(result.rankingCount, reason === "all_rejected" ? 0 : 1);
    assert.match(result.messages.join(" "), /revisit this topic during collective review/i);
  });
}

scenario("all_swipe_no_winner", result => {
  assert.equal(result.memory[0].status, "resolved");
  assert.equal(result.memory[0].decision, "Plan C");
  assert.equal(result.rankingCount, 0);
});
scenario("all_swipe_no_single", result => {
  assert.equal(result.memory[0].unresolved_reason, "insufficient_alternatives");
  assert.equal(result.rankingCount, 0);
});
for (const name of ["all_swipe_no_split", "all_swipe_no_partial"]) {
  scenario(name, result => {
    assert.equal(result.rankingCount, 1);
    assert.equal(result.memory[0].unresolved_reason, "ranking_no_votes");
  });
}
