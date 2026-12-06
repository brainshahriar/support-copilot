// Ask a question and get a grounded answer with sources.
// Usage: npm run ask "your question"
import "dotenv/config";
import { answerQuestion } from "../src/rag/chain.js";

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error('Usage: npm run ask "your question"');
  process.exit(1);
}

try {
  const started = Date.now();
  const { answer, sources, confidence } = await answerQuestion(question);

  console.log(`\nQuestion: ${question}\n`);
  console.log(`Answer:\n${answer}\n`);
  console.log(`Confidence: ${confidence}\n`);

  if (sources.length > 0) {
    console.log("Sources:");
    for (const { doc, page } of sources) console.log(`  - ${doc}, page ${page ?? "?"}`);
  } else {
    console.log("Sources: none");
  }

  console.log(`\n(${((Date.now() - started) / 1000).toFixed(1)}s)`);
} catch (err) {
  console.error(`Ask failed: ${err.message}`);
  process.exit(1);
}
