import { RateLimiterMemory, RateLimiterRedis } from "rate-limiter-flexible";
import { getRedis } from "../db/redis.js";
import { logger } from "../logger.js";
import { httpError } from "./errorHandler.js";

// Rate limits protect two things:
//   per visitor (IP address) : one person cannot flood the server or use up the shared Gemini quota
//   whole site, per day      : many visitors together cannot run up your bill
// Counters live in Redis, so they survive restarts and are shared by every server instance.
// If Redis is down, an in-memory counter takes over (limits still apply, just per process).

const num = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback);

export const LIMITS = {
  // Questions: each one costs Gemini calls (search embedding, rewrite, answer).
  chatPerMinute: num("RATE_LIMIT_CHAT_PER_MINUTE", 20),
  // Uploads are the most expensive operation: one file = hundreds of embedding requests.
  uploadPerMinute: num("RATE_LIMIT_UPLOAD_PER_MINUTE", 3),
  uploadPerHour: num("RATE_LIMIT_UPLOAD_PER_HOUR", 20),
  // Cheap reads and deletes (chat list, open a chat).
  otherPerMinute: num("RATE_LIMIT_OTHER_PER_MINUTE", 120),
  // Whole site, per day.
  dailyChat: num("DAILY_CHAT_LIMIT", 1000),
  dailyUpload: num("DAILY_UPLOAD_LIMIT", 100),
};

// Redis-backed limiter with an in-memory fallback.
function makeLimiter(keyPrefix, points, durationSeconds) {
  const memory = new RateLimiterMemory({ keyPrefix, points, duration: durationSeconds });
  const redis = getRedis();
  if (!redis) return memory;
  return new RateLimiterRedis({
    storeClient: redis,
    keyPrefix: `ratelimit:${keyPrefix}`,
    points,
    duration: durationSeconds,
    insuranceLimiter: memory, // used automatically when Redis errors
  });
}

let limiters;
function getLimiters() {
  limiters ??= {
    chatMinute: makeLimiter("chat-min", LIMITS.chatPerMinute, 60),
    uploadMinute: makeLimiter("upload-min", LIMITS.uploadPerMinute, 60),
    uploadHour: makeLimiter("upload-hour", LIMITS.uploadPerHour, 3600),
    otherMinute: makeLimiter("other-min", LIMITS.otherPerMinute, 60),
    dailyChat: makeLimiter("daily-chat", LIMITS.dailyChat, 86400),
    dailyUpload: makeLimiter("daily-upload", LIMITS.dailyUpload, 86400),
  };
  return limiters;
}

const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

function tooManyRequests(retryAfter, what) {
  return Object.assign(httpError(429, `Too many ${what}. Please wait ${retryAfter} seconds and try again.`), {
    retryAfter,
  });
}

// rate-limiter-flexible rejects with a result object ({ msBeforeNext }) when a limit is hit,
// and with an Error for anything else (e.g. a store failure), which must never block a visitor.
async function spend(limiter, key) {
  try {
    await limiter.consume(key);
    return null;
  } catch (rejected) {
    if (rejected instanceof Error) {
      logger.error({ err: rejected }, "Rate limiter failed, letting the request through");
      return null;
    }
    return seconds(rejected.msBeforeNext); // seconds until the visitor may try again
  }
}

/**
 * Build a middleware: first the per-visitor limits (each must pass), then the site-wide
 * daily limit. A visitor going too fast gets 429; a site that used up its day gets 503.
 */
function limit({ perVisitor, daily, what }) {
  return async (req, res, next) => {
    const reject = (error, retryAfter, scope) => {
      res.set("Retry-After", String(retryAfter));
      logger.warn({ ip: req.ip, retryAfter, scope, path: req.originalUrl }, "Rate limit hit");
      next(Object.assign(error, { retryAfter }));
    };

    for (const getLimiter of perVisitor) {
      const wait = await spend(getLimiter(getLimiters()), req.ip);
      if (wait) return reject(tooManyRequests(wait, what), wait, "visitor");
    }
    if (daily) {
      const wait = await spend(daily(getLimiters()), "site");
      if (wait) {
        const error = httpError(503, "The service has reached its daily limit. Please try again later.");
        return reject(error, wait, "site-daily");
      }
    }
    next();
  };
}

export const chatLimit = limit({
  perVisitor: [(l) => l.chatMinute],
  daily: (l) => l.dailyChat,
  what: "questions",
});

export const uploadLimit = limit({
  perVisitor: [(l) => l.uploadMinute, (l) => l.uploadHour],
  daily: (l) => l.dailyUpload,
  what: "uploads",
});

export const generalLimit = limit({ perVisitor: [(l) => l.otherMinute], what: "requests" });
