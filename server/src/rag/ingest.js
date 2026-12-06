import path from "node:path";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { Document } from "@langchain/core/documents";
import { getVectorStore } from "./vectorStore.js";

// A problem with the uploaded file itself (422): safe to show to the user.
function userError(message) {
  return Object.assign(new Error(message), { status: 422, expose: true });
}

export const DEFAULT_CHUNK_SIZE = 1000;
export const DEFAULT_CHUNK_OVERLAP = 200;

/**
 * Load a PDF, split it into chunks, embed them and store them in Chroma.
 * Re-ingesting the same file replaces its previous chunks instead of duplicating them.
 */
export async function ingestFile(
  filePath,
  { chunkSize = DEFAULT_CHUNK_SIZE, chunkOverlap = DEFAULT_CHUNK_OVERLAP } = {},
) {
  const filename = path.basename(filePath);

  // 1. Load: one Document per PDF page.
  let pages;
  try {
    pages = await new PDFLoader(filePath).load();
  } catch {
    throw userError(`${filename} could not be read. Is it a valid, non-password-protected PDF?`);
  }

  // 2. Split: overlapping chunks, so a sentence cut at a boundary survives in one of them.
  const splitter = new RecursiveCharacterTextSplitter({ chunkSize, chunkOverlap });
  const rawChunks = await splitter.splitDocuments(pages);

  // Chroma metadata must be flat (strings/numbers), so keep only what citations need.
  const chunks = rawChunks
    .filter((chunk) => chunk.pageContent.trim().length > 0)
    .map(
      (chunk, index) =>
        new Document({
          pageContent: chunk.pageContent,
          metadata: {
            source: filename,
            chunk: index,
            ...(chunk.metadata.loc?.pageNumber && { page: chunk.metadata.loc.pageNumber }),
          },
        }),
    );

  if (chunks.length === 0) {
    throw userError(
      `No text could be extracted from ${filename}. It may be a scanned (image-only) PDF.`,
    );
  }

  // 3 + 4. Embed and store. Remove this file's old chunks first so re-ingesting is safe.
  const vectorStore = getVectorStore();
  await vectorStore.ensureCollection();
  await vectorStore.delete({ filter: { source: filename } });
  await vectorStore.addDocuments(chunks, {
    ids: chunks.map((c) => `${filename}::${c.metadata.chunk}`),
  });

  return { filename, pages: pages.length, chunks: chunks.length };
}
