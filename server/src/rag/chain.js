import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatPromptTemplate, MessagesPlaceholder } from "@langchain/core/prompts";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { parsePartialJson } from "@langchain/core/output_parsers";
import { getVectorStore } from "./vectorStore.js";
import { retryingStream, withRetry } from "./retry.js";
import { answerSchema, geminiAnswerSchema, NO_ANSWER } from "./answerSchema.js";
import { logger } from "../logger.js";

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
- The conversation history is only for understanding what the user refers to ("it", "that date", "the same person"). Facts must still come from the context below.
{summary}
Context:
{context}`,
  ],
  new MessagesPlaceholder("history"),
  ["human", "{question}"],
]);

function getBaseModel() {
  return new ChatGoogleGenerativeAI({
    apiKey: process.env.GOOGLE_API_KEY,
    model: process.env.GEMINI_CHAT_MODEL,
    temperature: 0, // same question → same answer; no creative variation
    // Hard cap on the length of one answer: bounds the cost of a single request.
    maxOutputTokens: Number(process.env.GEMINI_MAX_OUTPUT_TOKENS) || 2048,
  });
}

// Stop when EITHER the visitor disconnects OR this attempt times out.
const combine = (...signals) => AbortSignal.any(signals.filter(Boolean));

// Tokens are what Gemini bills and rate-limits by, so every answer's usage is logged.
function logUsage(usage, mode) {
  if (!usage) return;
  logger.info(
    { mode, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, totalTokens: usage.total_tokens },
    "LLM usage",
  );
}

// The chat model, constrained to return JSON matching answerSchema.
function getChatModel() {
  return getBaseModel().withConfig({ responseSchema: geminiAnswerSchema });
}

const toLangChainMessage = ({ role, content }) =>
  role === "user" ? new HumanMessage(content) : new AIMessage(content);

/**
 * Turn a follow-up into a question that makes sense on its own, for the vector search only.
 * "and the place?" means nothing to Chroma; "What is the place of birth?" does.
 * The answer step still sees the original question plus the history.
 */
export async function rewriteForSearch(question, { history = [], summary = null } = {}) {
  if (history.length === 0) return question; // first question: nothing to resolve

  const recent = history
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`)
    .join("\n");

  const response = await withRetry(() =>
    getBaseModel().invoke([
      [
        "system",
        `Rewrite the user's latest question so it can be understood without the conversation, for use as a search query.
Replace words like "it", "that", "the same", "and the ...?" with what they refer to.
Do not answer it. If it is already self-contained, return it unchanged. Return only the question.`,
      ],
      [
        "human",
        `${summary ? `Earlier conversation (summary): ${summary}\n\n` : ""}Conversation:\n${recent}\n\nLatest question: ${question}`,
      ],
    ]),
  );
  return response.text.trim() || question;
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

// Steps shared by both answer styles:
//   1. make the question searchable on its own (only matters for follow-ups),
//   2. retrieve the top chunks (same search as Step 5),
//   3. fill the prompt: rules + summary + retrieved context + recent messages + the question.
async function prepare(question, { history = [], summary = null, conversationId } = {}) {
  const searchQuery = await rewriteForSearch(question, { history, summary });
  // A conversation only searches the documents uploaded into it.
  // Without a conversationId (npm run ask) every document is searched.
  const filter = conversationId ? { conversationId } : undefined;
  const docs = await getVectorStore().similaritySearch(searchQuery, TOP_K, filter);
  if (docs.length === 0) return { docs, messages: null, searchQuery };

  const messages = await prompt.formatMessages({
    summary: summary ? `\nSummary of the earlier conversation:\n${summary}\n` : "",
    context: formatContext(docs),
    history: history.map(toLangChainMessage),
    question,
  });
  return { docs, messages, searchQuery };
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
export async function answerQuestion(question, options = {}) {
  return (await answerWithDocs(question, options)).result;
}

/**
 * Same as answerQuestion, but also returns the chunks that were retrieved for the question.
 * The evaluation (npm run eval) uses it to measure retrieval and to judge the answer
 * against exactly the text the model was given.
 * @returns {Promise<{ result: object, docs: import("@langchain/core/documents").Document[] }>}
 */
export async function answerWithDocs(question, { history = [], summary = null, conversationId } = {}) {
  const { docs, messages } = await prepare(question, { history, summary, conversationId });
  if (!messages) return { result: NOT_FOUND, docs };

  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await withRetry((signal) => getChatModel().invoke(messages, { signal }), { label: "gemini-answer" });
    logUsage(response.usage_metadata, "answer");
    const result = validate(response.text, docs);
    if (result) return { result, docs };
    logger.warn({ attempt }, "Model answer failed validation");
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
 * history/summary come from the conversation (Step 11); omit them for a one-off question.
 */
export async function* streamAnswer(question, { signal, history = [], summary = null, conversationId } = {}) {
  const { docs, messages } = await prepare(question, { history, summary, conversationId });
  if (!messages) {
    yield { type: "token", text: NO_ANSWER };
    yield { type: "result", ...NOT_FOUND };
    return;
  }

  let raw = "";
  let sent = 0; // how many characters of "answer" have been yielded so far
  let usage;
  const chunks = retryingStream((attemptSignal) => getChatModel().stream(messages, { signal: combine(signal, attemptSignal) }), { label: "gemini-stream" });
  for await (const chunk of chunks) {
    raw += chunk.text;
    if (chunk.usage_metadata) usage = chunk.usage_metadata;
    const partial = parsePartialJson(raw);
    const answerSoFar = typeof partial?.answer === "string" ? partial.answer : "";
    if (answerSoFar.length > sent) {
      yield { type: "token", text: answerSoFar.slice(sent) };
      sent = answerSoFar.length;
    }
  }

  logUsage(usage, "stream");
  let result = validate(raw, docs);
  if (!result) {
    // One retry without streaming. The client replaces the preview with the final "result".
    logger.warn("Streamed answer failed validation, retrying once");
    const response = await withRetry((attemptSignal) => getChatModel().invoke(messages, { signal: combine(signal, attemptSignal) }), { label: "gemini-answer" });
    result = validate(response.text, docs);
  }
  if (!result) throw invalidAnswerError();

  yield { type: "result", ...result };
}
