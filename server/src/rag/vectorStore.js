import { ChromaClient } from "chromadb";
import { Chroma } from "@langchain/community/vectorstores/chroma";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { logger } from "../logger.js";

export const COLLECTION_NAME = "support_docs";

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in server/.env`);
  return value;
}

// One Chroma client, built from CHROMA_URL (e.g. http://localhost:8000).
export function getChromaClient() {
  const url = new URL(requireEnv("CHROMA_URL"));
  return new ChromaClient({
    host: url.hostname,
    port: Number(url.port) || (url.protocol === "https:" ? 443 : 8000),
    ssl: url.protocol === "https:",
  });
}

const MAX_RATE_LIMIT_RETRIES = 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Gemini's free tier allows 100 embedding requests per minute, and every chunk
// counts as one request. On a 429, wait as long as Gemini asks ("retry in 26s")
// and try the same batch again.
export async function withRateLimitRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const isRateLimit = err?.status === 429 || /\b429\b/.test(String(err?.message));
      if (!isRateLimit || attempt >= MAX_RATE_LIMIT_RETRIES) throw err;
      const seconds = Number(String(err.message).match(/retry in ([\d.]+)s/i)?.[1] ?? 30);
      logger.warn({ waitSeconds: Math.ceil(seconds), attempt: attempt + 1 }, "Gemini rate limit reached, waiting before retry");
      await sleep((seconds + 1) * 1000);
    }
  }
}

// LangChain's Gemini embeddings swallow a failed batch request and return empty
// vectors in its place, hiding the real error. This version sends batches one
// at a time, waits out rate limits, and throws any other error with its real message.
class StrictGeminiEmbeddings extends GoogleGenerativeAIEmbeddings {
  async _embedDocumentsContent(documents) {
    const vectors = [];
    for (let i = 0; i < documents.length; i += this.maxBatchSize) {
      const batch = documents.slice(i, i + this.maxBatchSize);
      const res = await withRateLimitRetry(() =>
        this.client.batchEmbedContents({
          requests: batch.map((doc) => this._convertToContent(doc)),
        }),
      );
      for (const e of res.embeddings) {
        if (!e.values?.length) throw new Error("Gemini returned an empty embedding");
        vectors.push(e.values);
      }
    }
    return vectors;
  }

  async _embedQueryContent(text) {
    return withRateLimitRetry(() => super._embedQueryContent(text));
  }
}

// The embedding model must be the same for ingestion and for search,
// otherwise question vectors and chunk vectors are not comparable.
export function getEmbeddings() {
  return new StrictGeminiEmbeddings({
    apiKey: requireEnv("GOOGLE_API_KEY"),
    model: requireEnv("GEMINI_EMBEDDING_MODEL"),
  });
}

export function getVectorStore() {
  return new Chroma(getEmbeddings(), {
    index: getChromaClient(),
    collectionName: COLLECTION_NAME,
    // Cosine distance: 0 = same meaning, larger = less related.
    collectionMetadata: { "hnsw:space": "cosine" },
  });
}

// Remove every chunk that belongs to one conversation (when the conversation is deleted).
export async function deleteConversationChunks(conversationId) {
  await getVectorStore().delete({ filter: { conversationId } });
}

// Deletes the whole collection: every document of every conversation.
// Used when re-ingesting with new chunk settings, so old and new chunks never mix.
export async function resetCollection() {
  const client = getChromaClient();
  try {
    await client.deleteCollection({ name: COLLECTION_NAME });
    return true;
  } catch (err) {
    if (err?.name === "ChromaNotFoundError" || /not found|does not exist/i.test(String(err))) {
      return false;
    }
    throw err;
  }
}
