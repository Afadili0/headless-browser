import pino from "pino";
import { config } from "../config/env";

export const logger = pino({
  level: config.debug ? "debug" : "info",
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
});

export function childLogger(context: Record<string, unknown>) {
  return logger.child(context);
}
