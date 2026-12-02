import { createRouter } from "../middleware/router.js";
import { authMiddleware, adminMiddleware } from "../middleware/auth.js";
import { suggestReply, suggestVote } from "../services/testLabService.js";

// Development-only routes used by the Test Lab's simulated discussion.
export const testLabAdminRoutes = createRouter();
testLabAdminRoutes.use((_req, res, next) =>
  process.env.NODE_ENV === "production" ? res.status(404).json({ error: "Endpoint not found" }) : next(),
);
testLabAdminRoutes.use(authMiddleware, adminMiddleware);
testLabAdminRoutes.post("/reply", async (req, res) =>
  res.json(
    await suggestReply({
      userId: Number(req.body.userId),
      roomId: Number(req.body.roomId),
      persona: String(req.body.persona || "").slice(0, 600),
      force: !!req.body.force,
    }),
  ),
);
testLabAdminRoutes.post("/vote", async (req, res) =>
  res.json(
    await suggestVote({
      userId: Number(req.body.userId),
      pollId: Number(req.body.pollId),
      persona: String(req.body.persona || "").slice(0, 600),
    }),
  ),
);
