// Evaluate the RAG pipeline against a fixed set of questions with known answers.
//
//   npm run eval                       ingest eval/documents, run all questions, write eval/results.json
//   npm run eval -- --skip-ingest      reuse the documents already ingested by a previous run
//   npm run eval -- --category lookup  only one category (lookup, paraphrase, multi-fact, aggregate, unanswerable, adversarial)
//   npm run eval -- --limit 5          only the first 5 questions (quick check)
//
// What it measures (see the summary it prints):
//   Retrieval hit rate : was the right source / the right text among the chunks the search returned?  (tests the SEARCH)
//   Answer correctness : does the answer contain the expected text?                                     (tests the ANSWER)
//   Citation accuracy  : does the answer cite the right document?
//   Groundedness       : an LLM judge checks every claim in the answer against the retrieved text       (tests HALLUCINATION)
//   Decline rate       : for questions the documents cannot answer, did it say "I don't know"?
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { answerWithDocs, NO_ANSWER, TOP_K } from "../src/rag/chain.js";
import { DEFAULT_CHUNK_OVERLAP, DEFAULT_CHUNK_SIZE, ingestFile } from "../src/rag/ingest.js";
import { isRetryable } from "../src/rag/retry.js";
import { getVectorStore } from "../src/rag/vectorStore.js";

const EVAL_SCOPE = "eval"; // eval chunks carry this conversationId, so no chat in the app can see them
const DOCS_DIR = path.resolve(import.meta.dirname, "documents");
const QUESTIONS_FILE = path.resolve(import.meta.dirname, "questions.json");
const RESULTS_FILE = path.resolve(import.meta.dirname, "results.json");

const { values: args } = parseArgs({
  options: {
    "skip-ingest": { type: "boolean", default: false },
    category: { type: "string" },
    limit: { type: "string" },
  },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A full run makes ~90 Gemini calls. If the free tier's per-minute quota is hit, wait it out
// (the app's own retry gives up quickly on purpose; an evaluation can afford to be patient).
async function patient(fn) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRetryable(err) || attempt >= 4) throw err;
      console.log(`   … Gemini is busy, waiting ${attempt * 20}s and retrying`);
      await sleep(attempt * 20_000);
    }
  }
}

