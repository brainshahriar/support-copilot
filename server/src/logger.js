import path from "node:path";
import pino from "pino";

// Logging, in one place. Every line is a JSON object, so it can be searched and filtered:
//   - terminal : readable, coloured lines while developing (like `php artisan serve` output)
//   - file     : logs/app.<date>.<n>.log, one new file per day, the last 14 kept
//                (logs/current.log always points to today's file)
//   - production: JSON lines on stdout only. Docker/CloudWatch collect stdout themselves,
//                so on AWS you read the same logs in CloudWatch Logs.
//
// Levels, from noisy to quiet: debug < info < warn < error. Set LOG_LEVEL in server/.env.

const isProduction = process.env.NODE_ENV === "production";
const LOG_DIR = path.resolve(import.meta.dirname, "../logs");

const targets = isProduction
  ? [{ target: "pino/file", level: "info", options: { destination: 1 } }] // 1 = stdout
  : [
      {
        target: "pino-pretty",
        level: process.env.LOG_LEVEL || "info",
        // One line per event in the terminal; the log file keeps every field.
        options: { colorize: true, singleLine: true, translateTime: "SYS:HH:MM:ss", ignore: "pid,hostname,service,req,res" },
      },
      {
        target: "pino-roll",
        level: process.env.LOG_LEVEL || "info",
        options: {
          file: path.join(LOG_DIR, "app"),
          extension: ".log",
          dateFormat: "yyyy-MM-dd",
          frequency: "daily",
          size: "20m", // also roll over if a single day's file passes 20 MB
          symlink: true,
          mkdir: true,
          limit: { count: 14 },
        },
      },
    ];

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: { service: "support-copilot-api" },
  timestamp: pino.stdTimeFunctions.isoTime,
  // Never write secrets or personal data to a log file.
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", "*.apiKey", "*.password"],
    censor: "[redacted]",
  },
  // `err` objects are written with message, type and stack trace.
  serializers: { err: pino.stdSerializers.err },
  transport: { targets },
});
