import "dotenv/config";
import express from "express";
import cors from "cors";
import { chatRouter } from "./routes/chat.js";
import { ingestRouter } from "./routes/ingest.js";
import { conversationsRouter } from "./routes/conversations.js";
import { errorHandler, notFound } from "./middleware/errorHandler.js";
import { initDatabase } from "./db/postgres.js";
import { initCache } from "./db/redis.js";

const app = express();

// Only the frontend may call this API from a browser.
// CORS_ORIGIN can list several origins, comma-separated.
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim());

app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "100kb" }));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok" });
});

app.use("/api/chat", chatRouter);
app.use("/api/ingest", ingestRouter);
app.use("/api/conversations", conversationsRouter);

// These two must come after all routes.
app.use(notFound);
app.use(errorHandler);

const port = process.env.PORT || 4000;

app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});

initCache();

// Create the chat-history tables if needed. If Postgres isn't running yet, keep serving:
// it is retried on the next chat request.
initDatabase()
  .then(() => console.log("Postgres ready (chat history enabled)"))
  .catch((err) =>
    console.warn(`Postgres unavailable (${err.message}). Start it with: docker compose up -d`),
  );
