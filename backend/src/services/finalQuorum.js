// Final turnout is independent of the approval threshold for live topic votes.
export function finalQuorum(percent, eligible, voters) {
  if (!percent) return { met: true, required: 0, message: "" };
  const required = Math.ceil(eligible * percent / 100);
  const met = eligible > 0 && voters >= required;
  const message = `Quorum ${met ? "met" : "not met"} (${percent}%, ${required} of ${eligible} required).${met ? "" : " No decision was made."}`;
  return { met, required, message };
}
