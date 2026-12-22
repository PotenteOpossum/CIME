// Deterministic Full CIME allocation. Empty/missing choices retain the legacy
// meaning of flexible participation; they are never interpreted as an opt-out.
export function normalizeTopicSelection(rawTopics, allTopics) {
  const selectedTopics = [
    ...new Set(
      (Array.isArray(rawTopics) ? rawTopics : [])
        .map(String)
        .map((topic) => topic.trim())
        .filter((topic) => allTopics.includes(topic)),
    ),
  ];
  return {
    selectedTopics,
    selectedAllTopics:
      (rawTopics || []).some?.(
        (topic) => String(topic).trim().toLowerCase() === "all topics",
      ) ||
      (allTopics.length > 0 && selectedTopics.length === allTopics.length),
  };
}

export function planTopicAllocation(
  users,
  settings,
  allTopics,
  decisions = {},
) {
  const minimum = settings.clustering_min_users_per_room || 2;
  const desired = settings.clustering_min_rooms || 2;
  const topics = [...new Set(allTopics)];
  const ordered = [...users].sort(
    (a, b) =>
      String(a.username || "").localeCompare(String(b.username || "")) ||
      a.id - b.id,
  );
  const flexible = (user) =>
    user.selected_all_topics ||
    !user.selected_topics?.length ||
    topics.every((topic) => user.selected_topics.includes(topic));
  const flexibleUsers = ordered.filter(flexible);
  const strictUsers = ordered.filter((user) => !flexible(user));
  const unselected = topics.filter(
    (topic) =>
      !strictUsers.some((user) => user.selected_topics.includes(topic)),
  );
  // Selecting all topics is an expression of interest in every topic.
  const pendingTopics = flexibleUsers.length
    ? []
    : unselected.filter(
        (topic) => !["assign", "omit"].includes(decisions[topic]),
      );
  const omittedTopics = unselected.filter(
    (topic) => decisions[topic] === "omit",
  );
  const includedTopics = topics.filter(
    (topic) => !omittedTopics.includes(topic),
  );
  const automaticTopics = flexibleUsers.length ? unselected : [];
  let count = ordered.length
    ? Math.min(Math.max(1, Math.floor(ordered.length / minimum)), desired)
    : 0;
  // With only flexible participants, fewer topics can support fewer distinct
  // tracks. Avoid empty rooms and the previous fallback that duplicated all topics.
  if (!strictUsers.length && includedTopics.length)
    count = Math.min(count, includedTopics.length);
  const rooms = Array.from({ length: count }, (_, index) => ({
    users: [],
    topics: [],
    targetSize:
      Math.floor(ordered.length / count) +
      (index < ordered.length % count ? 1 : 0),
  }));
  const addTopic = (room, topic) => {
    if (!room.topics.includes(topic)) room.topics.push(topic);
  };
  // Place specific interests first, never exceeding balanced target sizes.
  // Identical preferences therefore split evenly instead of stopping at 6–2.
  const affinity = new Map();
  for (const user of strictUsers) {
    const key = JSON.stringify([...user.selected_topics].sort());
    if (!affinity.has(key)) affinity.set(key, []);
    affinity.get(key).push(user);
  }
  for (const group of [...affinity.values()].sort(
    (a, b) => b.length - a.length || a[0].username.localeCompare(b[0].username),
  )) {
    for (const user of group) {
      const candidates = rooms.filter(
        (room) => room.users.length < room.targetSize,
      );
      candidates.sort((a, b) => {
        const score = (room) =>
          user.selected_topics.filter((topic) => room.topics.includes(topic))
            .length *
            10 -
          room.topics.filter((topic) => !user.selected_topics.includes(topic))
            .length *
            10;
        return (
          score(b) - score(a) ||
          a.users.length - b.users.length ||
          rooms.indexOf(a) - rooms.indexOf(b)
        );
      });
      const target = candidates[0];
      target.users.push(user);
      for (const topic of user.selected_topics.filter((topic) =>
        includedTopics.includes(topic),
      ))
        addTopic(target, topic);
    }
  }
  for (const user of flexibleUsers) {
    const target = rooms
      .filter((room) => room.users.length < room.targetSize)
      .sort(
        (a, b) =>
          a.users.length - b.users.length ||
          rooms.indexOf(a) - rooms.indexOf(b),
      )[0];
    target.users.push(user);
  }
  const assignedTopics = topics.filter(
    (topic) => !pendingTopics.includes(topic) && !omittedTopics.includes(topic),
  );
  for (const topic of assignedTopics) {
    if (rooms.some((room) => room.topics.includes(topic))) continue;
    const withFlexible = rooms.filter((room) => room.users.some(flexible));
    const candidates = withFlexible.length ? withFlexible : rooms;
    const target = [...candidates].sort(
      (a, b) =>
        a.topics.length - b.topics.length ||
        a.users.length - b.users.length ||
        rooms.indexOf(a) - rooms.indexOf(b),
    )[0];
    if (target) addTopic(target, topic);
  }
  // A flexible-only room may remain after strict participants covered every
  // topic elsewhere. Share one least-repeated topic, never the whole schedule.
  for (const room of rooms.filter((room) => !room.topics.length)) {
    const topic = [...assignedTopics].sort(
      (a, b) =>
        rooms.filter((other) => other.topics.includes(a)).length -
          rooms.filter((other) => other.topics.includes(b)).length ||
        topics.indexOf(a) - topics.indexOf(b),
    )[0];
    if (topic) addTopic(room, topic);
  }
  return {
    groups: rooms.map(({ users, topics }) => ({ users, topics })),
    pendingTopics,
    omittedTopics,
    automaticallyAssignedTopics: automaticTopics,
    includedTopics,
    flexibleParticipants: flexibleUsers.length,
  };
}
