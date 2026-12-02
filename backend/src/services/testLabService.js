// Development-only helpers for the Test Lab's simulated discussion. They only
// *suggest* what a simulated participant would say or vote; the Test Lab then
// sends the message through the participant's own socket and submits the vote
// through the normal vote endpoint, so CIME processes it like a real person's.
import { db } from "../config/db.js";
import client from "./llm.js";
import { getConfiguredModels } from "./agentConfigService.js";
import { currentTopic } from "./interventionService.js";
import { normalizeSimulationVoteData } from "./simulationService.js";

const PASS = "PASS";

function mainQuestion() {
  return (
    db
      .prepare("SELECT question_text FROM gathering_questions WHERE is_general_question = 1 ORDER BY id DESC LIMIT 1")
      .get()?.question_text || ""
  );
}

function usernameOf(userId) {
  return db.prepare("SELECT username FROM users WHERE id = ?").get(userId)?.username || "Participant";
}

function isMember(userId, roomId) {
  return !!db.prepare("SELECT 1 FROM room_members WHERE user_id = ? AND room_id = ?").get(userId, roomId);
}

function transcript(roomId, limit = 30) {
  return db
    .prepare(
      `SELECT m.text, m.sender_id, COALESCE(u.username, 'Facilitator') AS sender
       FROM messages m LEFT JOIN users u ON u.id = m.sender_id
       WHERE m.room_id = ? ORDER BY m.id DESC LIMIT ?`,
    )
    .all(roomId, limit)
    .reverse()
    // Strip machine markers the facilitator embeds for the client UI.
    .map((m) => ({ ...m, text: String(m.text).replace(/\[[A-Za-z]+=\{.*\}\]$/s, "").trim() }))
    .filter((m) => m.text);
}

async function complete(messages, maxTokens, metadata) {
  if (!client?.chat?.completions?.create) throw Object.assign(new Error("No OpenAI key configured"), { status: 503 });
  const response = await client.chat.completions.create({
    model: getConfiguredModels().cheapModel,
    max_completion_tokens: maxTokens,
    messages,
    metadata: { caller: "test_lab_participant", ...metadata },
  });
  return String(response.choices?.[0]?.message?.content || "").trim();
}

const SYSTEM = `You play one participant in a test of a deliberation app about a fictional Zurich policy proposal.
Write exactly like a real person typing in a group chat: short (1-3 sentences), plain, informal, sometimes a little imperfect.
Stay in character. Use concrete reasons from everyday life. Refer to other participants by name when you react to them.
Push back when you disagree; change your mind only if someone gives you a good reason.
Never mention that you are an AI, a simulation or a persona. Never use bullet points or quotation marks around your message.`;

export async function suggestReply({ userId, roomId, persona, force = false }) {
  if (!isMember(userId, roomId)) throw Object.assign(new Error("Participant is not in this room"), { status: 400 });
  const room = db.prepare("SELECT id, name, room_type, opened_at, timer_expires_at, collection_complete FROM rooms WHERE id = ?").get(roomId);
  if (!room) throw Object.assign(new Error("Room not found"), { status: 404 });
  const name = usernameOf(userId);
  const lines = transcript(roomId);
  const last = lines[lines.length - 1];
  const personal = room.room_type === "personal";
  // In the private interview, answer only when the facilitator has asked something.
  if (personal && (!last || last.sender_id !== null)) return { text: null, reason: "waiting_for_question" };
  // After the interview the facilitator only offers to answer questions; a
  // real participant would just wait for the group discussion.
  if (personal && room.collection_complete === 1) return { text: null, reason: "interview_done" };

  const topic = personal ? null : currentTopic(room);
  const context = [
    `Your name: ${name}.`,
    `Who you are: ${persona || "an ordinary Zurich resident with moderate views"}.`,
    `Main question: ${mainQuestion()}`,
    topic ? `Current topic: ${topic.key}. Question: ${topic.question}. Options: ${topic.options.join(" | ") || "none yet"}.` : "",
    personal
      ? "You are in a private chat with the facilitator. Answer its latest question directly and honestly, in character. Do not ask questions back."
      : `You are in the group chat "${room.name}". Decide whether you would write something now.`,
    !personal && !force ? `If you have nothing useful to add right now (for example you just spoke and nobody replied), answer exactly ${PASS}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
  const chat = lines.map((m) => `${m.sender_id === userId ? `${name} (you)` : m.sender}: ${m.text}`).join("\n") || "(no messages yet)";
  const text = await complete(
    [
      { role: "system", content: SYSTEM },
      { role: "user", content: `${context}\n\nChat so far:\n${chat}\n\nYour next message:` },
    ],
    300,
    { roomId },
  );
  const clean = text.replace(/^["'“]|["'”]$/g, "").replace(new RegExp(`^${name}\\s*:\\s*`, "i"), "").trim();
  if (!clean || clean.toUpperCase().startsWith(PASS)) return { text: null, reason: "pass" };
  return { text: clean.slice(0, 600) };
}

export async function suggestVote({ userId, pollId, persona }) {
  const poll = db.prepare("SELECT id, room_id, question, poll_type, poll_stage, is_closed FROM polls WHERE id = ?").get(pollId);
  if (!poll || poll.is_closed) throw Object.assign(new Error("Poll is not open"), { status: 400 });
  if (!isMember(userId, poll.room_id)) throw Object.assign(new Error("Participant is not in this room"), { status: 400 });
  const type = poll.poll_stage === "continuous" ? "continuous" : poll.poll_type;
  const options = db
    .prepare("SELECT id, option_text FROM poll_options WHERE poll_id = ? ORDER BY id")
    .all(pollId)
    .filter((o) => !["other", "keep discussing"].includes(String(o.option_text).trim().toLowerCase()));
  if (!options.length) return { vote: null };
  const name = usernameOf(userId);
  const chat = transcript(poll.room_id, 20).map((m) => `${m.sender}: ${m.text}`).join("\n");
  const ask =
    type === "swipe"
      ? 'List every option you would accept. Reply with JSON only: {"approve":[numbers]}'
      : type === "ranking"
        ? 'Rank all options from best to worst. Reply with JSON only: {"ranking":[numbers]}'
        : 'Pick the one option you vote for. Reply with JSON only: {"choice":number}';
  const raw = await complete(
    [
      { role: "system", content: "You decide how one participant votes in a deliberation app test. Stay consistent with who they are and what they said. Reply with JSON only." },
      {
        role: "user",
        content: `Participant: ${name}, ${persona || "an ordinary Zurich resident with moderate views"}.\nMain question: ${mainQuestion()}\nVote question: ${poll.question}\nOptions:\n${options.map((o, i) => `${i + 1}. ${o.option_text}`).join("\n")}\n\nRecent chat:\n${chat || "(none)"}\n\n${ask}`,
      },
    ],
    200,
    { roomId: poll.room_id, pollId },
  );
  let parsed = {};
  try {
    parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    parsed = {};
  }
  const toId = (n) => options[Number(n) - 1]?.id;
  const ids = (list) => (Array.isArray(list) ? list.map(toId).filter(Number.isInteger) : []);
  const input =
    type === "swipe"
      ? { optionIds: ids(parsed.approve) }
      : type === "ranking"
        ? { rankedOptions: ids(parsed.ranking) }
        : { optionId: toId(parsed.choice) };
  const data = normalizeSimulationVoteData(type, options, input);
  const vote =
    type === "swipe"
      ? { swipeVotes: data.swipeVotes }
      : type === "ranking"
        ? { rankedOptions: data.rankedOptions }
        : { optionId: data.optionId };
  return { vote, pollType: type };
}
