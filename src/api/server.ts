import Fastify from "fastify";
import cors from "@fastify/cors";
import { config } from "../config/env";
import { registerRoutes } from "./routes";
import { closeBrowser } from "../browser/chromium";
import { logger } from "../utils/logger";

async function main() {
  const app = Fastify({
    logger: false,
    bodyLimit: 1_048_576,
    requestTimeout: config.jobTimeoutMs + 10_000,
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

  await app.listen({ port: config.port, host: config.host });
  logger.info(
    { port: config.port, host: config.host, debug: config.debug },
    "headless browser worker ready",
  );
}

main().catch((err) => {
  logger.fatal(err, "failed to start server");
  process.exit(1);
});
