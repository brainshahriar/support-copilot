// Search Chroma for the chunks closest in meaning to a question. No chat model involved.
// Usage:
//   npm run search "your question"
//   npm run search "your question" -- --k 8      (return 8 chunks instead of 4)
import "dotenv/config";
import { parseArgs } from "node:util";
import { getVectorStore } from "../src/rag/vectorStore.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { k: { type: "string", default: "4" } },
});

const question = positionals.join(" ").trim();
if (!question) {
  console.error('Usage: npm run search "your question" [-- --k 4]');
  process.exit(1);
}

const k = Number(values.k);

try {
  const vectorStore = getVectorStore();

  // 1. Gemini turns the question into 3,072 numbers (same model as ingestion).
  // 2. Chroma returns the k chunks whose numbers are closest.
  const results = await vectorStore.similaritySearchWithScore(question, k);

  if (results.length === 0) {
    console.log("No chunks found. Ingest a document first: npm run ingest <file.pdf>");
    process.exit(0);
  }

  console.log(`Question: ${question}`);
  console.log(`Top ${results.length} chunks (cosine distance: 0 = same meaning, lower is better)\n`);

  results.forEach(([doc, distance], i) => {
    const { source, page, chunk } = doc.metadata;
    const preview = doc.pageContent.replace(/\s+/g, " ").slice(0, 200);
    console.log(`#${i + 1}  distance ${distance.toFixed(4)}  |  ${source}, page ${page ?? "?"}, chunk ${chunk}`);
    console.log(`    ${preview}${doc.pageContent.length > 200 ? " ..." : ""}\n`);
  });
} catch (err) {
  console.error(`Search failed: ${err.message}`);
  process.exit(1);
}
