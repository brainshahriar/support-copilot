import { logger } from "../logger.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The Google SDK puts the HTTP status in the message ("[503 ] The model is overloaded...").
function httpStatusOf(err) {
  if (Number.isInteger(err?.status)) return err.status;
  return Number(String(err?.message ?? "").match(/\[(\d{3})\b/)?.[1]) || null;
}

const NETWORK_ERRORS = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|fetch failed|socket hang up/i;

/** Worth trying again? 429 (rate limit), 5xx (Google's side) and network blips. Never 4xx like a bad key. */
export function isRetryable(err) {
  const status = httpStatusOf(err);
  if (status) return status === 429 || status >= 500;
  return NETWORK_ERRORS.test(`${err?.code ?? ""} ${err?.cause?.code ?? ""} ${err?.message ?? ""}`);
}

// When Gemini says "Please retry in 26s", that is how long its quota needs to recover.
function retryHintMs(err) {
  const seconds = Number(String(err?.message ?? "").match(/retry in ([\d.]+)s/i)?.[1]);
  return seconds > 0 ? Math.ceil(seconds * 1000) + 500 : 0;
}

// A call that never returns is worse than one that fails: the visitor's page just hangs and retrying
// never starts. Each attempt therefore gets a time limit. (When Gemini is overloaded it sometimes
// accepts a request and then sits on it for minutes.)
const TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 30_000;

const DEFAULTS = { retries: 3, baseMs: 1000, maxWaitMs: 10_000, timeoutMs: TIMEOUT_MS, label: "gemini" };

// Thrown when an attempt takes too long. status 504 makes it retryable and gives it a clean message.
function timeoutError(ms) {
  return Object.assign(new Error(`Gemini did not respond within ${Math.round(ms / 1000)} seconds`), { status: 504 });
}

/**
 * Run one attempt of `fn(signal)`, giving up after `timeoutMs`. The signal is aborted on timeout so a
 * call that honours it stops; the race guarantees we stop waiting even if it does not.
 */
async function runAttempt(fn, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(timeoutError(timeoutMs));
    }, timeoutMs);
  });
  try {
    return await Promise.race([fn(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long to wait before retry number `attempt + 1`, or null if we should give up.
 * Exponential backoff with jitter: 1s, 2s, 4s, ... each randomised between 50% and 100%,
 * so many clients that failed together don't all retry at the same instant.
 *
 * Gives up when:
 *   - the error is not retryable (e.g. 400 bad request, 401 bad key),
 *   - `retries` attempts are used up, or
 *   - the wait would be longer than `maxWaitMs`. A visitor waiting on a web request should get
 *     a fast "busy, try again" rather than a hung page, so chat calls use a short maximum.
 *     Document ingestion passes a larger one: a big upload can legitimately outlast a per-minute quota.
 */
function nextDelay(err, attempt, { retries, baseMs, maxWaitMs, label }) {
  if (!isRetryable(err) || attempt >= retries) return null;

  const backoff = baseMs * 2 ** attempt;
  const jittered = backoff / 2 + Math.random() * (backoff / 2);
  const waitMs = Math.max(jittered, retryHintMs(err));
  if (waitMs > maxWaitMs) {
    logger.warn({ label, status: httpStatusOf(err), waitMs: Math.round(waitMs) }, "Retry would wait too long, giving up");
    return null;
  }

  logger.warn(
    { label, status: httpStatusOf(err), attempt: attempt + 1, of: retries, waitMs: Math.round(waitMs) },
    "Request to Gemini failed, retrying",
  );
  return waitMs;
}

/** Run `fn(signal)`, retrying 429 / 5xx / timeouts / network errors with backoff. Throws the last error when giving up. */
export async function withRetry(fn, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  for (let attempt = 0; ; attempt++) {
    try {
      return await runAttempt(fn, opts.timeoutMs);
    } catch (err) {
      const waitMs = nextDelay(err, attempt, opts);
      if (waitMs === null) throw err;
      await sleep(waitMs);
    }
  }
}

/**
 * Like withRetry, for a stream of chunks. A failed attempt is only retried if nothing has been
 * yielded yet: after the first chunk the consumer has already seen part of an answer, and
 * starting over would show it a duplicated or garbled one.
 */
export async function* retryingStream(makeStream, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  for (let attempt = 0; ; attempt++) {
    let started = false;
    const controller = new AbortController();
    try {
      const iterator = (await makeStream(controller.signal))[Symbol.asyncIterator]();

      // Only the wait for the first chunk is time-limited: once words are flowing, a long answer is fine.
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(timeoutError(opts.timeoutMs));
        }, opts.timeoutMs);
      });
      let next;
      try {
        next = await Promise.race([iterator.next(), timeout]);
      } finally {
        clearTimeout(timer);
      }

      while (!next.done) {
        started = true;
        yield next.value;
        next = await iterator.next();
      }
      return;
    } catch (err) {
      const waitMs = started ? null : nextDelay(err, attempt, opts);
      if (waitMs === null) throw err;
      await sleep(waitMs);
    }
  }
}
