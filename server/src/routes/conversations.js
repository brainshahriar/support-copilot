import fs from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import { z } from "zod";
import {
  conversationExists,
  deleteConversation,
  getConversationMessages,
  listConversations,
} from "../conversations/store.js";
import { deleteConversationChunks } from "../rag/vectorStore.js";
import { httpError } from "../middleware/errorHandler.js";
import { DOCUMENTS_DIR } from "./ingest.js";

export const conversationsRouter = Router();

function parseId(raw) {
  const id = z.uuid().safeParse(raw);
  if (!id.success) throw httpError(404, "Conversation not found.");
  return id.data;
}

// GET /api/conversations   →   [{ id, title, updatedAt, messageCount, documentCount }]
// For the sidebar: most recently active first.
conversationsRouter.get("/", async (req, res) => {
  res.json(await listConversations());
});

// GET /api/conversations/:id   →   { id, createdAt, documents: [...], messages: [...] }
// Lets the client open a chat from the sidebar or restore it after a page refresh.
conversationsRouter.get("/:id", async (req, res) => {
  const conversation = await getConversationMessages(parseId(req.params.id));
  if (!conversation) throw httpError(404, "Conversation not found.");
  res.json(conversation);
});

// DELETE /api/conversations/:id   →   204
// Removes everything that belongs to the chat: its document chunks in Chroma,
// its uploaded PDF files, and its messages/documents rows in Postgres (plus the Redis cache).
conversationsRouter.delete("/:id", async (req, res) => {
  const id = parseId(req.params.id);
  if (!(await conversationExists(id))) throw httpError(404, "Conversation not found.");

  // Chroma first: if this fails, nothing else has been deleted and the request can be retried.
  await deleteConversationChunks(id);
  await fs.rm(path.join(DOCUMENTS_DIR, id), { recursive: true, force: true });
  await deleteConversation(id);
  res.status(204).end();
});
