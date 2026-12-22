import { createHash } from "node:crypto";
import { db } from "../config/db.js";
import { getDecisionSettings } from "./agentConfigService.js";
import {
  normalizeTopicSelection,
  planTopicAllocation,
} from "../../../shared/topicAllocation.mjs";

const fail = (status, message) => Object.assign(new Error(message), { status });
export function loadTopicPreferenceSelections(users, allTopics) {
  const byUser = new Map();
  for (const row of db
    .prepare(
      "SELECT user_id, selected_topics_json, selected_all_topics FROM topic_preference_responses ORDER BY id DESC",
    )
    .all()) {
    if (byUser.has(row.user_id)) continue;
    let raw = [];
    try {
      raw = Array.isArray(row.selected_topics_json)
        ? row.selected_topics_json
        : JSON.parse(row.selected_topics_json || "[]");
    } catch {}
    const normalized = normalizeTopicSelection(raw, allTopics);
    byUser.set(row.user_id, {
      ...normalized,
      selectedAllTopics:
        row.selected_all_topics === 1 || normalized.selectedAllTopics,
    });
  }
  if (!byUser.size) {
    const legacy = new Map();
    for (const row of db
      .prepare("SELECT user_id, topic FROM user_topic_preferences")
      .all()) {
      if (!legacy.has(row.user_id)) legacy.set(row.user_id, []);
      legacy.get(row.user_id).push(row.topic);
    }
    for (const [id, topics] of legacy)
      byUser.set(id, normalizeTopicSelection(topics, allTopics));
  }
  return users.map((user) => {
    const prefs = byUser.get(user.id) || {
      selectedTopics: [],
      selectedAllTopics: true,
    };
    return {
      ...user,
      selected_topics: prefs.selectedAllTopics ? [] : prefs.selectedTopics,
      selected_all_topics: prefs.selectedAllTopics,
    };
  });
}
export function getTopicAllocationReview() {
  const row = db
    .prepare(
      "SELECT decision_run_id, analysis_json FROM topic_allocation WHERE id = 1",
    )
    .get();
  const runId = db
    .prepare("SELECT decision_run_id FROM system_state WHERE id = 1")
    .get()?.decision_run_id;
  return row && row.decision_run_id === (runId || null)
    ? JSON.parse(row.analysis_json)
    : null;
}
function write(review) {
  db.prepare(
    "INSERT INTO topic_allocation(id, decision_run_id, analysis_json) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET decision_run_id=excluded.decision_run_id, analysis_json=excluded.analysis_json",
  ).run(review.runId, JSON.stringify(review));
}
export function prepareTopicAllocation(users, settings, allTopics) {
  const preferences = loadTopicPreferenceSelections(users, allTopics);
  const runId =
    db.prepare("SELECT decision_run_id FROM system_state WHERE id = 1").get()
      ?.decision_run_id || null;
  const source = {
    runId,
    topics: allTopics,
    minimum: settings.clustering_min_users_per_room,
    rooms: settings.clustering_min_rooms,
    users: preferences
      .map((user) => ({
        id: user.id,
        username: user.username,
        selected_topics: user.selected_topics,
        selected_all_topics: user.selected_all_topics,
      }))
      .sort((a, b) => a.id - b.id),
  };
  const revision = createHash("sha256")
    .update(JSON.stringify(source))
    .digest("hex");
  const previous = getTopicAllocationReview();
  const decisions = previous?.revision === revision ? previous.decisions : {};
  const plan = planTopicAllocation(preferences, settings, allTopics, decisions);
  const review = {
    runId,
    revision,
    status: plan.pendingTopics.length
      ? "awaiting_admin"
      : previous?.revision === revision && previous.status === "published"
        ? "published"
        : "ready",
    decisions,
    ...(previous?.revision === revision && previous.decidedAt
      ? { decidedAt: previous.decidedAt }
      : {}),
    pendingTopics: plan.pendingTopics,
    omittedTopics: plan.omittedTopics,
    automaticallyAssignedTopics: plan.automaticallyAssignedTopics,
    flexibleParticipants: plan.flexibleParticipants,
    groups: plan.groups.map((group) => ({
      participantCount: group.users.length,
      topics: group.topics,
    })),
    source,
  };
  if (JSON.stringify(review) !== JSON.stringify(previous)) write(review);
  return { plan, review };
}
export function requireTopicAllocation(users, settings, allTopics) {
  if (!users.length) return [];
  const result = prepareTopicAllocation(users, settings, allTopics);
  if (result.review.pendingTopics.length)
    throw Object.assign(
      fail(
        409,
        "Choose how to handle unselected topics before starting the groups.",
      ),
      { code: "TOPIC_REVIEW_REQUIRED" },
    );
  return result.plan.groups;
}
export function saveTopicAllocationChoices(input) {
  if (getDecisionSettings().clustering_strategy !== "topic_preference")
    throw fail(
      409,
      "Topic preference grouping is no longer enabled. Refresh the run.",
    );
  const stored = getTopicAllocationReview();
  if (stored?.status === "awaiting_admin") {
    const users = stored.source.users
      .map((user) =>
        db
          .prepare(
            "SELECT id, username FROM users WHERE id = ? AND is_admin = 0 AND excluded_at IS NULL",
          )
          .get(user.id),
      )
      .filter(Boolean);
    const topics = db
      .prepare(
        "SELECT topic FROM gathering_questions WHERE is_general_question = 0 ORDER BY question_order ASC, id ASC",
      )
      .all()
      .map((row) => row.topic);
    prepareTopicAllocation(users, getDecisionSettings(), topics);
  }
  return db.transaction(() => {
    const state = db
      .prepare("SELECT current_phase FROM system_state WHERE id = 1")
      .get();
    const review = getTopicAllocationReview();
    if (
      process.env.CIME_DISCUSSION_TYPE === "simplified" ||
      state?.current_phase !== "gathering" ||
      review?.status !== "awaiting_admin"
    )
      throw fail(
        409,
        "There is no pending topic allocation decision for this run.",
      );
    if (input?.revision !== review.revision)
      throw fail(
        409,
        "Topic preferences changed. Refresh the allocation review before applying choices.",
      );
    if (
      !Array.isArray(input.decisions) ||
      input.decisions.length !== review.pendingTopics.length
    )
      throw fail(400, "Choose assign or omit for every unselected topic.");
    const decisions = Object.assign(Object.create(null), review.decisions);
    const seen = new Set();
    for (const item of input.decisions) {
      if (
        !item ||
        !review.pendingTopics.includes(item.topic) ||
        seen.has(item.topic) ||
        !["assign", "omit"].includes(item.action)
      )
        throw fail(
          400,
          "Choose assign or omit once for every unselected topic.",
        );
      decisions[item.topic] = item.action;
      seen.add(item.topic);
    }
    const plan = planTopicAllocation(
      review.source.users,
      {
        clustering_min_users_per_room: review.source.minimum,
        clustering_min_rooms: review.source.rooms,
      },
      review.source.topics,
      decisions,
    );
    const next = {
      ...review,
      status: "ready",
      decisions,
      pendingTopics: [],
      omittedTopics: plan.omittedTopics,
      groups: plan.groups.map((group) => ({
        participantCount: group.users.length,
        topics: group.topics,
      })),
      decidedAt: new Date().toISOString(),
    };
    write(next);
    return next;
  })();
}
export function markTopicAllocationPublished() {
  const review = getTopicAllocationReview();
  if (review) write({ ...review, status: "published" });
}
export function omittedAllocationTopics() {
  return getTopicAllocationReview()?.omittedTopics || [];
}
export function discardPendingTopicAllocation() {
  const review = getTopicAllocationReview();
  if (review && review.status !== "published")
    db.prepare("DELETE FROM topic_allocation WHERE id=1").run();
}
