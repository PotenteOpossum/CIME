import { useEffect, useState } from "react";
import "./topicAllocation.css";

export default function TopicAllocationReview({
  review,
  onSubmit,
  busy = false,
}) {
  const [choices, setChoices] = useState(() => Object.create(null));
  useEffect(() => setChoices(Object.create(null)), [review?.revision]);
  if (!review) return null;
  const pending = review.status === "awaiting_admin";
  return (
    <section className="topic-allocation" aria-label="Topic allocation review">
      <h3>
        {pending
          ? "Action needed: unselected topics"
          : "Discussion topic allocation"}
      </h3>
      {pending ? (
        <>
          <p>
            The private chats are complete. Nobody selected the topics below,
            and no participant chose all topics. Groups will wait until you
            decide what to do with each topic.
          </p>
          <p>
            Assigning adds the topic to the group with the fewest topics.
            Omitting removes it from this run’s group discussions and collective
            review; the main-question vote is kept.
          </p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit({
                revision: review.revision,
                decisions: review.pendingTopics.map((topic) => ({
                  topic,
                  action: choices[topic],
                })),
              });
            }}
          >
            {review.pendingTopics.map((topic) => (
              <label key={topic}>
                <span>{topic}</span>
                <select
                  required
                  aria-label={`Action for ${topic}`}
                  disabled={busy}
                  value={choices[topic] || ""}
                  onChange={(event) =>
                    setChoices((previous) =>
                      Object.assign(Object.create(null), previous, {
                        [topic]: event.target.value,
                      }),
                    )
                  }
                >
                  <option value="">Choose an action…</option>
                  <option value="assign">Assign to a group</option>
                  <option value="omit">Omit from this run</option>
                </select>
              </label>
            ))}
            <button
              type="submit"
              disabled={
                busy || review.pendingTopics.some((topic) => !choices[topic])
              }
            >
              {busy ? "Applying choices…" : "Apply choices & start groups"}
            </button>
          </form>
        </>
      ) : (
        <p>
          Participants are balanced across groups. Specific interests guide
          assignments; flexible participants cover the remaining topics.
        </p>
      )}
      {review.automaticallyAssignedTopics.length > 0 && (
        <p>
          <strong>Covered by flexible participants:</strong>{" "}
          {review.automaticallyAssignedTopics.join(", ")}
        </p>
      )}
      {review.omittedTopics.length > 0 && (
        <p>
          <strong>Omitted by the admin:</strong>{" "}
          {review.omittedTopics.join(", ")}
        </p>
      )}
      <h4>{pending ? "Groups before your choices" : "Topic assignments"}</h4>
      <ul>
        {review.groups.map((group, index) => (
          <li key={index}>
            <strong>
              Group {index + 1} · {group.participantCount} participant
              {group.participantCount === 1 ? "" : "s"}
            </strong>
            <span>
              {group.topics.join(", ") || "Awaiting topic assignment"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
