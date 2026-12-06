import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatPromptTemplate } from "@langchain/core/prompts";
import { parsePartialJson } from "@langchain/core/output_parsers";
import { getVectorStore, withRateLimitRetry } from "./vectorStore.js";
import { answerSchema, geminiAnswerSchema, NO_ANSWER } from "./answerSchema.js";

export { NO_ANSWER };
export const TOP_K = 4;

// The grounding instruction: answer only from the retrieved context.
// Without it the model falls back on its training data and invents answers
// that are not in the user's documents.
const prompt = ChatPromptTemplate.fromMessages([
  [
    "system",
    `You are a support assistant that answers questions using ONLY the context below.

Rules:
- Use only facts stated in the context. Never use outside or general knowledge.
- If the context does not contain the answer, set answer to exactly: "${NO_ANSWER}", sources to [] and confidence to "low".
- Never invent, guess or assume information.
- Answer concisely.
- In sources, list only the passages you actually used, copying the document name and page exactly from the passage labels.

Context:
{context}`,
  ],
  ["human", "{question}"],
]);

// The chat model, constrained to return JSON matching answerSchema.
function getChatModel() {
  return new ChatGoogleGenerativeAI({
    apiKey: process.env.GOOGLE_API_KEY,
    model: process.env.GEMINI_CHAT_MODEL,
    temperature: 0, // same question → same answer; no creative variation
  }).withConfig({ responseSchema: geminiAnswerSchema });
}

// Label each chunk with where it came from, so the model can cite it.
function formatContext(docs) {
  return docs
    .map((doc, i) => {
      const { source, page } = doc.metadata;
      return `[${i + 1}] (${source}, page ${page ?? "?"})\n${doc.pageContent}`;
    })
    .join("\n\n---\n\n");
}

// Steps shared by both answer styles: retrieve the top chunks (same search as Step 5),
// then fill the prompt with the system rules, the retrieved context and the question.
async function prepare(question) {
  const docs = await getVectorStore().similaritySearch(question, TOP_K);
  if (docs.length === 0) return { docs, messages: null };

  const messages = await prompt.formatMessages({
    context: formatContext(docs),
    question,
  });
  return { docs, messages };
}

const NOT_FOUND = { answer: NO_ANSWER, sources: [], confidence: "low" };

/**
 * Parse and validate the model's JSON against answerSchema. Returns null if it doesn't match.
 * Also drops any source that was not among the retrieved chunks: the model may only cite
 * what it was actually shown, so a made-up citation can never reach the user.
 */
function validate(rawText, docs) {
  let json;
  try {
    json = JSON.parse(rawText);
  } catch {
    return null;
  }
  const parsed = answerSchema.safeParse(json);
  if (!parsed.success) return null;

  const { answer, confidence } = parsed.data;
  if (answer.includes(NO_ANSWER)) return NOT_FOUND;

  const retrieved = new Set(docs.map((d) => `${d.metadata.source}::${d.metadata.page ?? null}`));
  const seen = new Set();
  const sources = parsed.data.sources.filter(({ doc, page }) => {
    const key = `${doc}::${page}`;
    if (!retrieved.has(key) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { answer, sources, confidence };
}

function invalidAnswerError() {
  return Object.assign(new Error("The AI returned an answer in an unexpected format."), { status: 502 });
}

/**
 * Retrieve the most relevant chunks and ask the chat model to answer from them only.
 * Waits for the complete answer. Used by POST /api/chat and `npm run ask`.
 * If the JSON fails validation, ask once more; if that fails too, throw.
 * @returns {Promise<{ answer: string, sources: { doc: string, page: number|null }[], confidence: "high"|"medium"|"low" }>}
 */
export async function answerQuestion(question) {
  const { docs, messages } = await prepare(question);
  if (!messages) return NOT_FOUND;

  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await withRateLimitRetry(() => getChatModel().invoke(messages));
    const result = validate(response.text, docs);
    if (result) return result;
    console.warn(`[chain] answer failed validation (attempt ${attempt} of 2)`);
  }
  throw invalidAnswerError();
}

/**
 * Same as answerQuestion, but streams the answer text while the model writes it.
 * Used by POST /api/chat/stream.
 *
 * The model writes JSON: {"answer": "...", "sources": [...], "confidence": "..."}.
 * While it arrives, the unfinished JSON is parsed and only the new part of "answer" is yielded,
 * so the user still sees the text appear live.
 *
 * Yields { type: "token", text } many times (a live preview), then one
 * { type: "result", answer, sources, confidence }: the validated, final answer.
 * Pass an AbortSignal to stop generation (e.g. when the browser disconnects).
 */
export async function* streamAnswer(question, { signal } = {}) {
  const { docs, messages } = await prepare(question);
  if (!messages) {
    yield { type: "token", text: NO_ANSWER };
    yield { type: "result", ...NOT_FOUND };
    return;
  }

  let raw = "";
  let sent = 0; // how many characters of "answer" have been yielded so far
  const stream = await getChatModel().stream(messages, { signal });
  for await (const chunk of stream) {
    raw += chunk.text;
    const partial = parsePartialJson(raw);
    const answerSoFar = typeof partial?.answer === "string" ? partial.answer : "";
    if (answerSoFar.length > sent) {
      yield { type: "token", text: answerSoFar.slice(sent) };
      sent = answerSoFar.length;
    }
  }

  let result = validate(raw, docs);
  if (!result) {
    // One retry without streaming. The client replaces the preview with the final "result".
    console.warn("[chain] streamed answer failed validation, retrying once");
    const response = await withRateLimitRetry(() => getChatModel().invoke(messages, { signal }));
    result = validate(response.text, docs);
  }
  if (!result) throw invalidAnswerError();

  yield { type: "result", ...result };
}
