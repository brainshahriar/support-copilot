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
    documents: await listDocuments(conversationId),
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

export async function conversationExists(conversationId) {
  const { rowCount } = await query("SELECT 1 FROM conversations WHERE id = $1", [conversationId]);
  return rowCount === 1;
}

/** Remember that a PDF belongs to a conversation. Re-uploading the same filename updates it. */
export async function recordDocument(conversationId, { filename, pages, chunks }) {
  await transaction(async (db) => {
    await db.query(
      `INSERT INTO documents (conversation_id, filename, pages, chunks)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (conversation_id, filename)
       DO UPDATE SET pages = EXCLUDED.pages, chunks = EXCLUDED.chunks, created_at = now()`,
      [conversationId, filename, pages, chunks],
    );
    await db.query("UPDATE conversations SET updated_at = now() WHERE id = $1", [conversationId]);
  });
}

export async function listDocuments(conversationId) {
  const { rows } = await query(
    `SELECT filename, pages, chunks, created_at AS "createdAt"
       FROM documents
      WHERE conversation_id = $1
      ORDER BY id`,
    [conversationId],
  );
  return rows;
}

/**
 * Conversations for the sidebar, most recently active first.
 * Title = the first question, or the first uploaded file if nothing was asked yet.
 * Empty conversations (e.g. a first question that failed) are left out.
 */
export async function listConversations(limit = 50) {
  const { rows } = await query(
    `SELECT c.id,
            c.updated_at AS "updatedAt",
            COALESCE(
              (SELECT content FROM messages m
                WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.id LIMIT 1),
              (SELECT filename FROM documents d WHERE d.conversation_id = c.id ORDER BY d.id LIMIT 1)
            ) AS title,
            (SELECT count(*) FROM messages m WHERE m.conversation_id = c.id)::int AS "messageCount",
            (SELECT count(*) FROM documents d WHERE d.conversation_id = c.id)::int AS "documentCount"
       FROM conversations c
      WHERE EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
         OR EXISTS (SELECT 1 FROM documents d WHERE d.conversation_id = c.id)
      ORDER BY c.updated_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

/** Delete a conversation's rows (messages and documents go with it: ON DELETE CASCADE) and its cache. */
export async function deleteConversation(conversationId) {
  const { rowCount } = await query("DELETE FROM conversations WHERE id = $1", [conversationId]);
  await cacheDelete(cacheKey(conversationId));
  return rowCount === 1;
}
