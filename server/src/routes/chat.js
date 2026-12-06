import { Router } from "express";
import { z } from "zod";
import { answerQuestion, streamAnswer } from "../rag/chain.js";
import { toClientError } from "../middleware/errorHandler.js";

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

// POST /api/chat/stream   body: { "question": "..." }   →   Server-Sent Events:
//   event: token     data: {"text":"..."}          (many: a live preview of the answer)
//   event: result    data: {"answer","sources","confidence"}  (once: the validated final answer)
//   event: done      data: {}                      (once, the stream is complete)
//   event: error     data: {"error":"..."}         (instead of the rest, if something fails)
chatRouter.post("/stream", async (req, res) => {
  // Validate first: a bad request still gets a normal JSON 400, before any streaming starts.
  const { question } = chatSchema.parse(req.body ?? {});

  // If the browser disconnects (tab closed, Stop pressed), abort the Gemini call
  // so it stops generating tokens nobody will receive.
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) {
      controller.abort();
      console.log("[chat/stream] client disconnected, generation aborted");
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
    for await (const part of streamAnswer(question, { signal: controller.signal })) {
      if (part.type === "token") {
        send("token", { text: part.text });
      } else {
        const { answer, sources, confidence } = part;
        send("result", { answer, sources, confidence });
      }
    }
    send("done", {});
  } catch (err) {
    if (controller.signal.aborted) return; // client is gone; nothing to send
    // Headers (status 200) are already sent, so the error travels inside the stream.
    const { status, body } = toClientError(err);
    if (status >= 500) console.error("[POST /api/chat/stream]", err);
    send("error", body);
  } finally {
    res.end();
  }
});
