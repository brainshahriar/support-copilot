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

/**
 * Decide what the client may see for an error: { status, body, retryAfter? }.
 * Server-side problems (status >= 500) get a safe generic message; the caller logs the details.
 * Shared by the JSON error handler below and the streaming route (which sends it as an SSE event).
 */
export function toClientError(err) {
  // 400: request body failed validation (Zod).
  if (err instanceof ZodError) {
    return {
      status: 400,
      body: {
        error: "Invalid request",
        details: err.issues.map((i) => ({ field: i.path.join(".") || "body", message: i.message })),
      },
    };
  }

  // 400/413: upload problems reported by multer.
  if (err instanceof multer.MulterError) {
    const [status, message] = UPLOAD_ERRORS[err.code] ?? [400, "Upload failed."];
    return { status, body: { error: message } };
  }

  // Rate limits (429 per visitor, 503 for the site's daily cap): tell the client how long to wait.
  if (err.retryAfter) {
    return { status: err.status, retryAfter: err.retryAfter, body: { error: err.message, retryAfter: err.retryAfter } };
  }

  // 4xx errors we created on purpose, plus Express's own (e.g. malformed JSON → 400).
  if (err.expose && err.status >= 400 && err.status < 500) {
    const message = err.type === "entity.parse.failed" ? "Malformed JSON body." : err.message;
    return { status: err.status, body: { error: message } };
  }

  // 502: the AI answered, but not in the required format (after one retry).
  if (err.status === 502) {
    return { status: 502, body: { error: "The AI returned an unexpected answer. Please try again." } };
  }

  if (isRateLimit(err)) {
    return {
      status: 503,
      retryAfter: 60,
      body: { error: "The AI service is busy right now. Please try again in a minute." },
    };
  }

  // Checked before Chroma: both show up as "connection refused".
  if (err.service === "postgres") {
    return { status: 503, body: { error: "The chat history database is unavailable. Is Postgres running?" } };
  }

  if (isChromaDown(err)) {
    return { status: 503, body: { error: "The document database is unavailable. Is Chroma running?" } };
  }

  return { status: 500, body: { error: "Something went wrong. Please try again." } };
}

// Express recognises error middleware by its 4 parameters, so `next` must stay.
// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  const { status, body, retryAfter } = toClientError(err);

  // Server-side problems: keep the full details in the server log only.
  if (status >= 500 && !err.retryAfter) req.log.error({ err }, "Request failed");

  if (retryAfter) res.set("Retry-After", String(retryAfter));
  // 5xx: include the request id, so a user report ("it said something went wrong") can be
  // matched to its log entry: grep <requestId> logs/current.log
  res.status(status).json(status >= 500 && !err.retryAfter ? { ...body, requestId: req.id } : body);
}
