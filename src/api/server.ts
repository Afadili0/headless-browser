import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { registerRoutes } from "./routes";
import { closeBrowser } from "../browser/chromium";
import { logger } from "../utils/logger";

function mustStr(name: string): string {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === "") {
    throw new Error(`Missing or empty environment variable: ${name}`);
  }
  return String(raw).trim();
}

function mustInt(name: string): number {
  const n = Number.parseInt(mustStr(name), 10);
  if (Number.isNaN(n)) {
    throw new Error(`Invalid integer for ${name}`);
  }
  return n;
}

function mustBool(name: string): boolean {
  const v = mustStr(name).toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  if (v === "0" || v === "false" || v === "no") return false;
  throw new Error(
    `${name} must be true/false, 1/0, or yes/no (got ${process.env[name]})`,
  );
}

async function main() {
  const jobTimeoutMs = mustInt("JOB_TIMEOUT_MS");
  const port = mustInt("PORT");
  const host = mustStr("HOST");
  const debug = mustBool("DEBUG");

  const app = Fastify({
    logger: false,
    bodyLimit: 1_048_576,
    requestTimeout: jobTimeoutMs + 10_000,
  });

  await app.register(cors, { origin: true });
  await registerRoutes(app);

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    await closeBrowser();
    await app.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await app.listen({ port, host });
  logger.info({ port, host, debug }, "headless browser worker ready");
}

main().catch((err) => {
  logger.fatal(err, "failed to start server");
  process.exit(1);
});
