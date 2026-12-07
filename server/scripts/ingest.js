// Usage:
//   npm run ingest documents/file.pdf
//   npm run ingest documents/file.pdf -- --chunk-size 500 --chunk-overlap 100
//   npm run ingest documents/file.pdf -- --reset     (delete ALL stored chunks first, every chat's too)
//
// Documents ingested here belong to no chat: `npm run search` and `npm run ask` can find them,
// but the web app only searches documents uploaded into the open chat.
import "dotenv/config";
import { parseArgs } from "node:util";
import { ingestFile, DEFAULT_CHUNK_SIZE, DEFAULT_CHUNK_OVERLAP } from "../src/rag/ingest.js";
import { resetCollection } from "../src/rag/vectorStore.js";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "chunk-size": { type: "string", default: String(DEFAULT_CHUNK_SIZE) },
    "chunk-overlap": { type: "string", default: String(DEFAULT_CHUNK_OVERLAP) },
    reset: { type: "boolean", default: false },
  },
});

const filePath = positionals[0];
if (!filePath) {
  console.error("Usage: npm run ingest <path/to/file.pdf> [-- --chunk-size 1000 --chunk-overlap 200 --reset]");
  process.exit(1);
}

const chunkSize = Number(values["chunk-size"]);
const chunkOverlap = Number(values["chunk-overlap"]);

try {
  if (values.reset) {
    const deleted = await resetCollection();
    console.log(deleted ? "Reset: deleted all stored chunks." : "Reset: nothing to delete.");
  }

  console.log(`Ingesting ${filePath} (chunk size ${chunkSize}, overlap ${chunkOverlap})...`);
  const started = Date.now();
  const result = await ingestFile(filePath, { chunkSize, chunkOverlap });

  console.log(`Loaded ${result.pages} pages`);
  console.log(`Stored ${result.chunks} chunks from ${result.filename}`);
  console.log(`Done in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Ingestion failed: ${err.message}`);
  process.exit(1);
}
