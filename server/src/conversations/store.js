import { query, transaction } from "../db/postgres.js";
import { cacheDelete, cacheGet, cacheSet } from "../db/redis.js";

const CACHE_TTL_SECONDS = 30 * 60; // a conversation idle for 30 minutes drops out of the cache
const cacheKey = (conversationId) => `conversation:${conversationId}:context`;

/**
 * The "context" of a conversation is what the model needs for the next answer:
 *   { summary, messages }   summary  = LLM summary of the oldest messages (or null)
 *                           messages = every message after those, as { role, content }
 * It is cached in Redis, so a normal turn reads nothing from Postgres.
 */

export async function createConversation() {
  const { rows } = await query("INSERT INTO conversations DEFAULT VALUES RETURNING id");
  return { id: rows[0].id, summary: null, messages: [] };
}

/** Load a conversation's context: Redis first, Postgres on a cache miss. Null if it doesn't exist. */
export async function getConversationContext(conversationId) {
  const cached = await cacheGet(cacheKey(conversationId));
  if (cached) return { id: conversationId, ...cached };

  const { rows: found } = await query(
    "SELECT summary, summarized_count FROM conversations WHERE id = $1",
    [conversationId],
  );
  if (found.length === 0) return null;

  const { summary, summarized_count } = found[0];
  const { rows: messages } = await query(
    `SELECT role, content FROM messages
      WHERE conversation_id = $1
      ORDER BY id
     OFFSET $2`,
    [conversationId, summarized_count],
  );

  const context = { summary, messages };
  await cacheSet(cacheKey(conversationId), context, CACHE_TTL_SECONDS);
  return { id: conversationId, ...context };
}

/**
 * Save one question + answer. Postgres gets the full record (with sources and confidence);
 * the cached context gets the two new messages appended.
 */
export async function saveTurn(conversation, question, result) {
  await transaction(async (db) => {
    await db.query(
      "INSERT INTO messages (conversation_id, role, content) VALUES ($1, 'user', $2)",
      [conversation.id, question],
    );
    await db.query(
      `INSERT INTO messages (conversation_id, role, content, sources, confidence)
       VALUES ($1, 'assistant', $2, $3, $4)`,
      [conversation.id, result.answer, JSON.stringify(result.sources), result.confidence],
    );
    await db.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [conversation.id]);
  });

  const messages = [
    ...conversation.messages,
    { role: "user", content: question },
    { role: "assistant", content: result.answer },
  ];
  await cacheSet(cacheKey(conversation.id), { summary: conversation.summary, messages }, CACHE_TTL_SECONDS);
}

/** Full history for the UI (e.g. after a page refresh), including sources and confidence. */
export async function getConversationMessages(conversationId) {
  const { rows: found } = await query("SELECT id, created_at FROM conversations WHERE id = $1", [
    conversationId,
  ]);
  if (found.length === 0) return null;

  const { rows } = await query(
    `SELECT id, role, content, sources, confidence, created_at
       FROM messages
      WHERE conversation_id = $1
      ORDER BY id`,
    [conversationId],
  );
  return {
    id: conversationId,
    createdAt: found[0].created_at,
    messages: rows.map((m) => ({
      id: String(m.id),
      role: m.role,
      content: m.content,
      sources: m.sources ?? [],
      confidence: m.confidence,
      createdAt: m.created_at,
    })),
  };
}

/** Called after a summary is written: the cached context is out of date. */
export function forgetCachedContext(conversationId) {
  return cacheDelete(cacheKey(conversationId));
}
