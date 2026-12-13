import pino from "pino";

export interface LoggerContext {
  requestId?: string | undefined;
  userId?: string | undefined;
  path?: string | undefined;
  method?: string | undefined;
  [key: string]: unknown | undefined;
}

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";

export interface Logger {
  trace: (msg: string, meta?: Record<string, unknown>) => void;
  debug: (msg: string, meta?: Record<string, unknown>) => void;
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, error?: Error, meta?: Record<string, unknown>) => void;
  fatal: (msg: string, error?: Error, meta?: Record<string, unknown>) => void;
  child: (context: LoggerContext) => Logger;
}

/**
 * The request path as it goes into a log line, with the file part of file views
 * cut (SI-183): `/@a/api/blob/main/src/secret.ts` logs as `/@a/api/blob/*`. The
 * same goes for raw files and branch deletes, whose tails are a file path or a
 * branch name. Workers Logs keeps lines for days, and a file path can say more
 * about a private repository than its name does.
 */
export function redactLogPath(path: string): string {
  return path.replace(/\/(blob|raw|branches)\/.*$/, "/$1/*");
}

export function createLogger(context: LoggerContext = {}): Logger {
  const base =
    typeof context.path === "string" ? { ...context, path: redactLogPath(context.path) } : context;
  const logger = pino({
    level: "info",
    // The same cut for a request path passed with one line, as in
    // `logger.warn(msg, { path: c.req.path })`.
    formatters: {
      log: (object) =>
        typeof object.path === "string" ? { ...object, path: redactLogPath(object.path) } : object,
    },
    base: {
      service: "stratum",
      ...base,
    },
  });

  return {
    trace: (msg, meta) => (meta ? logger.trace(meta, msg) : logger.trace(msg)),
    debug: (msg, meta) => (meta ? logger.debug(meta, msg) : logger.debug(msg)),
    info: (msg, meta) => (meta ? logger.info(meta, msg) : logger.info(msg)),
    warn: (msg, meta) => (meta ? logger.warn(meta, msg) : logger.warn(msg)),
    error: (msg, error, meta) => logger.error({ err: error, ...meta }, msg),
    fatal: (msg, error, meta) => logger.fatal({ err: error, ...meta }, msg),
    child: (childContext) => createLogger({ ...context, ...childContext }),
  };
}

export const defaultLogger = createLogger();
