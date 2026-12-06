// Show what is stored in Chroma.
// Usage:
//   npm run inspect                          (summary + first 5 chunks)
//   npm run inspect -- --limit 20            (show more chunks)
//   npm run inspect -- --source my-file.pdf  (only chunks from one file)
//   npm run inspect -- --full                (print each chunk's whole text)
import "dotenv/config";
import { parseArgs } from "node:util";
import { getChromaClient, COLLECTION_NAME } from "../src/rag/vectorStore.js";

const { values } = parseArgs({
  options: {
    limit: { type: "string", default: "5" },
    source: { type: "string" },
    full: { type: "boolean", default: false },
  },
});

const client = getChromaClient();

let collection;
try {
  collection = await client.getCollection({ name: COLLECTION_NAME });
} catch {
  console.log(`Collection "${COLLECTION_NAME}" does not exist yet. Run: npm run ingest <file.pdf>`);
  process.exit(0);
}

// Summary: how many chunks in total, and per file.
const all = await collection.get({ include: ["metadatas"] });
const perFile = {};
for (const m of all.metadatas) perFile[m.source] = (perFile[m.source] ?? 0) + 1;

console.log(`Collection: ${COLLECTION_NAME}`);
console.log(`Total chunks: ${all.ids.length}`);
console.log("Chunks per file:");
for (const [file, count] of Object.entries(perFile)) console.log(`  ${file}: ${count}`);

// Detail: a few records with their text, metadata and the start of their embedding.
const records = await collection.get({
  where: values.source ? { source: values.source } : undefined,
  limit: Number(values.limit),
  include: ["documents", "metadatas", "embeddings"],
});

// Chroma does not return records in a guaranteed order, so sort by file and chunk number.
const rows = records.ids
  .map((id, i) => ({
    id,
    metadata: records.metadatas[i],
    text: records.documents[i],
    embedding: Array.from(records.embeddings[i]),
  }))
  .sort(
    (a, b) =>
      String(a.metadata.source).localeCompare(String(b.metadata.source)) ||
      a.metadata.chunk - b.metadata.chunk,
  );

for (const row of rows) {
  const text = values.full ? row.text : row.text.slice(0, 200) + (row.text.length > 200 ? " ..." : "");
  console.log("\n" + "─".repeat(70));
  console.log(`id:        ${row.id}`);
  console.log(`metadata:  ${JSON.stringify(row.metadata)}`);
  console.log(`length:    ${row.text.length} characters`);
  console.log(
    `embedding: [${row.embedding.slice(0, 5).map((n) => n.toFixed(4)).join(", ")}, ...] (${row.embedding.length} numbers)`,
  );
  console.log(`text:\n${text}`);
}
