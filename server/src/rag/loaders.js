import fs from "node:fs/promises";
import path from "node:path";
import { PDFLoader } from "@langchain/community/document_loaders/fs/pdf";
import { Document } from "@langchain/core/documents";
import { parse as parseCsv } from "csv-parse/sync";
import mammoth from "mammoth";

// The only file-type-specific part of the pipeline. Each loader turns a file into plain text
// (as LangChain Documents). Splitting, embedding and storing work the same for every type.

const MAX_TEXT_CHARS = 2_000_000; // guards against a small file that unpacks into something huge
const MAX_CSV_ROWS = 5000; // every ~5 rows is a chunk, and every chunk is one embedding request

// A problem with the uploaded file itself (422): safe to show to the user.
function userError(message) {
  return Object.assign(new Error(message), { status: 422, expose: true });
}

function checkSize(text, filename) {
  if (text.length > MAX_TEXT_CHARS) {
    throw userError(`${filename} contains too much text (limit: ${MAX_TEXT_CHARS.toLocaleString("en")} characters).`);
  }
  return text;
}

const decodeText = async (filePath) => (await fs.readFile(filePath)).toString("utf8").replace(/^﻿/, ""); // drop BOM

async function loadPdf(filePath, filename) {
  try {
    // One Document per page; the page number ends up in the citation.
    const pages = await new PDFLoader(filePath).load();
    return pages.map(
      (p) => new Document({ pageContent: p.pageContent, metadata: { page: p.metadata.loc?.pageNumber } }),
    );
  } catch {
    throw userError(`${filename} could not be read. Is it a valid, non-password-protected PDF?`);
  }
}

async function loadPlainText(filePath, filename) {
  const text = checkSize(await decodeText(filePath), filename);
  return [new Document({ pageContent: text, metadata: {} })];
}

async function loadDocx(filePath, filename) {
  try {
    const { value } = await mammoth.extractRawText({ path: filePath });
    return [new Document({ pageContent: checkSize(value, filename), metadata: {} })];
  } catch (err) {
    if (err.expose) throw err;
    throw userError(`${filename} could not be read. Is it a valid .docx file? (The old .doc format is not supported.)`);
  }
}

// A table row on its own is meaningless ("22 | Dhaka | 5000"), and chunks are cut at arbitrary
// points. So every row becomes one self-contained line with its column names:
//   "Name: Rahim; City: Dhaka; Amount: 5000"
async function loadCsv(filePath, filename) {
  let rows;
  try {
    rows = parseCsv(await decodeText(filePath), {
      columns: true, // first row = column names
      skip_empty_lines: true,
      relax_column_count: true,
      trim: true,
    });
  } catch {
    throw userError(`${filename} could not be read as CSV. Check that the first row holds the column names.`);
  }
  if (rows.length > MAX_CSV_ROWS) {
    throw userError(`${filename} has ${rows.length.toLocaleString("en")} rows; the limit is ${MAX_CSV_ROWS.toLocaleString("en")}.`);
  }

  const lines = rows
    .map((row) =>
      Object.entries(row)
        .filter(([, value]) => value !== "" && value != null)
        .map(([column, value]) => `${column}: ${value}`)
        .join("; "),
    )
    .filter(Boolean);
  return [new Document({ pageContent: checkSize(lines.join("\n"), filename), metadata: {} })];
}

// extension → loader. The upload route and the Upload button's file picker read this list.
export const SUPPORTED_TYPES = {
  ".pdf": { label: "PDF", load: loadPdf },
  ".docx": { label: "Word (.docx)", load: loadDocx },
  ".txt": { label: "text", load: loadPlainText },
  ".md": { label: "Markdown", load: loadPlainText },
  ".csv": { label: "CSV", load: loadCsv },
};

export const SUPPORTED_EXTENSIONS = Object.keys(SUPPORTED_TYPES);
export const extensionOf = (filename) => path.extname(filename).toLowerCase();
export const isSupported = (filename) => extensionOf(filename) in SUPPORTED_TYPES;

/** Read any supported file into Documents (plain text). `metadata.page` is set for PDFs only. */
export function loadFile(filePath) {
  const filename = path.basename(filePath);
  const type = SUPPORTED_TYPES[extensionOf(filename)];
  if (!type) throw userError(`Unsupported file type. Allowed: ${SUPPORTED_EXTENSIONS.join(", ")}.`);
  return type.load(filePath, filename);
}
