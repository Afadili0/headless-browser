import type { FastifyInstance } from "fastify";
import { SearchJobSchema, toPathsOnlyResponse } from "../types/job";
import { executeSearchJob } from "../browser/scraper";
import { childLogger } from "../utils/logger";

const log = childLogger({ component: "routes" });

export async function registerRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async () => ({ status: "ok", uptime: process.uptime() }));

  app.post("/search", async (request, reply) => {
    const parsed = SearchJobSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "validation_error",
        details: parsed.error.flatten().fieldErrors,
      });
    }

    const job = parsed.data;
    log.info({ job }, "received search job");

    try {
      const result = await executeSearchJob(job);
      return reply.send(toPathsOnlyResponse(result));
    } catch (err) {
      log.error({ err, job }, "search job failed after all retries");
      return reply.status(500).send({
        error: "search_failed",
        message: err instanceof Error ? err.message : "unknown error",
      });
    }
  });
}
