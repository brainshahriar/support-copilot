import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { ingestFile } from "../rag/ingest.js";
import { SUPPORTED_EXTENSIONS, extensionOf, isSupported } from "../rag/loaders.js";
import { httpError } from "../middleware/errorHandler.js";
import { conversationExists, createConversation, recordDocument } from "../conversations/store.js";

// Uploaded files are kept per conversation: documents/<conversationId>/<filename>
export const DOCUMENTS_DIR = path.resolve(import.meta.dirname, "../../documents");
const UPLOAD_TMP_DIR = path.join(DOCUMENTS_DIR, ".uploads");
const MAX_FILE_SIZE_MB = 10;

await fs.mkdir(UPLOAD_TMP_DIR, { recursive: true });

// The filename becomes the citation ("file.pdf, page 2"), so keep it readable,
// but strip anything that could escape the documents folder (e.g. "../../.env").
function safeFilename(originalName) {
  // multer reports names as latin1; convert so non-English names survive.
  const name = path.basename(Buffer.from(originalName, "latin1").toString("utf8"));
  const ext = extensionOf(name);
  const cleaned = path
    .basename(name, path.extname(name))
    .replace(/[^\p{L}\p{N}._-]+/gu, "-") // letters, numbers, . _ - only
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 100);
  return `${cleaned || "document"}${ext}`;
}

// The file arrives before we know which conversation it belongs to (multer saves it while
// the form is still being read), so it lands under a random temporary name first.
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_TMP_DIR,
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}${extensionOf(file.originalname)}`),
  }),
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    // Judged by extension: browsers report inconsistent MIME types for .md and .csv.
    const ok = isSupported(file.originalname);
    cb(ok ? null : httpError(415, `Unsupported file type. Allowed: ${SUPPORTED_EXTENSIONS.join(", ")}.`), ok);
  },
});

const uploadSchema = z.object({
  // Omit to start a new conversation with this document.
  conversationId: z.uuid({ error: "conversationId must be a UUID" }).optional(),
});

export const ingestRouter = Router();

// POST /api/ingest   multipart/form-data: file (PDF, DOCX, TXT, MD or CSV), conversationId (optional)
//   →   { conversationId, filename, pages, chunks }
// The document is only searchable inside that conversation.
// Uploading a file with the same name to the same conversation replaces it.
ingestRouter.post("/", upload.single("file"), async (req, res) => {
  if (!req.file) throw httpError(400, 'No file uploaded. Send a file in a form field named "file".');
  const tmpPath = req.file.path;

  try {
    const { conversationId } = uploadSchema.parse(req.body ?? {});
    let id = conversationId;
    if (id && !(await conversationExists(id))) throw httpError(404, "Conversation not found. Start a new chat.");
    if (!id) id = (await createConversation()).id;

    // Move the file to its final place: documents/<conversationId>/<filename>
    const dir = path.join(DOCUMENTS_DIR, id);
    await fs.mkdir(dir, { recursive: true });
    const finalPath = path.join(dir, safeFilename(req.file.originalname));
    await fs.rename(tmpPath, finalPath);

    let result;
    try {
      result = await ingestFile(finalPath, { conversationId: id });
    } catch (err) {
      // Don't keep a file on disk whose chunks never made it into Chroma.
      await fs.unlink(finalPath).catch(() => {});
      throw err;
    }

    await recordDocument(id, result);
    res.status(201).json({ conversationId: id, ...result });
  } finally {
    await fs.unlink(tmpPath).catch(() => {}); // only exists if we failed before moving it
  }
});
