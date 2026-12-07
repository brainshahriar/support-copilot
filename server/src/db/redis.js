import { Redis } from "ioredis";
import { logger } from "../logger.js";

/**
 * Redis is only a cache here: everything in it can be rebuilt from Postgres.
 * So if Redis is down, these helpers log one warning and behave like a cache miss,
 * and the app keeps working (a bit slower) instead of failing.
 */
let client;
let warned = false;

function getClient() {
  if (!client && process.env.REDIS_URL) {
    client = new Redis(process.env.REDIS_URL, {
      maxRetriesPerRequest: 1, // fail fast instead of making a request wait for Redis
      enableOfflineQueue: false, // don't queue commands while disconnected
    });
    client.on("error", (err) => warnOnce(err));
    client.on("ready", () => {
      if (warned) logger.info("Redis connected again, cache enabled");
      warned = false;
    });
  }
  return client;
}

function warnOnce(err) {
  if (warned) return;
  warned = true;
  logger.warn({ err }, "Redis unavailable, continuing without cache");
}

export async function cacheGet(key) {
  try {
    const value = await getClient()?.get(key);
    return value ? JSON.parse(value) : null;
  } catch (err) {
    warnOnce(err);
    return null;
  }
}

export async function cacheSet(key, value, ttlSeconds) {
  try {
    await getClient()?.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch (err) {
    warnOnce(err);
  }
}

export async function cacheDelete(key) {
  try {
    await getClient()?.del(key);
  } catch (err) {
    warnOnce(err);
  }
}

export function getRedis() {
  return getClient();
}

/**
 * Open the connection at startup. Commands fail fast while disconnected
 * (enableOfflineQueue: false), so connecting lazily on the first request
 * would make that first request miss the cache.
 */
export function initCache() {
  if (!process.env.REDIS_URL) {
    logger.warn("REDIS_URL not set: running without a cache");
    return;
  }
  getClient().once("ready", () => logger.info("Redis ready (cache enabled)"));
}
