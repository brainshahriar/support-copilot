import fs from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { ingestFile } from "../rag/ingest.js";
import { httpError } from "../middleware/errorHandler.js";

export const DOCUMENTS_DIR = path.resolve(import.meta.dirname, "../../documents");
const MAX_FILE_SIZE_MB = 10;

// The filename becomes the citation ("file.pdf, page 2"), so keep it readable,
// but strip anything that could escape the documents folder (e.g. "../../.env").
function safeFilename(originalName) {
  // multer reports names as latin1; convert so non-English names survive.
  const name = path.basename(Buffer.from(originalName, "latin1").toString("utf8"));
  const cleaned = name
    .replace(/\.pdf$/i, "")
    .replace(/[^\p{L}\p{N}._-]+/gu, "-") // letters, numbers, . _ - only
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 100);
  return `${cleaned || "document"}.pdf`;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: DOCUMENTS_DIR,
    filename: (req, file, cb) => cb(null, safeFilename(file.originalname)),
  }),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const isPdf = file.mimetype === "application/pdf" || /\.pdf$/i.test(file.originalname);
    cb(isPdf ? null : httpError(415, "Only PDF files are allowed."), isPdf);
  },
});

export const ingestRouter = Router();

// POST /api/ingest   multipart/form-data with field "file"   →   { filename, pages, chunks }
// Uploading a file with the same name replaces that document's previous chunks.
ingestRouter.post("/", upload.single("file"), async (req, res) => {
  if (!req.file) throw httpError(400, 'No file uploaded. Send a PDF in a form field named "file".');

  try {
    const result = await ingestFile(req.file.path);
    res.status(201).json(result);
  } catch (err) {
    // Don't keep a file on disk whose chunks never made it into Chroma.
    await fs.unlink(req.file.path).catch(() => {});
    throw err;
  }
});
