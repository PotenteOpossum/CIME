// Queries on encrypted columns. Ballot labels, write-ins and messages are stored
// encrypted, so SQL cannot compare, trim, group or deduplicate them. These helpers load
// the needed rows (decrypted by the database layer) and do that work in JavaScript,
// reproducing the SQL semantics they replace:
//   TRIM()  -> trims spaces only, like SQLite and PostgreSQL
//   LOWER() -> lower-cases the label
//   ORDER BY text ASC -> byte order of the UTF-8 encoding, like SQLite's BINARY collation
import { db } from '../config/db.js';

export const sqlTrim = (value) => String(value ?? '').replace(/^ +| +$/g, '');
export const optionLabel = (value) => sqlTrim(value).toLowerCase();
export const isOtherLabel = (value) => optionLabel(value) === 'other';
export const isKeepDiscussingLabel = (value) => optionLabel(value) === 'keep discussing';
export const isMetaLabel = (value) => isOtherLabel(value) || isKeepDiscussingLabel(value);
export const byteCompare = (a, b) => Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
const nonEmpty = (value) => value !== null && value !== undefined && sqlTrim(value) !== '';

function writeInRows(pollId) {
  return db.prepare('SELECT user_id, option_id, custom_option_text, created_at FROM poll_votes WHERE poll_id = ? AND custom_option_text IS NOT NULL')
    .all(pollId)
    .filter((row) => nonEmpty(row.custom_option_text));
}

// SELECT custom_option_text, COUNT(*) AS c FROM poll_votes WHERE poll_id = ? AND <non-empty>
// GROUP BY custom_option_text ORDER BY c DESC, custom_option_text ASC LIMIT 1
export function mostCommonWriteIn(pollId) {
  const counts = new Map();
  for (const row of writeInRows(pollId)) counts.set(row.custom_option_text, (counts.get(row.custom_option_text) || 0) + 1);
  const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1] || byteCompare(a[0], b[0]));
  return best ? { custom_option_text: best[0], c: best[1] } : undefined;
}

// SELECT DISTINCT custom_option_text FROM poll_votes WHERE poll_id = ? AND <non-empty>
export function distinctWriteIns(pollId) {
  return [...new Set(writeInRows(pollId).map((row) => row.custom_option_text))]
    .map((custom_option_text) => ({ custom_option_text }));
}

// Poll options of one poll, in id order, with their labels decrypted.
export function pollOptions(pollId) {
  return db.prepare('SELECT * FROM poll_options WHERE poll_id = ? ORDER BY id ASC').all(pollId);
}

export function findOptionByLabel(pollId, label) {
  const wanted = optionLabel(label);
  return pollOptions(pollId).find((option) => optionLabel(option.option_text) === wanted);
}

// Adds the "Other" option to a poll unless it already has one. Returns its id.
// Engine database access is synchronous, so the check and the insert cannot interleave.
export function ensureOtherOption(pollId) {
  const existing = findOptionByLabel(pollId, 'other');
  if (existing) return existing.id;
  return Number(db.prepare('INSERT INTO poll_options (poll_id, option_text) VALUES (?, ?)').run(pollId, 'Other').lastInsertRowid);
}

// Write-ins stored under the "Other" option, from non-admin participants.
// key(text) decides which write-ins are counted together.
// Returns [{ option_text, votes, last_created_at }] with option_text trimmed and votes
// counting distinct participants.
export function otherWriteInTallies(pollId, { key = (text) => sqlTrim(text) } = {}) {
  const otherIds = new Set(pollOptions(pollId).filter((option) => isOtherLabel(option.option_text)).map((option) => option.id));
  if (!otherIds.size) return [];
  const admins = new Set(db.prepare('SELECT id FROM users WHERE is_admin = 1').all().map((row) => row.id));
  const groups = new Map();
  for (const row of writeInRows(pollId)) {
    if (!otherIds.has(row.option_id) || admins.has(row.user_id)) continue;
    const groupKey = key(row.custom_option_text);
    let group = groups.get(groupKey);
    if (!group) {
      group = { option_text: sqlTrim(row.custom_option_text), users: new Set(), last_created_at: '' };
      groups.set(groupKey, group);
    }
    group.users.add(row.user_id);
    if (String(row.created_at) > group.last_created_at) group.last_created_at = String(row.created_at);
  }
  return [...groups.values()].map(({ option_text, users, last_created_at }) => ({ option_text, votes: users.size, last_created_at }));
}

// Whether the room already has a facilitator message with exactly this text since `sinceIso`.
export function recentBotMessageExists(roomId, text, sinceIso) {
  return db.prepare('SELECT text FROM messages WHERE room_id = ? AND sender_id IS NULL AND timestamp >= ?')
    .all(roomId, sinceIso)
    .some((message) => message.text === text);
}

// Replaces the text of every message in the room whose text starts with `prefix`.
export function replaceMessagesStartingWith(roomId, prefix, text) {
  const matches = db.prepare('SELECT id, text FROM messages WHERE room_id = ?').all(roomId)
    .filter((message) => typeof message.text === 'string' && message.text.startsWith(prefix));
  const update = db.prepare('UPDATE messages SET text = ? WHERE id = ?');
  for (const message of matches) update.run(text, message.id);
  return matches.length;
}

// Ids of a poll's options other than "Other" and "Keep discussing".
export function realOptionIds(pollId) {
  return new Set(pollOptions(pollId).filter((option) => !isMetaLabel(option.option_text)).map((option) => option.id));
}

// Number of distinct real options this participant has swiped on.
export function swipedRealOptionCount(pollId, userId) {
  const real = realOptionIds(pollId);
  return new Set(db.prepare('SELECT option_id FROM swipe_votes WHERE poll_id = ? AND user_id = ?').all(pollId, userId)
    .map((row) => row.option_id).filter((id) => real.has(id))).size;
}

// Non-admin participants who have swiped on every real option of a swipe poll.
export function completedSwipeVoterCount(pollId) {
  const real = realOptionIds(pollId);
  const perUser = new Map();
  for (const row of db.prepare('SELECT sv.user_id, sv.option_id FROM swipe_votes sv JOIN users u ON u.id = sv.user_id WHERE sv.poll_id = ? AND u.is_admin = 0').all(pollId)) {
    if (!real.has(row.option_id)) continue;
    if (!perUser.has(row.user_id)) perUser.set(row.user_id, new Set());
    perUser.get(row.user_id).add(row.option_id);
  }
  return [...perUser.values()].filter((options) => options.size >= real.size).length;
}

// SELECT TRIM(custom_option_text) AS option_text, COUNT(DISTINCT user_id) AS votes
// FROM poll_votes WHERE poll_id = ? AND <non-empty> GROUP BY TRIM(custom_option_text)
export function writeInTalliesByTrimmedText(pollId) {
  const groups = new Map();
  for (const row of writeInRows(pollId)) {
    const text = sqlTrim(row.custom_option_text);
    if (!groups.has(text)) groups.set(text, new Set());
    groups.get(text).add(row.user_id);
  }
  return [...groups.entries()].map(([option_text, users]) => ({ option_text, votes: users.size }));
}
