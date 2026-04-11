import pino from "pino";

function mustStr(name: string): string {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") {
    throw new Error(`Missing or empty environment variable: ${name}`);
  }
  return String(raw).trim();
}

function mustBool(name: string): boolean {
  const v = mustStr(name).toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  throw new Error(
    `${name} must be true/false, 1/0, or yes/no (got ${process.env[name]})`,
  );
}

const debug = mustBool("DEBUG");
const nodeEnv = mustStr("NODE_ENV");

export const logger = pino({
  level: debug ? "debug" : "info",
  transport:
    nodeEnv !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});

export function childLogger(context: Record<string, unknown>) {
  return logger.child(context);
}
