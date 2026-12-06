import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { getVectorStore, withRateLimitRetry } from "./vectorStore.js";

export const TOP_K = 4;
export const NO_ANSWER = "I don't know based on the provided documents.";

// The grounding instruction: answer only from the retrieved context.
// Without it the model falls back on its training data and invents answers
// that are not in the user's documents.
const prompt = ChatPromptTemplate.fromMessages([
  [
    "system",
    `You are a support assistant that answers questions using ONLY the context below.

Rules:
- Use only facts stated in the context. Never use outside or general knowledge.
- If the context does not contain the answer, reply exactly: "${NO_ANSWER}"
- Never invent, guess or assume information.
- Answer concisely.

Context:
{context}`,
  ],
  ["human", "{question}"],
]);

function getChatModel() {
  return new ChatGoogleGenerativeAI({
    apiKey: process.env.GOOGLE_API_KEY,
    model: process.env.GEMINI_CHAT_MODEL,
    temperature: 0, // same question → same answer; no creative variation
  });
}

// Label each chunk with where it came from, so the model sees the source too.
function formatContext(docs) {
  return docs
    .map((doc, i) => {
      const { source, page } = doc.metadata;
      return `[${i + 1}] (${source}, page ${page ?? "?"})\n${doc.pageContent}`;
    })
    .join("\n\n---\n\n");
}

// One entry per (document, page), in retrieval order.
function toSources(docs) {
  const seen = new Set();
  const sources = [];
  for (const { metadata } of docs) {
    const key = `${metadata.source}::${metadata.page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sources.push({ doc: metadata.source, page: metadata.page ?? null });
  }
  return sources;
}

/**
 * Retrieve the most relevant chunks and ask the chat model to answer from them only.
 * @returns {Promise<{ answer: string, sources: { doc: string, page: number|null }[] }>}
 */
export async function answerQuestion(question) {
  // 1 + 2. Retrieve the top chunks (same search as Step 5).
  const docs = await getVectorStore().similaritySearch(question, TOP_K);
  if (docs.length === 0) return { answer: NO_ANSWER, sources: [] };

  // 3. Fill the prompt: system rules + retrieved context + the user's question.
  const messages = await prompt.formatMessages({
    context: formatContext(docs),
    question,
  });

  // 4. Ask the chat model.
  const response = await withRateLimitRetry(() => getChatModel().invoke(messages));
  const answer = response.text.trim();

  // 5. No sources when the model declined: citing chunks it did not use would be misleading.
  const declined = answer.includes(NO_ANSWER);
  return { answer, sources: declined ? [] : toSources(docs) };
}
