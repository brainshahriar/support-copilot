import "dotenv/config";
import crypto from "node:crypto";
import express from "express";
import cors from "cors";
import { pinoHttp } from "pino-http";
import { logger } from "./logger.js";
import { chatRouter } from "./routes/chat.js";
import { ingestRouter } from "./routes/ingest.js";
import { conversationsRouter } from "./routes/conversations.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { initDatabase } from "./db/postgres.js";
import { initCache } from "./db/redis.js";
import { chatLimit, generalLimit, uploadLimit } from "./middleware/rateLimit.js";

const app = express();

// Only the frontend may call this API from a browser.
// CORS_ORIGIN can list several origins, comma-separated.
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim());

// Behind a load balancer or proxy (AWS ALB, nginx), req.ip would be the proxy's address and every
// visitor would share one rate limit. Set TRUST_PROXY=1 (number of proxies in front) when deployed.
if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

// Expose these headers to the browser (by default it can only read a few basic ones).
app.use(cors({ origin: allowedOrigins, exposedHeaders: ["Retry-After", "X-Request-Id"] }));

// One log line per request: id, method, path, status code and time taken.
// The request body is never logged (questions can be private). Every route also gets `req.log`,
// a logger that stamps its lines with the same request id, so one request can be followed
// through the log with: grep <requestId> logs/current.log
app.use(
  pinoHttp({
    logger,
    genReqId: (req, res) => {
      const id = crypto.randomUUID().slice(0, 8);
      res.setHeader("X-Request-Id", id); // also visible in the browser's network tab
      return id;
    },
    autoLogging: { ignore: (req) => req.url === "/api/health" }, // health checks would drown everything
    // 5xx = our fault (error), 4xx = the caller's mistake (warn), the rest = info.
    customLogLevel: (req, res, err) => (err || res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info"),
    customSuccessMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode}`,
    customErrorMessage: (req, res) => `${req.method} ${req.url} ${res.statusCode}`,
    customProps: (req) => ({ requestId: req.id }),
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: req.url }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  }),
);

app.use(express.json({ limit: "100kb" }));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

// Each group has its own limits (see middleware/rateLimit.js). The limiter runs before the route,
// so a rejected request costs almost nothing: no body parsing of an upload, no Gemini call.
app.use("/api/chat", chatLimit, chatRouter);
app.use("/api/ingest", uploadLimit, ingestRouter);
app.use("/api/conversations", generalLimit, conversationsRouter);

// These two must come after all routes.
app.use(notFound);
app.use(errorHandler);

const port = process.env.PORT || 4000;

app.listen(port, () => {
  logger.info({ port }, `Server listening on http://localhost:${port}`);
});

initCache();

// Create the chat-history tables if needed. If Postgres isn't running yet, keep serving:
// it is retried on the next chat request.
initDatabase()
  .then(() => logger.info("Postgres ready (chat history enabled)"))
  .catch((err) =>
    logger.warn({ err }, "Postgres unavailable. Start it with: docker compose up -d"),
  );

// Last line of defence: record anything that would otherwise crash the server silently.
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception, shutting down");
  logger.flush();
  setTimeout(() => process.exit(1), 200);
});
process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason instanceof Error ? reason : new Error(String(reason)) }, "Unhandled promise rejection");
});
