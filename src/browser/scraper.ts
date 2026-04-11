import path from "node:path";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { createContext } from "./chromium";
import {
  dismissBlockingOverlays,
  fillSearchForm,
  clickSearch,
  waitForResults,
  scrollToLoadAll,
  clickSeeAvailabilityForHotel,
  preparePageForHtmlCapture,
} from "./actions";
import { config } from "../config/env";
import { childLogger } from "../utils/logger";
import { withRetry } from "../utils/retry";
import type { SearchJob, SearchResult, JobMeta } from "../types/job";

export async function executeSearchJob(job: SearchJob): Promise<SearchResult> {
  const jobId = randomUUID();
  const log = childLogger({ component: "scraper", jobId });

  log.info({ job }, "starting search job");

  return withRetry(
    (attempt) => runSingleAttempt(job, { jobId, attempt, startedAt: Date.now() }),
    { maxRetries: config.maxRetries, label: `search:${job.hotelName}` },
  );
}

async function runSingleAttempt(
  job: SearchJob,
  meta: JobMeta,
): Promise<SearchResult> {
  const log = childLogger({
    component: "scraper",
    jobId: meta.jobId,
    attempt: meta.attempt,
  });

  const context = await createContext();
  let page = await context.newPage();

  try {
    page.setDefaultTimeout(config.jobTimeoutMs);

    log.info({ url: config.targetUrl }, "navigating to target site");
    await page.goto(config.targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    await dismissBlockingOverlays(page);
    await fillSearchForm(page, job);
    await clickSearch(page);
    await waitForResults(page, config.jobTimeoutMs);
    await scrollToLoadAll(page);

    log.info({ hotelName: job.hotelName }, "opening hotel detail from results");
    page = await clickSeeAvailabilityForHotel(page, job.hotelName);

    await scrollToLoadAll(page);

    log.info(
      { stabilizationMs: config.stabilizationMs },
      "waiting for stabilization",
    );
    await page.waitForTimeout(config.stabilizationMs);

    await preparePageForHtmlCapture(page);

    const html = await page.content();

    await fs.mkdir(config.screenshotDir, { recursive: true });
    const screenshotFile = `${meta.jobId}-${meta.attempt}.png`;
    const screenshotPath = path.join(config.screenshotDir, screenshotFile);

    await page.screenshot({ path: screenshotPath, fullPage: true });
    log.info({ screenshotPath }, "screenshot saved");

    const elapsed = Date.now() - meta.startedAt;
    log.info({ elapsedMs: elapsed }, "search job completed");

    return { html, screenshotPath };
  } finally {
    await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
}
