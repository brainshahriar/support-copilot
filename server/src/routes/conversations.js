import { Router } from "express";
import { z } from "zod";
import { getConversationMessages } from "../conversations/store.js";
import { httpError } from "../middleware/errorHandler.js";

export const conversationsRouter = Router();

// GET /api/conversations/:id   →   { id, createdAt, messages: [{ id, role, content, sources, confidence, createdAt }] }
// Lets the client restore a chat after a page refresh.
conversationsRouter.get("/:id", async (req, res) => {
  const id = z.uuid().safeParse(req.params.id);
  const conversation = id.success ? await getConversationMessages(id.data) : null;
  if (!conversation) throw httpError(404, "Conversation not found.");
  res.json(conversation);
});
