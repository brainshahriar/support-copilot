import { Router } from "express";
import { z } from "zod";
import { answerQuestion } from "../rag/chain.js";

// Validate the request body before spending any tokens on it.
const chatSchema = z.object({
  question: z
    .string({ error: "question is required and must be text" })
    .trim()
    .min(1, "question cannot be empty")
    .max(2000, "question is too long (max 2000 characters)"),
});

export const chatRouter = Router();

// POST /api/chat   body: { "question": "..." }   →   { answer, sources }
chatRouter.post("/", async (req, res) => {
  const { question } = chatSchema.parse(req.body ?? {});
  const result = await answerQuestion(question);
  res.json(result);
});
