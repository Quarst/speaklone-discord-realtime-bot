type Level = "info" | "debug" | "warn" | "error";

let currentLevel: "info" | "debug" = "info";

export function setLogLevel(level: "info" | "debug"): void {
  currentLevel = level;
}

function shouldLog(level: Level): boolean {
  if (level === "debug") return currentLevel === "debug";
  return true;
}

function emit(level: Level, msg: string, extra?: Record<string, unknown>): void {
  if (!shouldLog(level)) return;
  const payload = {
    t: new Date().toISOString(),
    level,
    msg,
    ...(extra ?? {}),
  };
  const line = JSON.stringify(payload);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export const log = {
  info: (msg: string, extra?: Record<string, unknown>) => emit("info", msg, extra),
  debug: (msg: string, extra?: Record<string, unknown>) => emit("debug", msg, extra),
  warn: (msg: string, extra?: Record<string, unknown>) => emit("warn", msg, extra),
  error: (msg: string, extra?: Record<string, unknown>) => emit("error", msg, extra),
};
