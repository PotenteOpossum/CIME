import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "",
  JWT_SECRET: "temporary-allocation-platform-test-secret-at-least-32",
  OPENAI_API_KEY: "",
  CIME_API_KEY: "",
});
const { createPlatform } = await import("../src/platform/server.js");

test(
  "platform preserves pending topic choices across worker restart, enforces ownership, starts balanced groups, and repeats cleanly",
  { timeout: 60000 },
  async (t) => {
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), "cime-allocation-platform-"),
    );
    const platform = await createPlatform({ dataDir: directory });
    t.after(async () => {
      await platform.close();
      await fs.rm(directory, { recursive: true, force: true });
    });
    await new Promise((resolve) =>
      platform.server.listen(0, "127.0.0.1", resolve),
    );
    const base = `http://127.0.0.1:${platform.server.address().port}`;
    const api = async (
      route,
      body,
      token,
      status = 200,
      method = body === undefined ? "GET" : "POST",
    ) => {
      const response = await fetch(base + "/api" + route, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    };
    const account = async (email) => {
      const credentials = { email, password: "temporary-preview-password" };
      const registered = await api(
        "/accounts/register",
        { ...credentials, name: "Fixture owner" },
        undefined,
        201,
      );
      const verification = new URLSearchParams(
        new URL(registered.developmentActionUrl).hash.split("?")[1],
      ).get("token");
      await api("/accounts/verify", { token: verification });
      return api("/accounts/login", credentials);
    };
    const owner = await account("allocation-owner@example.com");
    const run = (
      await api(
        "/platform/decisions",
        { title: "Allocation test", discussion_type: "full" },
        owner.token,
        201,
      )
    ).run;
    await api(
      `/platform/runs/${run.id}`,
      {
        config: {
          globalQuestion: "Improve the square?",
          decisionContext: "Fixture",
          settings: {
            clustering_strategy: "topic_preference",
            clustering_min_rooms: 2,
            clustering_min_users_per_room: 2,
          },
          deliberationQuestions: ["Trees", "Access", "Funding"].map(
            (topic) => ({
              topic,
              question_text: `Discuss ${topic}?`,
              predefined_answers: ["One", "Two"],
            }),
          ),
        },
      },
      owner.token,
      200,
      "PATCH",
    );
    await api(
      `/platform/runs/${run.id}/admission`,
      { open: true },
      owner.token,
    );
    const participants = [];
    for (let index = 1; index <= 8; index++)
      participants.push(
        await api(
          `/platform/invitations/${run.invite_url.split("/").at(-1)}/join`,
          { username: `Participant ${index}` },
        ),
      );
    await api(`/platform/runs/${run.id}/start`, {}, owner.token);
    const seed = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("./fixtures/topic-allocation-seed.mjs", import.meta.url),
        ),
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "ignore", "pipe"],
        env: {
          ...process.env,
          CIME_ENGINE: "true",
          CIME_RUN_ID: run.id,
          CIME_KEY_FD: "4",
          CIME_TEST_DATA_KEY: "",
          CIME_DB_PATH: path.join(directory, "runs", run.id, "chat.db"),
          CIME_CONFIG_DIR: path.join(directory, "runs", run.id, "agent-config"),
          CIME_LOG_DIR: path.join(directory, "runs", run.id, "logs"),
        },
      },
    );
    let error = "";
    seed.stderr.on("data", (data) => (error += data));
    seed.stdio[4].end(
      platform.manager.keys
        ? await platform.manager.keys.engineMessage(run.id)
        : JSON.stringify({ mode: "plaintext" }),
    );
    const [exit] = await once(seed, "exit");
    assert.equal(exit, 0, error);
    const engine = `/platform/runs/${run.id}/engine`;
    await api(
      engine + "/admin/decision-process/agent-chat",
      { message: "Close personal chats" },
      owner.token,
    );
    const before = (
      await api(engine + "/admin/decision-process", undefined, owner.token)
    ).topic_allocation;
    assert.equal(before.status, "awaiting_admin");
    assert.deepEqual(before.pendingTopics, ["Access", "Funding"]);
    const worker = platform.manager.workers.get(run.id);
    const stopped = once(worker.child, "exit");
    worker.child.kill("SIGTERM");
    await stopped;
    const recovered = (
      await api(engine + "/admin/decision-process", undefined, owner.token)
    ).topic_allocation;
    assert.deepEqual(recovered, before);
    const other = await account("another-allocation-owner@example.com");
    const choices = {
      revision: before.revision,
      decisions: [
        { topic: "Access", action: "assign" },
        { topic: "Funding", action: "omit" },
      ],
    };
    await api(
      engine + "/admin/decision-process/topic-allocation",
      choices,
      other.token,
      404,
    );
    await api(
      engine + "/admin/decision-process/topic-allocation",
      choices,
      participants[0].token,
      401,
    );
    const published = await api(
      engine + "/admin/decision-process/topic-allocation",
      choices,
      owner.token,
    );
    assert.equal(published.allocation.status, "published");
    const monitor = await api(
      engine + "/admin/monitoring",
      undefined,
      owner.token,
    );
    const groups = monitor.rooms.filter(
      (room) => room.room_type === "group" && room.is_active,
    );
    assert.equal(groups.length, 2);
    assert.deepEqual(
      groups.map((group) => group.membersCount),
      [4, 4],
    );
    assert.ok(
      groups.every((group) => !group.unresolvedTopics.includes("Funding")),
    );
    const exported = await api(
      engine + "/admin/decision-process/export",
      undefined,
      owner.token,
    );
    assert.deepEqual(exported.configuration.topicAllocation.omittedTopics, [
      "Funding",
    ]);
    const repeated = (
      await api(`/platform/runs/${run.id}/repeat`, {}, owner.token, 201)
    ).run;
    const next = await api(
      `/platform/runs/${repeated.id}/engine/admin/decision-process`,
      undefined,
      owner.token,
    );
    assert.equal(
      next.topic_allocation,
      null,
      "repeats copy topic definitions, not past admin allocation choices",
    );
  },
);
