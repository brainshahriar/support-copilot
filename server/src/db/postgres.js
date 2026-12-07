import fs from "node:fs/promises";
import pg from "pg";
import { logger } from "../logger.js";

let pool;
let schemaReady; // a promise, so the schema is applied once even under concurrent requests

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error("Missing DATABASE_URL in server/.env");
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });
    // An idle client losing its connection must not crash the server.
    pool.on("error", (err) => logger.error({ err }, "Postgres idle client error"));
  }
  return pool;
}

// Connection problems are tagged so the error handler can say "Postgres is down"
// instead of a generic 500 (and not confuse it with Chroma being down).
function tagIfUnavailable(err) {
  const unavailable =
    ["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "57P01", "57P03", "3D000", "28P01"].includes(err.code) ||
    /terminating connection|Connection terminated/i.test(err.message);
  if (unavailable) err.service = "postgres";
  return err;
}

// Create the tables if they don't exist yet. Retried on the next query if Postgres was down.
function ensureSchema() {
  schemaReady ??= fs
    .readFile(new URL("./schema.sql", import.meta.url), "utf8")
    .then((sql) => getPool().query(sql))
    .catch((err) => {
      schemaReady = undefined;
      throw tagIfUnavailable(err);
    });
  return schemaReady;
}

export async function query(text, params) {
  await ensureSchema();
  try {
    return await getPool().query(text, params);
  } catch (err) {
    throw tagIfUnavailable(err);
  }
}

/** Run several queries as one unit: all of them are saved, or none. */
export async function transaction(fn) {
  await ensureSchema();
  let client;
  try {
    client = await getPool().connect();
  } catch (err) {
    throw tagIfUnavailable(err);
  }
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw tagIfUnavailable(err);
  } finally {
    client.release();
  }
}

/** Called at startup so problems show up immediately, not on the first chat message. */
export async function initDatabase() {
  await ensureSchema();
}
