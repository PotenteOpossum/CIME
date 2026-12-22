// Isolated platform test fixture. Uses the run's key pipe, like an engine;
// no keys or participant data are written outside the temporary test directory.
const { db, initDb } = await import("../../src/config/db.js");
initDb();
db.transaction(() => {
  const users = db
    .prepare("SELECT id,username FROM users WHERE is_admin=0")
    .all();
  for (const user of users) {
    const room = db
      .prepare("SELECT id FROM rooms WHERE name=?")
      .get(`${user.username}-personal`);
    db.prepare("UPDATE polls SET is_closed=1 WHERE room_id=?").run(room.id);
    const poll = db
      .prepare(
        "INSERT INTO polls(room_id,question,created_at,is_closed) VALUES (?,'Fixture topic preference','now',1)",
      )
      .run(room.id).lastInsertRowid;
    db.prepare(
      "INSERT INTO topic_preference_responses(user_id,room_id,poll_id,selected_topics_json,selected_all_topics,created_at) VALUES (?,?,?,?,0,?)",
    ).run(user.id, room.id, poll, '["Trees"]', new Date().toISOString());
    db.prepare(
      "INSERT INTO user_topic_preferences(user_id,topic) VALUES (?,?) ON CONFLICT(user_id,topic) DO NOTHING",
    ).run(user.id, "Trees");
    db.prepare("UPDATE rooms SET collection_complete=1 WHERE id=?").run(
      room.id,
    );
  }
})();
db.close();
