type Level = "debug" | "info" | "warn" | "error";

const order: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export interface Logger {
  debug: (msg: string, meta?: Record<string, unknown>) => void;
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface LoggerOptions {
  level?: Level;
  service?: string;
  /** Hook fired for warn+error, useful for Sentry integration. */
  onError?: (level: Level, msg: string, meta?: Record<string, unknown>) => void;
}

export function createLogger(opts: LoggerOptions = {}): Logger {
  const minLevel = order[opts.level ?? "debug"];
  const service = opts.service;

  const emit = (level: Level, msg: string, meta?: Record<string, unknown>) => {
    if (order[level] < minLevel) return;
    const payload = {
      level,
      time: new Date().toISOString(),
      ...(service ? { service } : {}),
      msg,
      ...(meta ?? {}),
    };
    const line = JSON.stringify(payload);
    if (level === "error" || level === "warn") {
      console.error(line);
    } else {
      console.log(line);
    }
    if ((level === "warn" || level === "error") && opts.onError) {
      opts.onError(level, msg, meta);
    }
  };

  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
  };
}
