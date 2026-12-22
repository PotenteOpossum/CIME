import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { allSurveyQuestions } from "../../shared/surveyLogic.mjs";

process.env.DATABASE_URL = "";
process.env.JWT_SECRET = "survey-platform-test-secret-at-least-32-characters";
process.env.OPENAI_API_KEY = "";
process.env.CIME_API_KEY = "";
const { createPlatform } = await import("../src/platform/server.js");

test(
  "surveys follow isolated run lifecycle, protect answers, gate start/completion, and copy definitions on repeat",
  { timeout: 120000 },
  async (t) => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "cime-survey-platform-"),
    );
    const platform = await createPlatform({ dataDir: directory });
    await new Promise((resolve) =>
      platform.server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${platform.server.address().port}/api`;
    t.after(async () => {
      await platform.close();
      await fs.rm(directory, { recursive: true, force: true });
    });
    async function request(
      route,
      {
        body,
        token,
        method = body === undefined ? "GET" : "POST",
        status = 200,
      } = {},
    ) {
      const response = await fetch(`${base}${route}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    }
    const registration = await request("/accounts/register", {
      body: {
        email: "surveys@example.com",
        name: "Survey owner",
        password: "secure-test-password-only",
      },
      status: 201,
    });
    const verification = new URLSearchParams(
      new URL(registration.developmentActionUrl).hash.split("?")[1],
    ).get("token");
    await request("/accounts/verify", { body: { token: verification } });
    const owner = await request("/accounts/login", {
      body: {
        email: "surveys@example.com",
        password: "secure-test-password-only",
      },
    });
    const run = (
      await request("/platform/decisions", {
        body: { title: "Survey test" },
        token: owner.token,
        status: 201,
      })
    ).run;
    const config = {
      globalQuestion: "Improve the square?",
      finalQuorumPercent: 60,
      decisionContext: "Public space",
      deliberationQuestions: [
        {
          topic: "trees",
          question_text: "More trees?",
          predefined_answers: ["Yes", "No"],
        },
      ],
    };
    await request(`/platform/runs/${run.id}`, {
      body: { config },
      method: "PATCH",
      token: owner.token,
    });
    const engine = `/platform/runs/${run.id}/engine`;
    const surveys = Object.fromEntries(
      ["pre", "post"].map((stage) => [
        stage,
        {
          enabled: true,
          title: `${stage} survey`,
          description: "",
          questions: [
            {
              id: "choice",
              type: "single_choice",
              label: "Do you agree?",
              required: true,
              options: ["Yes", "No"],
            },
            {
              id: "why",
              type: "text",
              label: "Why not?",
              required: true,
              condition: {
                questionId: "choice",
                operator: "equals",
                value: "No",
              },
            },
          ],
        },
      ]),
    );
    await request(`${engine}/admin/surveys`, {
      method: "PUT",
      body: surveys,
      token: owner.token,
    });
    await request(`/platform/runs/${run.id}/admission`, {
      body: { open: true },
      token: owner.token,
    });
    const invite = new URL(run.invite_url).pathname.split("/").at(-1);
    const alice = await request(`/platform/invitations/${invite}/join`, {
      body: { username: "Alice" },
    });
    const bob = await request(`/platform/invitations/${invite}/join`, {
      body: { username: "Bob" },
    });
    assert.equal(
      (
        await request(`/platform/participants/${run.id}`, {
          token: alice.token,
        })
      ).surveys.pending.stage,
      "pre",
    );
    await request(`${engine}/admin/surveys`, {
      token: alice.token,
      status: 401,
    });
    await request(`${engine}/rooms`, { token: alice.token, status: 409 });
    await request(`${engine}/surveys/post/responses`, {
      body: { answers: { choice: "Yes" } },
      token: alice.token,
      status: 409,
    });
    const invalid = await request(`${engine}/surveys/pre/responses`, {
      body: { answers: { choice: "No" } },
      token: alice.token,
      status: 400,
    });
    assert.match(invalid.error, /Why not/);
    const blocked = await request(`/platform/runs/${run.id}/start`, {
      body: {},
      token: owner.token,
      status: 409,
    });
    assert.match(blocked.error, /2 participant/);
    assert.equal(
      (await request(`/platform/runs/${run.id}`, { token: owner.token })).run
        .admission_open,
      true,
    );
    await request(`${engine}/surveys/pre/responses`, {
      body: { answers: { choice: "No", why: "Prefer discussion" } },
      token: alice.token,
      status: 201,
    });
    await request(`${engine}/admin/surveys`, {
      method: "PUT",
      body: surveys,
      token: owner.token,
      status: 409,
    });
    await request(`${engine}/surveys/pre/responses`, {
      body: { answers: { choice: "Yes" } },
      token: alice.token,
      status: 409,
    });
    assert.equal(
      (await request(`${engine}/surveys`, { token: bob.token })).pending.stage,
      "pre",
    );
    await request(`${engine}/surveys/pre/responses`, {
      body: { answers: { choice: "Yes" } },
      token: bob.token,
      status: 201,
    });
    const join = (username) =>
      request("/platform/invitations/" + invite + "/join", {
        body: { username },
      });
    const absent = await join("Absent");
    const dropout = await join("Dropout");
    await request(engine + "/surveys/pre/responses", {
      body: { answers: { choice: "Yes" } },
      token: dropout.token,
      status: 201,
    });
    const details = () =>
      request("/platform/runs/" + run.id, { token: owner.token });
    const roster = (await details()).participants;
    const excludePath = (username) =>
      "/platform/runs/" +
      run.id +
      "/participants/" +
      roster.find((person) => person.username === username).id +
      "/exclude";
    assert.equal(
      roster.find((person) => person.username === "Absent").waiting_for,
      "Pre-survey",
    );
    await request(excludePath("Absent"), { body: {}, token: owner.token });
    await request(excludePath("Absent"), {
      body: {},
      token: owner.token,
      status: 409,
    });
    await request("/platform/participants/" + run.id, {
      token: absent.token,
      status: 401,
    });
    await request("/platform/invitations/" + invite + "/join", {
      body: { recoveryCode: absent.recoveryCode },
      status: 403,
    });
    await request(`/platform/runs/${run.id}/start`, {
      body: {},
      token: owner.token,
    });
    assert.equal(
      (await request(`${engine}/surveys`, { token: alice.token })).pending,
      null,
    );
    await request(excludePath("Dropout"), { body: {}, token: owner.token });
    await request("/platform/participants/" + run.id, {
      token: dropout.token,
      status: 401,
    });
    const after = (await details()).participants;
    assert.equal(after.filter((p) => !p.excluded_at).length, 2);
    assert.equal(
      after.find((p) => p.username === "Dropout").exclusion_stage,
      "gathering",
    );
    assert.equal(
      after.find((p) => p.username === "Absent").exclusion_stage,
      "idle",
    );
    const exported = await request(engine + "/admin/decision-process/export", {
      token: owner.token,
    });
    assert.equal(exported.records.exclusions.length, 2);
    assert.equal(exported.configuration.finalQuorumPercent, 60);
    const responses = await request(`${engine}/admin/surveys/export`, {
      token: owner.token,
    });
    assert.equal(responses.responses.length, 3);
    assert.ok(responses.responses.some((row) => row.username === "Dropout"));
    assert.equal(
      responses.responses.find((r) => r.username === "Alice").answers.why,
      "Prefer discussion",
    );
    assert.equal(JSON.stringify(responses).includes("password_hash"), false);

    // Drive completion through isolated test storage, without running model calls.
    const runDb = new Database(path.join(directory, "runs", run.id, "chat.db"));
    assert.equal(
      runDb.prepare("SELECT final_quorum_percent FROM system_state").get()
        .final_quorum_percent,
      60,
    );
    assert.equal(
      runDb
        .prepare(
          "SELECT COUNT(*) AS n FROM rooms WHERE room_type='personal' AND is_active=1",
        )
        .get().n,
      2,
    );
    await request(engine + "/admin/decision-process/agent-chat", {
      token: owner.token,
      body: { message: "Close personal chats" },
    });
    const groupUsers = runDb
      .prepare(
        "SELECT DISTINCT u.username FROM users u JOIN room_members rm ON rm.user_id=u.id JOIN rooms r ON r.id=rm.room_id WHERE u.is_admin=0 AND r.room_type='group' ORDER BY u.username",
      )
      .all();
    assert.deepEqual(
      groupUsers.map((u) => u.username),
      ["Alice", "Bob"],
    );
    await request(excludePath("Alice"), {
      body: {},
      token: owner.token,
      status: 409,
    });
    runDb
      .prepare(
        "UPDATE system_state SET current_phase = 'completed' WHERE id = 1",
      )
      .run();
    runDb.close();
    await request(`/platform/runs/${run.id}`, { token: owner.token });
    const completed = await request(`/platform/participants/${run.id}`, {
      token: alice.token,
    });
    assert.equal(completed.surveys.pending.stage, "post");
    assert.equal(completed.completion_url, null);
    await request(`${engine}/surveys/post/responses`, {
      body: { answers: { choice: "Yes" } },
      token: alice.token,
      status: 201,
    });
    assert.equal(
      (
        await request(`/platform/participants/${run.id}`, {
          token: alice.token,
        })
      ).surveys.pending,
      null,
    );
    assert.equal(
      (await request(`${engine}/surveys`, { token: bob.token })).pending.stage,
      "post",
    );
    const repeated = (
      await request(`/platform/runs/${run.id}/repeat`, {
        body: {},
        token: owner.token,
        status: 201,
      })
    ).run;
    const copied = await request(
      `/platform/runs/${repeated.id}/engine/admin/surveys`,
      { token: owner.token },
    );
    assert.equal(
      allSurveyQuestions(copied.surveys.post)[1].condition.questionId,
      "choice",
    );
    assert.equal(copied.responses.length, 0);
    assert.equal(copied.locked, false);
    await request(`/platform/runs/${repeated.id}/engine/surveys`, {
      token: alice.token,
      status: 401,
    });
    const next = "/platform/runs/" + repeated.id;
    await request(next + "/admission", {
      body: { open: true },
      token: owner.token,
    });
    const last = await request(
      "/platform/invitations/" +
        repeated.invite_url.split("/").at(-1) +
        "/join",
      { body: { username: "Only participant" } },
    );
    await request(next + "/participants/" + last.user.id + "/exclude", {
      body: {},
      token: owner.token,
    });
    const stopped = await request(next, { token: owner.token });
    assert.equal(stopped.run.status, "interrupted");
    assert.equal(stopped.run.admission_open, false);
    assert.match(stopped.notice, /without a decision/);
  },
);
