import multer from "multer";
import { ZodError } from "zod";

/**
 * An error that is safe to show to the client as-is (e.g. "Only PDF files are allowed").
 * Any other error is logged on the server and the client only gets a generic message,
 * so stack traces, internal URLs and keys never leak.
 */
export function httpError(status, message) {
  return Object.assign(new Error(message), { status, expose: true });
}

const UPLOAD_ERRORS = {
  LIMIT_FILE_SIZE: [413, "File is too large."],
  LIMIT_FILE_COUNT: [400, "Upload one file at a time."],
  LIMIT_UNEXPECTED_FILE: [400, 'Send the file in a form field named "file".'],
};

function isRateLimit(err) {
  return err?.status === 429 || /\b429\b|quota/i.test(String(err?.message));
}

function isChromaDown(err) {
  return /ECONNREFUSED|ChromaConnectionError|Failed to connect to chromadb|fetch failed/i.test(
    `${err?.name} ${err?.message} ${err?.cause?.code ?? ""}`,
  );
}

// Unknown routes → JSON 404 instead of Express's default HTML page.
export function notFound(req, res) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
}

// Express recognises error middleware by its 4 parameters, so `next` must stay.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  // 400: request body failed validation (Zod).
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: "Invalid request",
      details: err.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })),
    });
  }

  // 400/413: upload problems reported by multer.
  if (err instanceof multer.MulterError) {
    const [status, message] = UPLOAD_ERRORS[err.code] ?? [400, "Upload failed."];
    return res.status(status).json({ error: message });
  }

  // 4xx errors we created on purpose, plus Express's own (e.g. malformed JSON → 400).
  if (err.expose && err.status >= 400 && err.status < 500) {
    const message = err.type === "entity.parse.failed" ? "Malformed JSON body." : err.message;
    return res.status(err.status).json({ error: message });
  }

  // Everything below is a server-side problem: log the details, send a safe message.
  console.error(`[${req.method} ${req.path}]`, err);

  if (isRateLimit(err)) {
    res.set("Retry-After", "60");
    return res
      .status(503)
      .json({ error: "The AI service is busy right now. Please try again in a minute." });
  }

  if (isChromaDown(err)) {
    return res.status(503).json({ error: "The document database is unavailable. Is Chroma running?" });
  }

  return res.status(500).json({ error: "Something went wrong. Please try again." });
}
