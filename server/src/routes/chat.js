import { Router } from "express";
import { z } from "zod";
import { answerQuestion, streamAnswer } from "../rag/chain.js";
import { httpError, toClientError } from "../middleware/errorHandler.js";
import { createConversation, getConversationContext, saveTurn } from "../conversations/store.js";
import { summarizeIfNeeded } from "../conversations/summarize.js";
import { logger } from "../logger.js";

// Validate the request body before spending any tokens on it.
const chatSchema = z.object({
  question: z
    .string({ error: "question is required and must be text" })
    .trim()
    .min(1, "question cannot be empty")
    .max(2000, "question is too long (max 2000 characters)"),
  // Omit to start a new conversation; send the id you got back to continue it.
  conversationId: z.uuid({ error: "conversationId must be a UUID" }).optional(),
});

// Continue an existing conversation, or start a new one.
async function openConversation(conversationId) {
  if (!conversationId) return createConversation();
  const conversation = await getConversationContext(conversationId);
  if (!conversation) throw httpError(404, "Conversation not found. Start a new chat.");
  return conversation;
}

// After a turn is saved: summarise older messages if the chat has grown long.
// Runs in the background so the user never waits for it.
function summarizeInBackground(conversation, question, result) {
  const updated = {
    ...conversation,
    messages: [
      ...conversation.messages,
      { role: "user", content: question },
      { role: "assistant", content: result.answer },
    ],
  };
  summarizeIfNeeded(updated)
    .then((done) => done && logger.info({ conversationId: conversation.id }, "Conversation summarised"))
    .catch((err) => logger.error({ err, conversationId: conversation.id }, "Summarising conversation failed"));
}

export const chatRouter = Router();

// POST /api/chat   body: { question, conversationId? }   →   { conversationId, answer, sources, confidence }
chatRouter.post("/", async (req, res) => {
  const { question, conversationId } = chatSchema.parse(req.body ?? {});
  const conversation = await openConversation(conversationId);

  const result = await answerQuestion(question, {
    history: conversation.messages,
    summary: conversation.summary,
    conversationId: conversation.id,
  });
  await saveTurn(conversation, question, result);
  summarizeInBackground(conversation, question, result);

  res.json({ conversationId: conversation.id, ...result });
});

// POST /api/chat/stream   body: { question, conversationId? }   →   Server-Sent Events:
//   event: conversation  data: {"conversationId":"..."}    (first: which conversation this belongs to)
//   event: token         data: {"text":"..."}              (many: a live preview of the answer)
//   event: result        data: {"answer","sources","confidence"}  (once: the validated final answer)
//   event: done          data: {}                          (once, the stream is complete)
//   event: error         data: {"error":"..."}             (instead of the rest, if something fails)
chatRouter.post("/stream", async (req, res) => {
  // Validate and load the conversation first: a bad request or an unknown
  // conversation still gets a normal JSON 400/404, before any streaming starts.
  const { question, conversationId } = chatSchema.parse(req.body ?? {});
  const conversation = await openConversation(conversationId);

  // If the browser disconnects (tab closed, Stop pressed), abort the Gemini call
  // so it stops generating tokens nobody will receive.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      controller.abort();
      req.log.info("Client disconnected, generation aborted");
    }
  });

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // stop proxies such as nginx from buffering the stream
  });
  res.flushHeaders();

  // Data is JSON-encoded so newlines inside the text can't break the SSE format.
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  try {
    send("conversation", { conversationId: conversation.id });

    const stream = streamAnswer(question, {
      signal: controller.signal,
      history: conversation.messages,
      summary: conversation.summary,
      conversationId: conversation.id,
    });
    for await (const part of stream) {
      if (part.type === "token") {
        send("token", { text: part.text });
      } else {
        const { answer, sources, confidence } = part;
        // Save before confirming, so "done" means "answered and remembered".
        // A stopped answer is not saved: the next question won't build on half an answer.
        await saveTurn(conversation, question, { answer, sources, confidence });
        summarizeInBackground(conversation, question, { answer });
        send("result", { answer, sources, confidence });
      }
    }
    send("done", {});
  } catch (err) {
    if (controller.signal.aborted) return; // client is gone; nothing to send
    // Headers (status 200) are already sent, so the error travels inside the stream.
    const { status, body } = toClientError(err);
    // The stream already sent its 200 status, so the error is logged here and sent as an event.
    if (status >= 500) req.log.error({ err }, "Stream failed");
    send("error", status >= 500 ? { ...body, requestId: req.id } : body);
  } finally {
    res.end();
  }
});
