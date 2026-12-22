import test from "node:test";
import assert from "node:assert/strict";
import { planTopicAllocation } from "../../shared/topicAllocation.mjs";
const topics = ["Trees", "Access", "Funding"];
const settings = { clustering_min_users_per_room: 2, clustering_min_rooms: 2 };
const people = (count, selected = () => []) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    username: `User ${String(index + 1).padStart(2, "0")}`,
    selected_topics: selected(index),
    selected_all_topics: false,
  }));
const assertBalanced = (plan) => {
  const sizes = plan.groups.map((group) => group.users.length);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  const ids = plan.groups.flatMap((group) =>
    group.users.map((user) => user.id),
  );
  assert.equal(new Set(ids).size, ids.length);
};
test("everyone selects all topics: balanced groups, evenly distributed topics without duplicate schedules", () => {
  for (const count of [2, 3, 8, 9, 31]) {
    const users = people(count).map((user) => ({
      ...user,
      selected_all_topics: true,
    }));
    const plan = planTopicAllocation(users, settings, topics);
    assertBalanced(plan);
    assert.deepEqual(plan.pendingTopics, []);
    assert.deepEqual(
      plan.groups.flatMap((group) => group.topics).sort(),
      [...topics].sort(),
    );
    const loads = plan.groups.map((group) => group.topics.length);
    assert.ok(Math.max(...loads) - Math.min(...loads) <= 1);
    assert.deepEqual(
      plan,
      planTopicAllocation([...users].reverse(), settings, topics),
    );
  }
});
test("everyone selects the same topic: 4–4 split and explicit admin decisions for unsupported topics", () => {
  const users = people(8, () => ["Trees"]);
  const waiting = planTopicAllocation(users, settings, topics);
  assertBalanced(waiting);
  assert.deepEqual(
    waiting.groups.map((group) => group.users.length),
    [4, 4],
  );
  assert.deepEqual(waiting.pendingTopics, ["Access", "Funding"]);
  assert.ok(waiting.groups.every((group) => group.topics.join() === "Trees"));
  const resolved = planTopicAllocation(users, settings, topics, {
    Access: "assign",
    Funding: "omit",
  });
  assert.deepEqual(resolved.pendingTopics, []);
  assert.deepEqual(resolved.omittedTopics, ["Funding"]);
  assert.equal(
    resolved.groups
      .flatMap((group) => group.topics)
      .filter((topic) => topic === "Access").length,
    1,
  );
  assert.ok(
    resolved.groups.every((group) => !group.topics.includes("Funding")),
  );
});
test("distinct strict interests stay together, and an admin-assigned unpopular topic has the lightest group", () => {
  const users = people(8, (index) => (index < 4 ? ["Trees"] : ["Access"]));
  const plan = planTopicAllocation(users, settings, topics, {
    Funding: "assign",
  });
  assertBalanced(plan);
  assert.ok(
    plan.groups.every(
      (group) =>
        new Set(group.users.map((user) => user.selected_topics.join())).size ===
        1,
    ),
  );
  assert.deepEqual(
    plan.groups.map((group) => group.topics.length).sort(),
    [1, 2],
  );
});
test("unselected topics automatically go to flexible participants, with no admin interruption", () => {
  const users = people(8, (index) => (index < 4 ? ["Trees"] : [])).map(
    (user, index) => ({ ...user, selected_all_topics: index >= 4 }),
  );
  const plan = planTopicAllocation(users, settings, topics);
  assertBalanced(plan);
  assert.deepEqual(plan.pendingTopics, []);
  for (const topic of ["Access", "Funding"])
    assert.ok(
      plan.groups
        .find((group) => group.topics.includes(topic))
        .users.some((user) => user.selected_all_topics),
    );
  assert.deepEqual(plan.automaticallyAssignedTopics, ["Access", "Funding"]);
});
test("missing preferences remain flexible; small cohorts and fewer topics never make empty groups", () => {
  for (const count of [0, 1, 2, 3, 8]) {
    const users = people(count);
    const plan = planTopicAllocation(
      users,
      { ...settings, clustering_min_rooms: 5 },
      ["Trees"],
    );
    assert.equal(plan.groups.length, count ? 1 : 0);
    assert.equal(plan.groups.flatMap((group) => group.users).length, count);
    assert.ok(plan.groups.every((group) => group.topics.length === 1));
  }
});
test("many unsupported topics spread evenly after assignment and none disappear without omission", () => {
  const extra = Array.from({ length: 21 }, (_, index) => `Extra ${index}`);
  const all = ["Trees", ...extra];
  const plan = planTopicAllocation(
    people(13, () => ["Trees"]),
    { ...settings, clustering_min_rooms: 3 },
    all,
    Object.fromEntries(extra.map((topic) => [topic, "assign"])),
  );
  assertBalanced(plan);
  assert.equal(
    new Set(plan.groups.flatMap((group) => group.topics)).size,
    all.length,
  );
  const loads = plan.groups.map((group) => group.topics.length);
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1);
});
test("topic names that match object prototype properties still require an explicit decision", () => {
  const plan = planTopicAllocation(
    people(4, () => ["Trees"]),
    settings,
    ["Trees", "constructor", "__proto__"],
  );
  assert.deepEqual(plan.pendingTopics, ["constructor", "__proto__"]);
});

test("mixed and overlapping preferences maintain allocation invariants across cohort sizes", () => {
  for (let count = 1; count <= 35; count++) {
    for (let requested = 1; requested <= 5; requested++) {
      const users = people(count, (index) => {
        const mask = (index * 7 + count) % 8;
        return topics.filter((_, bit) => mask & (1 << bit));
      });
      const plan = planTopicAllocation(
        users,
        { ...settings, clustering_min_rooms: requested },
        topics,
        Object.fromEntries(topics.map((topic) => [topic, "assign"])),
      );
      assertBalanced(plan);
      assert.equal(plan.groups.flatMap((group) => group.users).length, count);
      assert.ok(
        plan.groups.every(
          (group) => group.users.length > 0 && group.topics.length > 0,
        ),
      );
      assert.deepEqual(
        [...new Set(plan.groups.flatMap((group) => group.topics))].sort(),
        [...topics].sort(),
      );
      if (count >= 2)
        assert.ok(plan.groups.every((group) => group.users.length >= 2));
    }
  }
});