// ── matching ────────────────────────────────────────────────────────────────
const normalize = (text) =>
  String(text).toLowerCase().replace(/[*_`"“”']/g, "").replace(/\s+/g, " ").trim();
const containsAll = (text, expected) => [].concat(expected).every((e) => normalize(text).includes(normalize(e)));
const round = (n) => Math.round(n * 1000) / 10; // 0.8666 → 86.7 (percent)
const percent = (hits, total) => (total === 0 ? null : round(hits / total));

// ── groundedness judge ──────────────────────────────────────────────────────
// A second model call that is only allowed to ask: "is every claim in this answer supported by the text?"
const judgeModel = new ChatGoogleGenerativeAI({
  apiKey: process.env.GOOGLE_API_KEY,
  model: process.env.GEMINI_JUDGE_MODEL || process.env.GEMINI_CHAT_MODEL,
  temperature: 0,
}).withConfig({
  responseSchema: {
    type: "object",
    properties: {
      grounded: { type: "boolean", description: "true only if EVERY factual claim in the answer is supported by the context" },
      unsupportedClaims: { type: "string", description: "The claims that are not supported, or an empty string" },
    },
    required: ["grounded", "unsupportedClaims"],
    propertyOrdering: ["grounded", "unsupportedClaims"],
  },
});

async function judgeGroundedness(answer, docs) {
  const context = docs.map((d, i) => `[${i + 1}] ${d.pageContent}`).join("\n\n");
  const response = await patient(() =>
    judgeModel.invoke([
      [
        "system",
        "You are a strict fact-checker. Decide whether the ANSWER is fully supported by the CONTEXT. Use only the context; ignore anything you know yourself. If the answer states anything the context does not say, it is not grounded.",
      ],
      ["human", `CONTEXT:\n${context}\n\nANSWER:\n${answer}`],
    ]),
  );
  return JSON.parse(response.text);
}

// ── setup ───────────────────────────────────────────────────────────────────
async function ingestEvalDocuments() {
  const store = getVectorStore();
  await store.ensureCollection();
  await store.delete({ filter: { conversationId: EVAL_SCOPE } }); // start from a clean slate
  const files = (await fs.readdir(DOCS_DIR)).filter((f) => !f.startsWith("."));
  for (const file of files) {
    const info = await patient(() => ingestFile(path.join(DOCS_DIR, file), { conversationId: EVAL_SCOPE }));
    console.log(`   ingested ${file.padEnd(26)} ${String(info.chunks).padStart(2)} chunks`);
  }
}

// ── one question ────────────────────────────────────────────────────────────
async function evaluate(q) {
  const started = Date.now();
  const { result, docs } = await patient(() => answerWithDocs(q.question, { conversationId: EVAL_SCOPE }));
  const latencyMs = Date.now() - started;

  const declined = result.answer.includes(NO_ANSWER);
  const retrieved = docs.map((d) => ({ source: d.metadata.source, page: d.metadata.page ?? null, chunk: d.metadata.chunk }));
  const base = { id: q.id, category: q.category, question: q.question, answer: result.answer, confidence: result.confidence, sources: result.sources, retrieved, declined, latencyMs };

  if (q.answerable === false) return { ...base, answerable: false, passed: declined };

  const fromExpected = docs.filter((d) => d.metadata.source === q.expectedSource);
  const sourceHit = fromExpected.length > 0;
  const chunkHit = containsAll(fromExpected.map((d) => d.pageContent).join("\n"), q.expectedAnswerContains);
  const correct = !declined && containsAll(result.answer, q.expectedAnswerContains);
  const citationOk = result.sources.some((s) => s.doc === q.expectedSource);

  // Groundedness is only meaningful for answers that assert something.
  const grounding = declined ? null : await judgeGroundedness(result.answer, docs);

  return {
    ...base, answerable: true, expectedSource: q.expectedSource, expectedAnswerContains: q.expectedAnswerContains,
    sourceHit, chunkHit, correct, citationOk,
    grounded: grounding?.grounded ?? null, unsupportedClaims: grounding?.unsupportedClaims || null,
    passed: correct,
  };
}

// ── summary ─────────────────────────────────────────────────────────────────
function summarize(results) {
  const answerable = results.filter((r) => r.answerable);
  const unanswerable = results.filter((r) => !r.answerable);
  const judged = answerable.filter((r) => r.grounded !== null);
  const correct = answerable.filter((r) => r.correct);
  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);

  return {
    questions: results.length,
    answerable: answerable.length,
    unanswerable: unanswerable.length,
    retrievalSourceHitRate: percent(answerable.filter((r) => r.sourceHit).length, answerable.length),
    retrievalChunkHitRate: percent(answerable.filter((r) => r.chunkHit).length, answerable.length),
    answerCorrectness: percent(correct.length, answerable.length),
    citationAccuracy: percent(correct.filter((r) => r.citationOk).length, correct.length),
    groundedness: percent(judged.filter((r) => r.grounded).length, judged.length),
    correctDeclineRate: percent(unanswerable.filter((r) => r.declined).length, unanswerable.length),
    overallAccuracy: percent(results.filter((r) => r.passed).length, results.length),
    latencyMs: { average: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length), p95: latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)] },
  };
}

function byCategory(results) {
  const out = {};
  for (const r of results) {
    out[r.category] ??= { questions: 0, passed: 0 };
    out[r.category].questions++;
    if (r.passed) out[r.category].passed++;
  }
  for (const c of Object.values(out)) c.accuracy = percent(c.passed, c.questions);
  return out;
}

// ── main ────────────────────────────────────────────────────────────────────
let questions = JSON.parse(await fs.readFile(QUESTIONS_FILE, "utf8"));
if (args.category) questions = questions.filter((q) => q.category === args.category);
if (args.limit) questions = questions.slice(0, Number(args.limit));
if (questions.length === 0) {
  console.error("No questions selected.");
  process.exit(1);
}

console.log(`Model: ${process.env.GEMINI_CHAT_MODEL} | embeddings: ${process.env.GEMINI_EMBEDDING_MODEL} | top-k: ${TOP_K}\n`);

if (args["skip-ingest"]) {
  console.log("Skipping ingestion (using documents from a previous run).\n");
} else {
  console.log("Ingesting evaluation documents...");
  await ingestEvalDocuments();
  console.log();
}

console.log(`Running ${questions.length} questions...\n`);
const results = [];
for (const q of questions) {
  let r;
  try {
    r = await evaluate(q);
  } catch (err) {
    r = { id: q.id, category: q.category, question: q.question, answerable: q.answerable !== false, passed: false, error: err.message.slice(0, 200), latencyMs: 0 };
  }
  results.push(r);
  const mark = r.passed ? "PASS" : "FAIL";
  const detail = r.error ? `ERROR ${r.error}` : r.answer.replace(/\s+/g, " ").slice(0, 70);
  console.log(`${mark}  #${String(q.id).padStart(2)} ${q.category.padEnd(12)} ${q.question.slice(0, 52).padEnd(52)} → ${detail}`);
}

const summary = summarize(results);
const categories = byCategory(results);
const fmt = (v) => (v === null ? "n/a" : `${v}%`);

console.log("\n══════════════ EVALUATION SUMMARY ══════════════");
console.table({
  "Retrieval hit rate (right source in top-k)": { result: fmt(summary.retrievalSourceHitRate), of: `${summary.answerable} answerable` },
  "Retrieval hit rate (answer text in top-k)": { result: fmt(summary.retrievalChunkHitRate), of: `${summary.answerable} answerable` },
  "Answer correctness": { result: fmt(summary.answerCorrectness), of: `${summary.answerable} answerable` },
  "Citation accuracy (of correct answers)": { result: fmt(summary.citationAccuracy), of: "correct answers" },
  "Groundedness (LLM judge)": { result: fmt(summary.groundedness), of: "answers that assert something" },
  "Correct 'I don't know'": { result: fmt(summary.correctDeclineRate), of: `${summary.unanswerable} unanswerable` },
  "Overall accuracy": { result: fmt(summary.overallAccuracy), of: `${summary.questions} questions` },
});
console.log(`Latency per question: average ${summary.latencyMs.average} ms, p95 ${summary.latencyMs.p95} ms\n`);
console.table(Object.fromEntries(Object.entries(categories).map(([c, v]) => [c, { passed: `${v.passed}/${v.questions}`, accuracy: fmt(v.accuracy) }])));

const failures = results.filter((r) => !r.passed);
if (failures.length > 0) {
  console.log("\nFailed questions:");
  for (const f of failures) {
    const why = f.error ? "error" : f.answerable ? (f.chunkHit ? "retrieved the right text but the answer was wrong" : f.sourceHit ? "right document, wrong chunk" : "search missed the right document") : "answered instead of declining";
    console.log(`  #${f.id} ${f.question}\n      ${why}: ${(f.answer ?? f.error ?? "").replace(/\s+/g, " ").slice(0, 120)}`);
  }
}

await fs.writeFile(
  RESULTS_FILE,
  JSON.stringify(
    {
      runAt: new Date().toISOString(),
      config: {
        chatModel: process.env.GEMINI_CHAT_MODEL,
        embeddingModel: process.env.GEMINI_EMBEDDING_MODEL,
        judgeModel: process.env.GEMINI_JUDGE_MODEL || process.env.GEMINI_CHAT_MODEL,
        topK: TOP_K, chunkSize: DEFAULT_CHUNK_SIZE, chunkOverlap: DEFAULT_CHUNK_OVERLAP,
      },
      summary,
      byCategory: categories,
      results,
    },
    null,
    2,
  ) + "\n",
);
console.log(`\nWrote ${path.relative(process.cwd(), RESULTS_FILE)}`);
