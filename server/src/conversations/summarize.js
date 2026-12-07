import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { query } from "../db/postgres.js";
import { withRateLimitRetry } from "../rag/vectorStore.js";
import { forgetCachedContext } from "./store.js";

// Once more than SUMMARIZE_AFTER messages are being sent verbatim, fold all but the
// last KEEP_RECENT of them into the summary. So the model always gets: summary + 10–20 recent messages.
export const SUMMARIZE_AFTER = 20;
export const KEEP_RECENT = 10;

const running = new Set(); // conversation ids being summarised right now (avoid doing it twice)

function getSummaryModel() {
  return new ChatGoogleGenerativeAI({
    apiKey: process.env.GOOGLE_API_KEY,
    model: process.env.GEMINI_CHAT_MODEL,
    temperature: 0,
  });
}

/**
 * Summarise older messages if the conversation has grown long. Safe to call after every turn:
 * it does nothing until the threshold is crossed.
 * @returns {Promise<boolean>} whether a new summary was written
 */
export async function summarizeIfNeeded(conversation) {
  const { id, summary, messages } = conversation;
  if (messages.length <= SUMMARIZE_AFTER || running.has(id)) return false;

  running.add(id);
  try {
    const older = messages.slice(0, messages.length - KEEP_RECENT);
    const transcript = older.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n");

    const response = await withRateLimitRetry(() =>
      getSummaryModel().invoke([
        [
          "system",
          `You maintain a running summary of a conversation between a user and an assistant that answers questions about the user's documents.
Update the summary with the new messages. Keep what later questions may refer to: the topics asked about, the facts given in answers (names, dates, numbers), and which documents they came from.
Write at most 150 words. Return only the updated summary.`,
        ],
        ["human", `Current summary:\n${summary ?? "(none yet)"}\n\nNew messages:\n${transcript}`],
      ]),
    );
    const newSummary = response.text.trim();

    // Only apply if nobody else summarised in the meantime (summarized_count unchanged).
    const { rowCount } = await query(
      `UPDATE conversations
          SET summary = $1, summarized_count = summarized_count + $2
        WHERE id = $3
          AND summarized_count = (SELECT count(*) FROM messages WHERE conversation_id = $3) - $4`,
      [newSummary, older.length, id, messages.length],
    );
    if (rowCount === 1) await forgetCachedContext(id);
    return rowCount === 1;
  } finally {
    running.delete(id);
  }
}
